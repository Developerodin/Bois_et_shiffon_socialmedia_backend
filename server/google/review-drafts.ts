import { Prisma, type DataSource, type GoogleReview, type ReviewReply } from "@prisma/client";
import { z } from "zod";
import { REVIEW_REPLY_KEYS } from "@/server/auth/permissions";
import { giveBackHit, hitRateLimit } from "@/server/auth/rate-limit";
import { draftReviewReply } from "@/server/customers/drafts";
import { prisma } from "@/server/db/prisma";
import { BusinessStop, fetchLiveReview, fetchLiveReviewPage, type LiveReview } from "@/server/data/google-business";
import { brandTimeZone, zoneToday } from "@/server/data/sources";
import { brandReviewLanguages, checkAutoReply, checkReviewText, MAX_REPLY_BYTES, safeReviewerName, type ReviewCheck } from "@/server/google/review-guards";
import type { ReviewLanguage } from "@/server/google/review-language";
import { findRequest, REFUSAL_REPLIES } from "@/server/google/review-requests";
import { effectiveMode, type ReplyMode } from "@/server/google/review-reply-settings";
import { googleAccess } from "@/server/integrations/google-ads";
import { reviewRepliesEnabled } from "@/server/integrations/google-business-api";
import { enqueueJob } from "@/server/jobs/queue";
import { alertRecipients } from "@/server/notifications/ads";
import { CredentialsUnavailable, ReconnectNeeded } from "@/server/services/reconnect-needed";

/**
 * The review-reply draft job `reviews.draft` (Google Business plan §8.1–8.2, R4a). Queued by the Business Profile sync's
 * afterRun with the source id only; never in the sync's own slot (P1). Nothing runs while GOOGLE_REVIEW_REPLIES_ENABLED
 * is off.
 *
 * 1. Pick: reviews in the copy with no reply, created after the settings' `since` and in the last PICK_DAYS, with no
 *    reply row yet (or one whose drafting failed under MAX_AI_ATTEMPTS times, or one stuck DRAFTING for 10 minutes: a
 *    crashed job, counted as an AI failure).
 * 2. Read texts live (page 1–2 of reviews.list, then reviews.get for any not found). Texts and names stay in this job's
 *    memory: never in a row, a payload, a log or a notice (M1). A review gone → SKIPPED gone; answered meanwhile → left
 *    for the copy to catch up.
 * 3. Per review: one hit on the brand's cap (DRAFTS_PER_DAY, counted per attempt: a failing AI can't run up cost),
 *    then claim a text-free DRAFTING row before the AI call (N7), so two jobs never pay twice for one review.
 * 4. Route by code before the model (S1, N3): AUTO only for a brand in AUTO with valid consent, a rating in autoStars,
 *    text or rating-only allowed, a review the guards pass in a brand language, and no rejected reply. Else APPROVAL.
 * 5. Draft (draftReviewReply), from the review text fenced in the prompt (AUTO_DRAFT_SEES_REVIEW_TEXT). A review that
 *    asks to ignore or reveal the instructions, or for offers or codes (findRequest), never reaches the model: it gets
 *    the fixed REFUSAL_REPLIES text, and its route ignores only the guard hits that are that request. Then the output
 *    checks (checkAutoReply) on either: any hit moves AUTO → APPROVAL, never back.
 * 6. Save: AUTO → APPROVED with dueAt = now + hold and a `reviews.reply` job (R4b runs it; until then an older worker
 *    hands it back), in a transaction that re-reads the settings FOR SHARE (a settings change waits, or wins and the row
 *    is DRAFTED). APPROVAL → DRAFTED and the grouped daily REVIEW_REPLY notice. AI failure → text-free FAILED reason
 *    ai; at MAX_AI_ATTEMPTS a "couldn't be written" notice and no more tries (C11).
 *
 * Failure modes: Google refusing or not answering stops this run quietly (the next sync queues another); a crash
 * between claim and save leaves DRAFTING, retried after 10 minutes as an AI failure. Ceiling: one job drafts in series,
 * at most DRAFTS_PER_DAY a brand a day (~50 AI calls); upgrade path: draft in parallel per brand.
 */

export const REVIEWS_DRAFT_JOB = "reviews.draft";
/** The reply job (R4b): one per APPROVED row, `{ rowId, attempt }`, key review-reply:<rowId>:<attempt>. */
export const REVIEWS_REPLY_JOB = "reviews.reply";
/** How late a new review may be picked (owner choice 22a; the code's maximum is 14). */
export const PICK_DAYS = 7;
export const DRAFTING_STALE_MS = 10 * 60_000;
export const MAX_AI_ATTEMPTS = 3;
/** AI draft attempts per brand per day (choice 15a). */
export const DRAFTS_PER_DAY = 50;
/** How far back the repeat check looks at this location's automatic replies. */
const REPEAT_DAYS = 28;
/**
 * Reviews read from the copy per run before the worked-on ones (waiting, skipped) are left out, so those never use up
 * the run's DRAFTS_PER_DAY. Ceiling: a location with more than this many unanswered reviews worked on in PICK_DAYS
 * would stop picking new ones; upgrade path: leave them out in the query (NOT EXISTS on ReviewReply).
 */
const PICK_SCAN = 500;
const LIVE_PAGES = 2;
const MAX_GETS = 10;
const DAY_MS = 86_400_000;

const Payload = z.object({ sourceId: z.string().min(1).max(100) });

/** afterRun's step: one draft job per finished sync run (the key carries the run's time, so Sync now twice queues two). */
export async function enqueueReviewDrafts(source: Pick<DataSource, "id" | "workspaceId" | "brandId">, at = new Date()) {
  if (!reviewRepliesEnabled()) return null;
  return enqueueJob({ type: REVIEWS_DRAFT_JOB, workspaceId: source.workspaceId, brandId: source.brandId, payload: { sourceId: source.id }, idempotencyKey: `reviews:draft:${source.id}:${at.getTime()}` });
}

export type Route = "AUTO" | "APPROVAL";

/**
 * A review's flags that are the refused request itself: the fixed reply quotes and answers none of it. Language,
 * sensitive subjects, staff names and other scripts still send it to a person.
 */
const REQUEST_FLAGS = new Set<string>(["offer", "contact", "instruction", "link", "email", "handle", "phone", "money", "code"]);

/** Step 4: the route, by code only. The model's answer is never an input. */
export function routeReview(input: {
  mode: ReplyMode;
  autoStars: readonly number[];
  ratingOnly: boolean;
  rating: number | null;
  text: string;
  displayName: string | null;
  /** The copy's and the live reply state: a REJECTED reply is never routed AUTO. */
  replyStates: readonly (string | null | undefined)[];
  brandLanguages: readonly string[];
  /** The review asks for something refused (findRequest) and gets the fixed reply: the flags of that request don't count. */
  refused?: boolean;
}): { route: Route; check: ReviewCheck } {
  const check = checkReviewText({ text: input.text, displayName: input.displayName, brandLanguages: input.brandLanguages });
  const clean = input.refused ? check.flags.every((f) => REQUEST_FLAGS.has(f)) : check.autoAllowed;
  const auto =
    input.mode === "AUTO" &&
    input.rating !== null && input.rating >= 4 && input.autoStars.includes(input.rating) &&
    (input.text.trim() !== "" || input.ratingOnly) &&
    clean &&
    !input.replyStates.includes("REJECTED");
  return { route: auto ? "AUTO" : "APPROVAL", check };
}

/**
 * Words that read as names (capitalised, not a sentence's first word), joined: left out of the repeat check on both
 * sides, so "Thank you, Marie!" repeats "Thank you, Paul!" (N7). Rows keep no reviewer name, so the name is found in
 * the text. German nouns are capitalised too: they drop out as well, which only finds more repeats (to a person).
 */
export function nameLikeWords(text: string): string {
  const out: string[] = [];
  for (const sentence of text.split(/[.!?¡¿\n]+/)) {
    for (const w of (sentence.match(/\p{L}[\p{L}'’-]*/gu) ?? []).slice(1)) if (/^\p{Lu}\p{Ll}/u.test(w)) out.push(w);
  }
  return out.join(" ");
}

type Candidate = Pick<GoogleReview, "reviewId" | "rating" | "createTime" | "updateTime" | "replyState"> & { row: Pick<ReviewReply, "id" | "attempt" | "status" | "aiAttempts"> | null };

async function pickCandidates(source: DataSource, since: Date, now: Date): Promise<Candidate[]> {
  const from = new Date(Math.max(since.getTime(), now.getTime() - PICK_DAYS * DAY_MS));
  const reviews = await prisma.googleReview.findMany({
    where: { workspaceId: source.workspaceId, brandId: source.brandId, locationId: source.externalId, replied: false, createTime: { gte: from } },
    select: { reviewId: true, rating: true, createTime: true, updateTime: true, replyState: true },
    orderBy: { createTime: "asc" },
    take: PICK_SCAN,
  });
  if (!reviews.length) return [];
  const rows = await prisma.reviewReply.findMany({
    where: { workspaceId: source.workspaceId, brandId: source.brandId, locationId: source.externalId, reviewId: { in: reviews.map((r) => r.reviewId) } },
    select: { id: true, reviewId: true, attempt: true, status: true, reason: true, aiAttempts: true, updatedAt: true },
  });
  const byReview = new Map(rows.map((r) => [r.reviewId, r]));
  const stale = now.getTime() - DRAFTING_STALE_MS;
  return reviews.flatMap((r): Candidate[] => {
    const row = byReview.get(r.reviewId);
    if (!row) return [{ ...r, row: null }];
    const retry = (row.status === "FAILED" && row.reason === "ai" && row.aiAttempts < MAX_AI_ATTEMPTS) || (row.status === "DRAFTING" && row.updatedAt.getTime() < stale);
    return retry ? [{ ...r, row }] : [];
  }).slice(0, DRAFTS_PER_DAY);
}

/** Step 2: the candidates live. Missing from the map: not read this run; null: gone. */
async function readLive(source: DataSource, ids: string[], signal?: AbortSignal) {
  const access = googleAccess({ id: source.connectionId!, workspaceId: source.workspaceId, brandId: source.brandId }, "GOOGLE_BUSINESS");
  const want = new Set(ids);
  const found = new Map<string, LiveReview | null>();
  let token: string | null = null;
  for (let page = 0; page < LIVE_PAGES && found.size < want.size; page++) {
    const read = await fetchLiveReviewPage(access, source.externalId, token, signal);
    for (const r of read.reviews) if (want.has(r.reviewId)) found.set(r.reviewId, r);
    if (!read.nextPageToken) break;
    token = read.nextPageToken;
  }
  for (const id of ids.filter((i) => !found.has(i)).slice(0, MAX_GETS)) found.set(id, await fetchLiveReview(access, source.externalId, id, signal));
  return found;
}

type Claimed = { id: string; attempt: number; aiAttempts: number };

/** Step 3: a text-free DRAFTING row, or null when another job has it. A stale DRAFTING row counts one AI failure. */
async function claim(source: DataSource, c: Candidate, live: LiveReview, mode: Route, now: Date): Promise<Claimed | null> {
  const scope = { workspaceId: source.workspaceId, brandId: source.brandId };
  if (!c.row) {
    try {
      const row = await prisma.reviewReply.create({
        data: { ...scope, locationId: source.externalId, reviewId: c.reviewId, reviewCreateTime: c.createTime, reviewUpdateTime: live.updateTime ?? c.updateTime, rating: c.rating, status: "DRAFTING", mode, attempt: 1 },
        select: { id: true, attempt: true, aiAttempts: true },
      });
      return row;
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return null;
      throw e;
    }
  }
  const n = c.row.attempt;
  const where = { id: c.row.id, ...scope, attempt: n };
  const { count } =
    c.row.status === "DRAFTING"
      ? await prisma.reviewReply.updateMany({ where: { ...where, status: "DRAFTING", updatedAt: { lt: new Date(now.getTime() - DRAFTING_STALE_MS) } }, data: { attempt: n + 1, aiAttempts: { increment: 1 }, mode } })
      : await prisma.reviewReply.updateMany({ where: { ...where, status: "FAILED", reason: "ai", aiAttempts: { lt: MAX_AI_ATTEMPTS } }, data: { status: "DRAFTING", reason: null, attempt: n + 1, mode, reviewUpdateTime: live.updateTime ?? c.updateTime } });
  if (count !== 1) return null;
  return { id: c.row.id, attempt: n + 1, aiAttempts: c.row.aiAttempts + (c.row.status === "DRAFTING" ? 1 : 0) };
}

/** AI failure (C11): text-free FAILED reason ai. Returns whether this was the last try. */
async function failAi(scope: { workspaceId: string; brandId: string }, row: Claimed, counted = false) {
  const aiAttempts = row.aiAttempts + (counted ? 0 : 1);
  await prisma.reviewReply.updateMany({
    where: { id: row.id, ...scope, status: "DRAFTING", attempt: row.attempt },
    data: { status: "FAILED", reason: "ai", aiAttempts, draft: null },
  });
  return aiAttempts >= MAX_AI_ATTEMPTS;
}

/** Step 6. Returns the route saved, or null when the row had moved on. */
async function save(scope: { workspaceId: string; brandId: string }, row: Claimed, route: Route, out: { draft: string; language: ReviewLanguage | null; aiRunId: string | null }, now: Date): Promise<Route | null> {
  return prisma.$transaction(async (tx) => {
    let final = route;
    let hold = 0;
    // Locked against a settings PUT and a disconnect (C6, N6): they wait for this, or ran first and this sees them.
    // Settings first, then the row: the order the PUT and the disconnect take them in, so no deadlock.
    const [s] = await tx.$queryRaw<{ mode: string; consentAt: Date | null; consentVersion: number | null; holdMinutes: number; since: Date | null }[]>`
      SELECT mode, "consentAt", "consentVersion", "holdMinutes", since FROM "ReviewReplySettings"
      WHERE "brandId" = ${scope.brandId} AND "workspaceId" = ${scope.workspaceId} FOR SHARE`;
    if (!s?.since) {
      // Disconnected (or another location) while drafting: its rows were deleted, so this one goes too, draft unsaved.
      await tx.reviewReply.deleteMany({ where: { id: row.id, ...scope, status: "DRAFTING", attempt: row.attempt } });
      return null;
    }
    if (route === "AUTO") {
      if (effectiveMode(s) === "AUTO") hold = s.holdMinutes;
      else final = "APPROVAL";
    }
    const next = row.attempt + 1;
    const dueAt = new Date(now.getTime() + hold * 60_000);
    const { count } = await tx.reviewReply.updateMany({
      where: { id: row.id, ...scope, status: "DRAFTING", attempt: row.attempt },
      data:
        final === "AUTO"
          ? { status: "APPROVED", mode: "AUTO", dueAt, attempt: next, draft: out.draft, language: out.language, aiRunId: out.aiRunId }
          : { status: "DRAFTED", mode: "APPROVAL", draft: out.draft, language: out.language, aiRunId: out.aiRunId },
    });
    if (count !== 1) return null;
    if (final === "AUTO") {
      await enqueueJob({ type: REVIEWS_REPLY_JOB, ...scope, payload: { rowId: row.id, attempt: next }, runAt: dueAt, maxAttempts: 1, idempotencyKey: `review-reply:${row.id}:${next}` }, tx);
    }
    return final;
  });
}

const withSignature = (draft: string, signature: string | null) => (signature ? `${draft}\n\n${signature}` : draft);
const withoutSignature = (text: string, signature: string | null) => (signature && text.endsWith(`\n\n${signature}`) ? text.slice(0, -(signature.length + 2)) : text);

/** The `reviews.draft` job (see the module comment). */
export async function runReviewDrafts(payload: unknown, _lease?: unknown, now = new Date()) {
  if (!reviewRepliesEnabled()) return;
  const { sourceId } = Payload.parse(payload);
  const source = await prisma.dataSource.findFirst({ where: { id: sourceId, kind: "GOOGLE_BUSINESS", status: { not: "OFF" } } });
  if (!source?.connectionId) return;
  const scope = { workspaceId: source.workspaceId, brandId: source.brandId };
  const [connection, settings, brand] = await Promise.all([
    prisma.integrationConnection.findFirst({ where: { id: source.connectionId, ...scope, status: "ACTIVE" }, select: { id: true } }),
    prisma.reviewReplySettings.findFirst({ where: { brandId: scope.brandId, workspaceId: scope.workspaceId } }),
    prisma.brand.findFirst({ where: { id: scope.brandId, workspaceId: scope.workspaceId, status: "ACTIVE" }, select: { displayName: true, profile: { select: { locales: true } } } }),
  ]);
  const mode = effectiveMode(settings);
  if (!connection || !brand || !settings?.since || mode === "OFF") return;

  const candidates = await pickCandidates(source, settings.since, now);
  if (!candidates.length) return;
  let live: Map<string, LiveReview | null>;
  try {
    live = await readLive(source, candidates.map((c) => c.reviewId));
  } catch (e) {
    // Google refused or didn't answer, or the login is gone: nothing drafted, the next sync queues another run.
    if (e instanceof BusinessStop || e instanceof ReconnectNeeded || e instanceof CredentialsUnavailable) {
      console.warn("[review-drafts] reviews not read; tried again after the next sync", scope.brandId, e instanceof BusinessStop ? e.reason : e.name);
      return;
    }
    throw e;
  }

  const brandLanguages = brandReviewLanguages(Array.isArray(brand.profile?.locales) ? (brand.profile.locales as unknown[]).filter((l): l is string => typeof l === "string") : []);
  const recent = (
    await prisma.reviewReply.findMany({
      where: { ...scope, locationId: source.externalId, mode: "AUTO", status: { in: ["APPROVED", "POSTING", "UNKNOWN", "POSTED"] }, createdAt: { gte: new Date(now.getTime() - REPEAT_DAYS * DAY_MS) }, draft: { not: null } },
      select: { draft: true },
    })
  ).map((r) => {
    const text = withoutSignature(r.draft!, settings.signature);
    return { text, reviewerName: nameLikeWords(text) };
  });

  const capKey = `drafts:auto:${scope.brandId}`;
  let drafted = 0;
  let gaveUp = 0;
  for (const c of candidates) {
    const lv = live.get(c.reviewId);
    if (lv === undefined) continue;
    if (lv === null) {
      await prisma.reviewReply.createMany({
        data: [{ ...scope, locationId: source.externalId, reviewId: c.reviewId, reviewCreateTime: c.createTime, rating: c.rating, status: "SKIPPED", reason: "gone", mode: "APPROVAL" }],
        skipDuplicates: true,
      });
      continue;
    }
    if (lv.reply && lv.reply.state !== "REJECTED") continue;

    const refused = findRequest(lv.text) !== null;
    const { route, check } = routeReview({ mode, autoStars: settings.autoStars, ratingOnly: settings.ratingOnly, rating: lv.rating ?? c.rating, text: lv.text, displayName: lv.displayName, replyStates: [c.replyState, lv.reply?.state], brandLanguages, refused });
    if (!(await hitRateLimit(capKey, DRAFTS_PER_DAY, DAY_MS)).allowed) break;
    const row = await claim(source, c, lv, route, now);
    if (!row) {
      await giveBackHit(capKey);
      continue;
    }
    if (row.aiAttempts >= MAX_AI_ATTEMPTS) {
      // A crashed draft was its last try.
      if (await failAi(scope, row, true)) gaveUp++;
      continue;
    }

    // A refused request is answered in the review's language, else the brand's first one (owner's rule 2026-12-22).
    const language = check.language === "unknown" ? (refused ? (brandLanguages[0] ?? "en") : null) : check.language;
    const reviewerName = safeReviewerName(lv.displayName);
    let aiRunId: string | null = null;
    let out: { draft: string; language: string };
    if (refused) out = { draft: REFUSAL_REPLIES[language!], language: language! };
    else {
      try {
        out = await draftReviewReply(scope, { auto: route === "AUTO", rating: lv.rating ?? c.rating, language, reviewerName, text: lv.text }, (id) => (aiRunId = id));
      } catch (e) {
        console.warn("[review-drafts] draft not written", scope.brandId, (e as Error)?.name ?? null);
        if (await failAi(scope, row)) gaveUp++;
        continue;
      }
    }

    let final = route;
    if (route === "AUTO") {
      const verdict = checkAutoReply({ reply: out.draft, reviewText: lv.text, reviewLanguage: check.language, modelLanguage: out.language, brandLanguages, brandName: brand.displayName, reviewerName: [reviewerName, nameLikeWords(out.draft)].filter(Boolean).join(" "), recentReplies: recent });
      if (!verdict.autoAllowed) final = "APPROVAL";
    }
    const draft = withSignature(out.draft, settings.signature);
    if (Buffer.byteLength(draft, "utf8") > MAX_REPLY_BYTES) final = "APPROVAL";
    const saved = await save(scope, row, final, { draft, language, aiRunId }, now);
    if (saved === "AUTO") recent.push({ text: out.draft, reviewerName: nameLikeWords(out.draft) });
    if (saved === "APPROVAL") drafted++;
  }
  if (drafted) await notifyReviewReplies(scope, "drafts", drafted, now);
  if (gaveUp) await notifyReviewReplies(scope, "ai_failed", gaveUp, now);
}

/** What a REVIEW_REPLY notice stores: the event (drafts waiting, drafts not written, replies that need a person: R4b) and a count. No review id, name or text (S4). */
export type ReviewReplyNoticeData = { event: "drafts" | "ai_failed" | "problems"; count: number };

/**
 * One grouped notice a day per recipient, brand and event (choice 16a): a later run the same brand-local day adds to its
 * count and marks it unread again. Recipients: REVIEW_REPLY_KEYS holders (checked again when the bell reads it); with
 * `onlyUserId`, just that person, if they still hold them (a person's own reply that failed later: review-replies.ts).
 */
export async function notifyReviewReplies(scope: { workspaceId: string; brandId: string }, event: ReviewReplyNoticeData["event"], count: number, now = new Date(), onlyUserId?: string) {
  const to = (await alertRecipients(scope, REVIEW_REPLY_KEYS)).filter((u) => onlyUserId === undefined || u === onlyUserId);
  if (!to.length) return;
  const day = zoneToday(await brandTimeZone(scope), now);
  const rows = to.map((userId) => {
    const data: ReviewReplyNoticeData = { event, count };
    return Prisma.sql`(gen_random_uuid()::text, ${userId}, ${scope.workspaceId}, ${scope.brandId}, 'REVIEW_REPLY'::"NotificationKind", ${JSON.stringify(data)}::jsonb, ${`REVIEW_REPLY:${userId}:${scope.brandId}:${event}:${day}`})`;
  });
  await prisma.$executeRaw`
    INSERT INTO "Notification" (id, "userId", "workspaceId", "brandId", kind, data, "dedupeKey")
    VALUES ${Prisma.join(rows)}
    ON CONFLICT ("dedupeKey") DO UPDATE SET
      data = jsonb_set(COALESCE("Notification".data, '{}'::jsonb), '{count}', to_jsonb(COALESCE(("Notification".data->>'count')::int, 0) + ${count}::int)),
      "readAt" = NULL`;
}
