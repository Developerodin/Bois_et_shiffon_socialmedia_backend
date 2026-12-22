import { Prisma, type IntegrationConnection, type ReviewReply } from "@prisma/client";
import { z } from "zod";
import { dayStart } from "@/server/content/offer-checks";
import { FINAL_CHECK_REASONS, finalCheckReviewReply } from "@/server/customers/drafts";
import { prisma } from "@/server/db/prisma";
import { forgetRead, readKey } from "@/server/db/read-cache";
import { BusinessStop, fetchLiveReview, putReviewReply, toReplyDto, type CopiedReview, type LiveReview, type ReplyOutcome, type ReviewReplyDto } from "@/server/data/google-business";
import { addDays, brandTimeZone, zoneToday } from "@/server/data/sources";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { notifyReviewReplies, REVIEWS_REPLY_JOB } from "@/server/google/review-drafts";
import { effectiveMode } from "@/server/google/review-reply-settings";
import { googleAccess } from "@/server/integrations/google-ads";
import { reviewRepliesEnabled } from "@/server/integrations/google-business-api";
import { enqueueJob } from "@/server/jobs/queue";
import { CredentialsUnavailable, ReconnectNeeded } from "@/server/services/reconnect-needed";
import { PublishingError } from "@/server/services/publishing";

/**
 * Posting review replies (Google Business plan §8.3–8.5, R4b): the `reviews.reply` job, the `reviews.reply.check` job,
 * the person's own reply box, the daily walk's moderation update and the daily sweep's backstop.
 *
 * One owner per row (C4): every change is one conditional UPDATE on `status` and `attempt`; zero rows → someone else
 * moved it, do nothing. `attempt` is the row's version (N2): every claim and every move that queues a new job adds 1,
 * in the same transaction as the enqueue, and job keys carry it (`enqueueJob` dedupes on the key for ever).
 *
 * States and their exits (N1):
 * - APPROVED → the reply job claims it (POSTING, attempt + 1). An AUTO reply then passes a final AI check before its
 *   PUT, or goes to a person (DRAFTED, reason final_check:<code>). It dies before the claim → onFailure → FAILED
 *   not_started. Daily sweep: due over a day ago → same.
 * - POSTING (job) → the PUT's class (§8.4). The job dies → onFailure → UNKNOWN + check 1 in 2 minutes.
 * - POSTING (person's reply box) → the route's PUT. The request dies → the check queued with the claim (5 minutes)
 *   takes it as UNKNOWN.
 * - UNKNOWN → the check reads the review live: our text → POSTED; another text → SKIPPED answered; none → one resend
 *   (APPROVED, a new job, which checks live again first), then FAILED unknown; Google unreachable → next check in 20
 *   minutes, FAILED unknown after 3. The check dies → its onFailure → FAILED unknown. Never resent blindly.
 * - POSTING/UNKNOWN over a day with no worker at all → daily sweep → FAILED unknown.
 * - A person may Approve or Skip UNKNOWN, and act on POSTING once it is STUCK_MS old (queue.ts).
 *
 * Known low (plan §8.3): a reply typed on Google in the second between our live read and our PUT is replaced.
 * Ceiling: the 10-second spacing and the daily cap are per location; a location with many due rows retries every 15 s.
 */

export const REVIEWS_REPLY_CHECK_JOB = "reviews.reply.check";
/** A POSTING or UNKNOWN row a person may act on (longer than the 5-minute check delay plus the 5-minute lease). */
export const STUCK_MS = 15 * 60_000;
export const MAX_CHECKS = 3;
export const MAX_BUSY = 3;
const FIRST_CHECK_MS = 2 * 60_000;
const MANUAL_CHECK_MS = 5 * 60_000;
const NEXT_CHECK_MS = 20 * 60_000;
/**
 * A person's POSTING row older than this has no request behind it any more (a PUT gives up after 15 s): the check, due
 * 5 minutes after the claim, takes it as UNKNOWN. A minute under the delay, so a slow clock can't skip it.
 */
const POSTING_SETTLED_MS = MANUAL_CHECK_MS - 60_000;
const BUSY_WAIT_MS = 60_000;
const SPACING_MS = 10_000;
const SPACING_WAIT_MS = 15_000;
const SWEEP_AFTER_MS = 86_400_000;

type Scope = { workspaceId: string; brandId: string };
type Db = Prisma.TransactionClient | typeof prisma;
type Row = Pick<ReviewReply, "id" | "workspaceId" | "brandId" | "locationId" | "reviewId" | "mode" | "draft" | "busyTries" | "decidedBy">;

const ReplyPayload = z.object({ rowId: z.string().min(1).max(100), attempt: z.number().int().min(0) });
const CheckPayload = ReplyPayload.extend({ checkNo: z.number().int().min(1).max(MAX_CHECKS) });

export function queueReply(db: Db, row: Pick<ReviewReply, "id" | "workspaceId" | "brandId">, attempt: number, runAt: Date) {
  return enqueueJob({ type: REVIEWS_REPLY_JOB, workspaceId: row.workspaceId, brandId: row.brandId, payload: { rowId: row.id, attempt }, runAt, maxAttempts: 1, idempotencyKey: `review-reply:${row.id}:${attempt}` }, db);
}

function queueCheck(db: Db, row: Pick<ReviewReply, "id" | "workspaceId" | "brandId">, attempt: number, checkNo: number, runAt: Date) {
  return enqueueJob({ type: REVIEWS_REPLY_CHECK_JOB, workspaceId: row.workspaceId, brandId: row.brandId, payload: { rowId: row.id, attempt, checkNo }, runAt, maxAttempts: 1, idempotencyKey: `review-reply-check:${row.id}:${attempt}:${checkNo}` }, db);
}

/** The row at `status` and `attempt`, in its own brand: the condition of every write here. */
const at = (row: Pick<ReviewReply, "id" | "workspaceId" | "brandId">, status: string | string[], attempt: number) => ({
  id: row.id, workspaceId: row.workspaceId, brandId: row.brandId, status: Array.isArray(status) ? { in: status } : status, attempt,
});

/** Our text and Google's, compared as Google may give them back: trimmed, whitespace collapsed. */
const normal = (s: string) => s.trim().replace(/\s+/g, " ");
export const sameText = (a: string | null | undefined, b: string | null | undefined) => a != null && b != null && normal(a) === normal(b);

/** Why a row FAILED after Google rejected it: `rejected`, or `rejected:<Google's word>` (enum words only). */
const rejectedReason = (violation: string | null | undefined) => (violation ? `rejected:${violation}` : "rejected");

/**
 * A counts-only notice for a reply that needs a person. A person's own reply (MANUAL) tells only the person who sent
 * it, and only when it fails or is rejected later (`inline` false: a check, a resend, the walk or the sweep); a failure
 * in their own request shows in the reply box instead (owner answer 2026-12-22).
 */
async function tellProblem(row: Pick<ReviewReply, "workspaceId" | "brandId" | "mode" | "decidedBy">, n = 1, inline = false) {
  const scope = { workspaceId: row.workspaceId, brandId: row.brandId };
  if (row.mode !== "MANUAL") return notifyReviewReplies(scope, "problems", n);
  if (!inline && row.decidedBy) await notifyReviewReplies(scope, "problems", n, new Date(), row.decidedBy);
}

const businessConn = (row: Pick<ReviewReply, "workspaceId" | "brandId" | "locationId">, db: Db = prisma) =>
  db.integrationConnection.findFirst({ where: { workspaceId: row.workspaceId, brandId: row.brandId, provider: "GOOGLE_BUSINESS", status: "ACTIVE", externalAccountId: row.locationId } });

/**
 * Our reply is on Google (the PUT's answer, or found by a live read): POSTED with Google's state, or FAILED rejected
 * when Google already rejected it (§8.5). The copy, the audit and the row move in one transaction: if it fails, the
 * row stays as it was and its check settles it.
 */
async function markPosted(row: Row, from: string, attempt: number, conn: Pick<IntegrationConnection, "id" | "externalAccountId">, reply: ReviewReplyDto, actor: string | null, now = new Date(), inline = false) {
  const rejected = reply.state === "REJECTED";
  const moved = await prisma.$transaction(async (tx) => {
    const { count } = await tx.reviewReply.updateMany({
      where: at(row, from, attempt),
      data: rejected ? { status: "FAILED", reason: rejectedReason(reply.policyViolation), googleState: "REJECTED", dueAt: null } : { status: "POSTED", reason: null, googleState: reply.state, postedAt: now, dueAt: null },
    });
    if (count !== 1) return false;
    await tx.googleReview.updateMany({
      where: { workspaceId: row.workspaceId, brandId: row.brandId, locationId: row.locationId, reviewId: row.reviewId },
      data: { replied: !rejected, replyState: reply.state, replyUpdateTime: Number.isNaN(Date.parse(reply.updatedAt)) ? now : new Date(reply.updatedAt) },
    });
    await tx.auditEvent.create({
      data: { workspaceId: row.workspaceId, brandId: row.brandId, actorUserId: actor, action: "google.review.replied", entityType: "IntegrationConnection", entityId: conn.id, metadata: { location: conn.externalAccountId, reviewId: row.reviewId, comment: reply.comment, mode: row.mode, replyId: row.id } },
    });
    return true;
  });
  if (!moved) return false;
  await forgetRead(readKey.googleReviews(row.brandId));
  if (rejected) await tellProblem(row, 1, inline);
  return true;
}

/** A plain move from `from`@attempt; returns whether it happened. */
async function move(row: Pick<ReviewReply, "id" | "workspaceId" | "brandId">, from: string | string[], attempt: number, data: Prisma.ReviewReplyUpdateManyMutationInput, db: Db = prisma) {
  return (await db.reviewReply.updateMany({ where: at(row, from, attempt), data })).count === 1;
}

/** Nothing was sent; post later with a new job (`attempt + 1`). */
async function later(row: Row, from: string, attempt: number, dueAt: Date, data: Prisma.ReviewReplyUpdateManyMutationInput = {}) {
  await prisma.$transaction(async (tx) => {
    if (await move(row, from, attempt, { status: "APPROVED", dueAt, attempt: attempt + 1, ...data }, tx)) await queueReply(tx, row, attempt + 1, dueAt);
  });
}

const toDrafted = (row: Row, from: string, attempt: number, db: Db = prisma) => move(row, from, attempt, { status: "DRAFTED", dueAt: null, attempt: attempt + 1 }, db);

async function fail(row: Row, from: string | string[], attempt: number, reason: string, inline = false) {
  if (await move(row, from, attempt, { status: "FAILED", reason, dueAt: null })) await tellProblem(row, 1, inline);
}

/** Google busy (429), or not reachable before anything was sent: again in a minute, FAILED busy at MAX_BUSY. */
async function busy(row: Row, attempt: number, now: Date, inline = false) {
  if (row.mode === "MANUAL") return fail(row, "POSTING", attempt, "busy", inline);
  if (row.busyTries + 1 >= MAX_BUSY) return fail(row, "POSTING", attempt, "busy");
  await later(row, "POSTING", attempt, new Date(now.getTime() + BUSY_WAIT_MS), { busyTries: { increment: 1 } });
}

/** The PUT's class as the row's next state (§8.4). `attempt`: the claim's. `inline`: the person's own request (no notice). */
async function settlePut(row: Row, attempt: number, conn: IntegrationConnection, out: ReplyOutcome, actor: string | null, now: Date, inline = false) {
  switch (out.kind) {
    case "sent":
      return markPosted(row, "POSTING", attempt, conn, toReplyDto(out.reply), actor, now, inline);
    case "unknown":
      // For a person's reply this returns the check already queued with the claim (same key).
      return prisma.$transaction(async (tx) => {
        if (await move(row, "POSTING", attempt, { status: "UNKNOWN" }, tx)) await queueCheck(tx, row, attempt, 1, new Date(now.getTime() + FIRST_CHECK_MS));
      });
    case "refused":
      return fail(row, "POSTING", attempt, "refused", inline);
    case "gone":
      return move(row, "POSTING", attempt, { status: "SKIPPED", reason: "gone", dueAt: null });
    case "reconnect":
      return fail(row, "POSTING", attempt, "reconnect", inline);
    case "busy":
      return busy(row, attempt, now, inline);
  }
}

/**
 * Whether a row may post now (DB only): the switch, the brand's mode (not for a person's own reply, which needs only the
 * switch), an AUTO row only while the brand is AUTO with valid consent (C6, N6), and an ACTIVE connection.
 */
function mayPost(row: Pick<ReviewReply, "mode">, settings: Parameters<typeof effectiveMode>[0], conn: unknown) {
  if (!reviewRepliesEnabled() || !conn) return false;
  const mode = effectiveMode(settings);
  if (row.mode === "MANUAL") return true;
  return mode !== "OFF" && (row.mode !== "AUTO" || mode === "AUTO");
}

const settingsOf = (scope: Scope, db: Db = prisma) =>
  db.reviewReplySettings.findFirst({ where: { brandId: scope.brandId, workspaceId: scope.workspaceId }, select: { mode: true, consentAt: true, consentVersion: true, dailyCap: true } });

/** The final check's longest wait; past it the reply goes to a person (the call may still finish and log its cost). Tests shorten it. */
export const FINAL_CHECK = { timeoutMs: 30_000 };

/**
 * The final AI check (owner answer 2026-12-22, customers/drafts.ts finalCheckReviewReply): "ok" only for an answer of
 * safe with reason ok. Unsafe → its reason; unsure, an error, a timeout or a malformed answer → "unsure" or "error".
 * Only the reason code is kept.
 */
async function finalCheck(scope: Scope, reply: string, rating: number | null, reviewText: string): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), FINAL_CHECK.timeoutMs)));
  try {
    const out = await Promise.race([finalCheckReviewReply(scope, { reply, rating, reviewText }), timeout]);
    if (out === "timeout") return "timeout";
    if (out?.safe === true && out.reason === "ok") return "ok";
    // A malformed answer, or "safe" with a reason (or a reason with "safe"): not a clear yes.
    return out?.safe === false && (FINAL_CHECK_REASONS as readonly string[]).includes(out.reason) && out.reason !== "ok" ? out.reason : "unsure";
  } catch (e) {
    console.warn("[review-replies] final check failed; reply sent to a person", scope.brandId, (e as Error)?.name ?? null);
    return "error";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The `reviews.reply` job, `{ rowId, attempt }` (plan §8.3). Claims the APPROVED row under the location's lock (and,
 * for AUTO, inside the day's cap), keeps 10 s between replies on a location, reads the review live, then PUTs once.
 */
export async function runReviewReply(payload: unknown, _lease?: unknown, now = new Date()): Promise<void> {
  await replyOnce(ReplyPayload.parse(payload), now);
}

async function replyOnce({ rowId, attempt: n }: z.infer<typeof ReplyPayload>, now: Date) {
  const row = await prisma.reviewReply.findFirst({ where: { id: rowId, status: "APPROVED", attempt: n } });
  // Moved on: Skip, an edit, a settings change, a new Approve or a person's own reply "cancel" this job.
  if (!row) return;
  const scope = { workspaceId: row.workspaceId, brandId: row.brandId };
  const zone = row.mode === "AUTO" ? await brandTimeZone(scope) : null;

  const conn = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${row.locationId}))`;
    // Shared with a settings PUT (which moves AUTO rows in its own transaction): it waits for this claim, or ran first.
    const [settings] = await tx.$queryRaw<{ mode: string; consentAt: Date | null; consentVersion: number | null; dailyCap: number }[]>`
      SELECT mode, "consentAt", "consentVersion", "dailyCap" FROM "ReviewReplySettings"
      WHERE "brandId" = ${row.brandId} AND "workspaceId" = ${row.workspaceId} FOR SHARE`;
    const c = await businessConn(row, tx);
    if (!mayPost(row, settings, c) || !row.draft) {
      await toDrafted(row, "APPROVED", n, tx);
      return null;
    }
    if (row.mode === "AUTO") {
      // The day's cap (choice 15a), per location, in the brand's zone: AUTO rows claimed today that went out or may have.
      const today = zoneToday(zone!, now);
      const used = await tx.reviewReply.count({ where: { ...scope, locationId: row.locationId, mode: "AUTO", status: { in: ["POSTING", "UNKNOWN", "POSTED"] }, claimedAt: { gte: dayStart(today, zone!) } } });
      if (used >= settings!.dailyCap) {
        const dueAt = dayStart(addDays(today, 1), zone!);
        if (await move(row, "APPROVED", n, { dueAt, attempt: n + 1 }, tx)) await queueReply(tx, row, n + 1, dueAt);
        return null;
      }
    }
    return (await move(row, "APPROVED", n, { status: "POSTING", attempt: n + 1, claimedAt: now }, tx)) ? c : null;
  });
  if (!conn) return;
  const m = n + 1;

  if (!(await hitRateLimit(`google:reply:${row.locationId}`, 1, SPACING_MS)).allowed) return later(row, "POSTING", m, new Date(now.getTime() + SPACING_WAIT_MS));

  const access = googleAccess(conn, "GOOGLE_BUSINESS");
  let live: LiveReview | null;
  try {
    live = await fetchLiveReview(access, row.locationId, row.reviewId);
  } catch (e) {
    // Nothing was sent.
    if (e instanceof ReconnectNeeded || (e instanceof BusinessStop && e.reason === "reconnect")) return fail(row, "POSTING", m, "reconnect");
    if (e instanceof BusinessStop && e.reason === "permission") return fail(row, "POSTING", m, "refused");
    if (e instanceof BusinessStop || e instanceof CredentialsUnavailable) return busy(row, m, now);
    throw e;
  }
  if (live === null) return move(row, "POSTING", m, { status: "SKIPPED", reason: "gone", dueAt: null });
  if (live.reply) {
    // Ours already (a resend after an unknown outcome, or an Approve on UNKNOWN): posted, nothing sent again.
    if (sameText(live.reply.comment, row.draft)) return markPosted(row, "POSTING", m, conn, { comment: live.reply.comment!, updatedAt: now.toISOString(), state: live.reply.state, policyViolation: live.reply.policyViolation ?? null }, null, now);
    if (live.reply.state !== "REJECTED") return move(row, "POSTING", m, { status: "SKIPPED", reason: "answered", dueAt: null });
    // A rejected reply is there: a person chose to replace it; an automatic one goes to a person.
    if (row.mode === "AUTO") return toDrafted(row, "POSTING", m);
  }
  if (row.reviewUpdateTime && live.updateTime && live.updateTime.getTime() !== row.reviewUpdateTime.getTime()) {
    return move(row, "POSTING", m, { status: "SKIPPED", reason: "edited", dueAt: null }); // choice 14a
  }
  // The settings once more, right before the PUT (N6).
  if (!mayPost(row, await settingsOf(scope), conn)) return toDrafted(row, "POSTING", m);
  // The final AI check, for automatic replies only (a person approved the others): fail closed.
  if (row.mode === "AUTO") {
    const verdict = await finalCheck(scope, row.draft!, live.rating ?? row.rating, live.text);
    if (verdict !== "ok") return move(row, "POSTING", m, { status: "DRAFTED", mode: "APPROVAL", reason: `final_check:${verdict}`, dueAt: null, attempt: m + 1 });
  }

  const out = await putReviewReply(access, row.locationId, row.reviewId, row.draft!);
  await settlePut(row, m, conn, out, row.mode === "AUTO" ? null : row.decidedBy, now);
}

/**
 * `reviews.reply`'s failure hook (runner.ts calls it with exhausted = true: maxAttempts is 1), like onPublishJobLost.
 * POSTING at the claim's attempt → UNKNOWN and check 1; still APPROVED at the job's own attempt (died before its claim)
 * → FAILED not_started ("nothing was posted"); anything else was settled by someone.
 */
export async function onReviewReplyFailure(payload: unknown, _error?: unknown, _exhausted?: boolean, now = new Date()) {
  const { rowId, attempt: n } = ReplyPayload.parse(payload);
  const row = await prisma.reviewReply.findFirst({ where: { id: rowId } });
  if (!row) return;
  const unknown = await prisma.$transaction(async (tx) => {
    if (!(await move(row, "POSTING", n + 1, { status: "UNKNOWN" }, tx))) return false;
    await queueCheck(tx, row, n + 1, 1, new Date(now.getTime() + FIRST_CHECK_MS));
    return true;
  });
  if (!unknown) await fail(row, "APPROVED", n, "not_started");
}

/**
 * The `reviews.reply.check` job, `{ rowId, attempt, checkNo }` (plan §8.4). Never PUTs. Acts only on the row at that
 * attempt in UNKNOWN, or in POSTING with no request behind it any more (a person's reply that died).
 */
export async function runReviewReplyCheck(payload: unknown, _lease?: unknown, now = new Date()): Promise<void> {
  await checkOnce(CheckPayload.parse(payload), now);
}

async function checkOnce({ rowId, attempt: n, checkNo }: z.infer<typeof CheckPayload>, now: Date) {
  const row = await prisma.reviewReply.findFirst({ where: { id: rowId, attempt: n, status: { in: ["UNKNOWN", "POSTING"] } } });
  if (!row) return;
  if (row.status === "POSTING") {
    const settled = new Date(now.getTime() - POSTING_SETTLED_MS);
    const { count } = await prisma.reviewReply.updateMany({ where: { ...at(row, "POSTING", n), updatedAt: { lt: settled } }, data: { status: "UNKNOWN" } });
    if (count !== 1) return; // the request settled it, or is still running and settles it itself
  }
  const conn = await businessConn(row);
  if (!conn) return fail(row, "UNKNOWN", n, "unknown"); // can't look: a person checks Google

  let live: LiveReview | null;
  try {
    live = await fetchLiveReview(googleAccess(conn, "GOOGLE_BUSINESS"), row.locationId, row.reviewId);
  } catch (e) {
    if (!(e instanceof BusinessStop || e instanceof ReconnectNeeded || e instanceof CredentialsUnavailable)) throw e;
    if (checkNo >= MAX_CHECKS) return fail(row, "UNKNOWN", n, "unknown");
    await prisma.$transaction(async (tx) => {
      if (await move(row, "UNKNOWN", n, { checks: checkNo }, tx)) await queueCheck(tx, row, n, checkNo + 1, new Date(now.getTime() + NEXT_CHECK_MS));
    });
    return;
  }
  if (live === null) return move(row, "UNKNOWN", n, { status: "SKIPPED", reason: "gone", checks: checkNo });
  if (live.reply && sameText(live.reply.comment, row.draft)) {
    return markPosted(row, "UNKNOWN", n, conn, { comment: live.reply.comment!, updatedAt: now.toISOString(), state: live.reply.state, policyViolation: live.reply.policyViolation ?? null }, row.mode === "AUTO" ? null : row.decidedBy, now);
  }
  if (live.reply) return move(row, "UNKNOWN", n, { status: "SKIPPED", reason: "answered", checks: checkNo });
  // Not there: one resend (the reply job reads live again before its PUT), then a person.
  if (row.resends >= 1) return fail(row, "UNKNOWN", n, "unknown");
  await later(row, "UNKNOWN", n, now, { resends: 1, checks: checkNo });
}

/** The check's failure hook: FAILED unknown, for a person to look on Google (N1). */
export async function onReviewReplyCheckFailure(payload: unknown) {
  const { rowId, attempt: n } = CheckPayload.parse(payload);
  const row = await prisma.reviewReply.findFirst({ where: { id: rowId } });
  if (row) await fail(row, ["POSTING", "UNKNOWN"], n, "unknown");
}

export type ManualReplyResult = { reply: ReviewReplyDto } | { pending: true };

/** The reply box's refusals, as today's texts (business.ts google()). */
const MANUAL_REFUSED: Record<Exclude<ReplyOutcome["kind"], "sent" | "unknown">, (conn: IntegrationConnection, status?: number) => PublishingError> = {
  refused: (_c, status) =>
    status === 403
      ? new PublishingError("Google refused: this account can't manage this Business Profile any more.", 502)
      : new PublishingError("Google didn't accept this. If your business isn't verified on Google yet, verify it first.", 502),
  gone: () => new PublishingError("Google couldn't find this any more. Refresh and try again.", 404),
  reconnect: (c) => new PublishingError(`Google access to ${c.displayName} was removed. Reconnect it in Business → Connections.`, 409),
  busy: () => new PublishingError("Google is busy. Try again in a minute.", 503),
};

/**
 * A person's reply box with the replies switch on (plan §8.3): claims the review's row as POSTING (mode MANUAL, their
 * text in `draft`), queues its check in the same transaction, then PUTs once and settles the row. Returns null when the
 * review isn't in the copy (older than 28 days): the caller then replies as before, with no row.
 * 409 while the app is drafting or posting this review (POSTING/UNKNOWN for at most STUCK_MS).
 */
export async function manualReply(scope: Scope & { userId: string }, conn: IntegrationConnection, reviewId: string, comment: string, now = new Date()): Promise<ManualReplyResult | null> {
  const copy = await prisma.googleReview.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, locationId: conn.externalAccountId, reviewId } });
  if (!copy) return null;
  const claimed = await claimManual(scope, conn.externalAccountId, copy, comment, now);
  const out = await putReviewReply(googleAccess(conn, "GOOGLE_BUSINESS"), conn.externalAccountId, reviewId, comment);
  await settlePut(claimed.row, claimed.attempt, conn, out, scope.userId, now, true);
  if (out.kind === "sent") {
    const reply = toReplyDto(out.reply);
    return { reply };
  }
  if (out.kind === "unknown") return { pending: true };
  throw MANUAL_REFUSED[out.kind](conn, out.kind === "refused" ? out.status : undefined);
}

const DRAFTING_BUSY = () => new PublishingError("The app is writing a draft for this review. Try again in a minute.", 409);
const POSTING_BUSY = () => new PublishingError("The app is posting a reply to this review right now.", 409);

async function claimManual(scope: Scope & { userId: string }, locationId: string, copy: { reviewId: string; createTime: Date; updateTime: Date; rating: number | null }, comment: string, now: Date) {
  const stale = new Date(now.getTime() - STUCK_MS);
  const draftingStale = new Date(now.getTime() - 10 * 60_000); // review-drafts.ts DRAFTING_STALE_MS
  const claim = { status: "POSTING", mode: "MANUAL" as const, draft: comment, claimedAt: now, reason: null, dueAt: null, googleState: null, busyTries: 0, checks: 0, resends: 0, decidedBy: scope.userId, decidedAt: now };
  for (let tries = 0; tries < 2; tries++) {
    const row = await prisma.reviewReply.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, locationId, reviewId: copy.reviewId } });
    if (row?.status === "DRAFTING" && row.updatedAt >= draftingStale) throw DRAFTING_BUSY();
    if (row && (row.status === "POSTING" || row.status === "UNKNOWN") && row.updatedAt >= stale) throw POSTING_BUSY();
    try {
      const got = await prisma.$transaction(async (tx) => {
        let r: Row & { attempt: number };
        if (!row) {
          r = await tx.reviewReply.create({ data: { workspaceId: scope.workspaceId, brandId: scope.brandId, locationId, reviewId: copy.reviewId, reviewCreateTime: copy.createTime, reviewUpdateTime: copy.updateTime, rating: copy.rating, attempt: 1, ...claim } });
        } else {
          const { count } = await tx.reviewReply.updateMany({ where: { ...at(row, row.status, row.attempt), updatedAt: row.updatedAt }, data: { ...claim, attempt: row.attempt + 1 } });
          if (count !== 1) return null;
          r = { ...row, ...claim, attempt: row.attempt + 1 };
        }
        await queueCheck(tx, r, r.attempt, 1, new Date(now.getTime() + MANUAL_CHECK_MS));
        return { row: r as Row, attempt: r.attempt };
      });
      if (got) return got;
    } catch (e) {
      // Another request (or a draft job) made the row first: read it again once.
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
    }
  }
  throw new PublishingError("This reply changed. Refresh.", 409);
}

/**
 * The daily walk (google-business-sync.ts), per page: Google's moderation of our POSTED replies (§8.5). PENDING →
 * APPROVED updates the state; REJECTED → FAILED rejected (never redrafted, choice 24a) and a counts-only notice. Only
 * rows still POSTED change (N7).
 */
export async function settleWalkedReplies(source: Scope & { externalId: string }, reviews: CopiedReview[]) {
  const replied = reviews.filter((r) => r.replyState);
  if (!replied.length) return;
  const rows = await prisma.reviewReply.findMany({
    where: { workspaceId: source.workspaceId, brandId: source.brandId, locationId: source.externalId, status: "POSTED", reviewId: { in: replied.map((r) => r.reviewId) } },
    select: { id: true, reviewId: true, attempt: true, googleState: true, mode: true, decidedBy: true },
  });
  const byId = new Map(replied.map((r) => [r.reviewId, r]));
  let rejected = 0;
  // A person's own replies that Google rejected: each sender's count, for their own notice.
  const senders = new Map<string, number>();
  for (const row of rows) {
    const r = byId.get(row.reviewId)!;
    if (r.replyState === row.googleState) continue;
    const where = { ...at({ ...row, ...source }, "POSTED", row.attempt), googleState: row.googleState };
    // The copy keeps no policyViolation: the walk's reason is "rejected"; the reply's live read shows Google's word.
    const data = r.replyState === "REJECTED" ? { status: "FAILED", reason: rejectedReason(null), googleState: "REJECTED" } : { googleState: r.replyState };
    const { count } = await prisma.reviewReply.updateMany({ where, data });
    if (!count || r.replyState !== "REJECTED") continue;
    if (row.mode !== "MANUAL") rejected++;
    else if (row.decidedBy) senders.set(row.decidedBy, (senders.get(row.decidedBy) ?? 0) + 1);
  }
  if (rejected) await notifyReviewReplies(source, "problems", rejected);
  for (const [userId, n] of senders) await notifyReviewReplies(source, "problems", n, new Date(), userId);
}

/**
 * The daily sweep's backstop (N1): rows no job moved for a day. POSTING/UNKNOWN → FAILED unknown; APPROVED due over a
 * day ago → FAILED not_started. A notice per brand, counts only. Ceiling: one statement each, all brands.
 */
export async function sweepStuckReplies(now = new Date()) {
  const dayAgo = Prisma.sql`(${new Date(now.getTime() - SWEEP_AFTER_MS).toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
  const lost = await prisma.$queryRaw<{ workspaceId: string; brandId: string; mode: string; decidedBy: string | null; n: number }[]>`
    WITH moved AS (
      UPDATE "ReviewReply" SET
        status = 'FAILED',
        reason = CASE WHEN status = 'APPROVED' THEN 'not_started' ELSE 'unknown' END,
        "dueAt" = NULL, "updatedAt" = now()
      WHERE (status IN ('POSTING', 'UNKNOWN') AND "updatedAt" < ${dayAgo})
         OR (status = 'APPROVED' AND "dueAt" < ${dayAgo})
      RETURNING "workspaceId", "brandId", mode, CASE WHEN mode = 'MANUAL' THEN "decidedBy" END AS "decidedBy"
    )
    SELECT "workspaceId", "brandId", mode, "decidedBy", count(*)::int AS n FROM moved GROUP BY 1, 2, 3, 4`;
  for (const g of lost) await tellProblem(g, g.n);
}
