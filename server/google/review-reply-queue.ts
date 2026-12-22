import type { ReviewReply } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/server/db/prisma";
import { businessReviews, REPLY_MAX_BYTES, type ReviewDto } from "@/server/google/business";
import { effectiveMode } from "@/server/google/review-reply-settings";
import { queueReply, STUCK_MS } from "@/server/google/review-replies";
import { reviewRepliesEnabled } from "@/server/integrations/google-business-api";
import { PublishingError } from "@/server/services/publishing";

/**
 * The reply queue's reads and a person's actions on a row (Google Business plan §8.3, §9). Every lookup is by id +
 * workspace + brand (another brand's row is a 404, S3); every change is one conditional UPDATE on the status and the
 * `attempt` the person saw (zero rows → 409 "This reply changed. Refresh."), and adds 1 to `attempt`.
 *
 * | Action  | Allowed from                                                        | Result                              |
 * | Edit    | DRAFTED, APPROVED, FAILED (not `ai`)                                | text saved, DRAFTED                 |
 * | Approve | DRAFTED, FAILED (not `ai`, not `rejected`: edit first), UNKNOWN,    | APPROVED now, mode APPROVAL, a new  |
 * |         | POSTING stuck STUCK_MS                                              | `reviews.reply` job, counters reset |
 * | Skip    | DRAFTED, APPROVED, FAILED, UNKNOWN, POSTING stuck                   | SKIPPED person, text cleared        |
 * Approve from UNKNOWN is safe: the job reads the review live before any PUT, and finds our reply if it landed.
 */

type Scope = { workspaceId: string; brandId: string; userId: string };

export const REPLY_GROUPS = ["queue", "sent", "problems"] as const;
export type ReplyGroup = (typeof REPLY_GROUPS)[number];
/** queue: waiting or on its way; sent: on Google; problems: a person should look (incl. SKIPPED edited, choice 14a). */
const GROUP_WHERE: Record<ReplyGroup, object> = {
  queue: { status: { in: ["DRAFTED", "APPROVED", "POSTING", "UNKNOWN"] } },
  sent: { status: "POSTED" },
  problems: { OR: [{ status: "FAILED" }, { status: "SKIPPED", reason: "edited" }] },
};
const LIST_MAX = 100;

export type ReplyRowDto = {
  id: string;
  reviewId: string;
  rating: number | null;
  language: string | null;
  draft: string | null;
  status: string;
  /** Fixed words (ai, gone, answered, edited, refused, reconnect, busy, unknown, not_started, rejected[:WORD], person). */
  reason: string | null;
  mode: string;
  /** Send it back with an action. */
  attempt: number;
  dueAt: string | null;
  postedAt: string | null;
  /** Google's moderation after posting: PENDING ("waiting for Google"), APPROVED, REJECTED. */
  googleState: string | null;
  /** POSTING or UNKNOWN for longer than STUCK_MS: a person may Approve or Skip. */
  stuck: boolean;
  createdAt: string;
  /** The review live from Google (page 1, newest 50); null when it isn't there or Google didn't answer. */
  review: Pick<ReviewDto, "author" | "rating" | "comment" | "createdAt" | "reply"> | null;
};

const isStuck = (r: Pick<ReviewReply, "status" | "updatedAt">, now: Date) => (r.status === "POSTING" || r.status === "UNKNOWN") && r.updatedAt.getTime() < now.getTime() - STUCK_MS;

/** GET review-replies?status=queue|sent|problems: the newest LIST_MAX rows, merged with the live reviews. */
export async function listReplies(scope: Scope, group: ReplyGroup, now = new Date()) {
  const rows = await prisma.reviewReply.findMany({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, ...GROUP_WHERE[group] },
    orderBy: [{ reviewCreateTime: "desc" }, { id: "asc" }],
    take: LIST_MAX,
  });
  let live = new Map<string, ReviewDto>();
  let liveRead = true;
  if (rows.length) {
    try {
      const page = await businessReviews(scope);
      live = new Map(page.reviews.map((r) => [r.id, r]));
    } catch (e) {
      // The queue still shows our rows; the review texts come back on the next read.
      if (!(e instanceof PublishingError)) throw e;
      liveRead = false;
    }
  }
  const replies: ReplyRowDto[] = rows.map((r) => {
    const v = live.get(r.reviewId);
    return {
      id: r.id, reviewId: r.reviewId, rating: r.rating, language: r.language, draft: r.draft, status: r.status, reason: r.reason, mode: r.mode, attempt: r.attempt,
      dueAt: r.dueAt?.toISOString() ?? null, postedAt: r.postedAt?.toISOString() ?? null, googleState: r.googleState, stuck: isStuck(r, now), createdAt: r.createdAt.toISOString(),
      review: v ? { author: v.author, rating: v.rating, comment: v.comment, createdAt: v.createdAt, reply: v.reply } : null,
    };
  });
  return { replies, liveRead };
}

export const AttemptBody = z.object({ attempt: z.number().int().min(0) }).strict();
const TOO_LONG = "This reply is too long for Google. Shorten it and try again.";
export const EditBody = z
  .object({ draft: z.string().trim().min(1).max(4000).refine((c) => Buffer.byteLength(c, "utf8") <= REPLY_MAX_BYTES, TOO_LONG), attempt: z.number().int().min(0) })
  .strict();

const changed = () => new PublishingError("This reply changed. Refresh.", 409);

async function rowOf(scope: Scope, id: string) {
  const row = await prisma.reviewReply.findFirst({ where: { id, workspaceId: scope.workspaceId, brandId: scope.brandId } });
  if (!row) throw new PublishingError("Not found", 404);
  return row;
}

/** The conditional write on the row as the person saw it (status, attempt; a POSTING row only while still stuck). */
function seen(row: ReviewReply, now: Date) {
  return {
    id: row.id, workspaceId: row.workspaceId, brandId: row.brandId, status: row.status, attempt: row.attempt,
    ...(row.status === "POSTING" && { updatedAt: { lt: new Date(now.getTime() - STUCK_MS) } }),
  };
}

const audit = (scope: Scope, row: ReviewReply, action: string, metadata: Record<string, unknown> = {}) => ({
  workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action, entityType: "ReviewReply", entityId: row.id, metadata: { from: row.status, ...metadata },
});

const isRejected = (r: Pick<ReviewReply, "reason">) => r.reason === "rejected" || !!r.reason?.startsWith("rejected:");

/** PATCH review-replies/[id] `{ draft, attempt }`: the person's text, back to DRAFTED (an edit always needs a new Approve). */
export async function editReply(scope: Scope, id: string, body: z.infer<typeof EditBody>, now = new Date()) {
  const row = await rowOf(scope, id);
  const allowed = row.status === "DRAFTED" || row.status === "APPROVED" || (row.status === "FAILED" && row.reason !== "ai");
  if (!allowed || row.attempt !== body.attempt) throw changed();
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.reviewReply.updateMany({ where: seen(row, now), data: { status: "DRAFTED", draft: body.draft, mode: "APPROVAL", reason: null, dueAt: null, attempt: row.attempt + 1 } });
    if (count !== 1) throw changed();
    await tx.auditEvent.create({ data: audit(scope, row, "google.review.reply_edited") });
  });
}

/** POST review-replies/[id]/approve `{ attempt }` (choice 11a: publish.execute). Posts now through a new reply job. */
export async function approveReply(scope: Scope, id: string, body: z.infer<typeof AttemptBody>, now = new Date()) {
  const row = await rowOf(scope, id);
  const allowed =
    row.status === "DRAFTED" || row.status === "UNKNOWN" || (row.status === "POSTING" && isStuck(row, now)) ||
    (row.status === "FAILED" && row.reason !== "ai" && !isRejected(row));
  if (row.status === "FAILED" && isRejected(row) && row.attempt === body.attempt) throw new PublishingError("Google rejected this reply. Edit it before sending it again.", 409);
  if (!allowed || !row.draft || row.attempt !== body.attempt) throw changed();
  const settings = await prisma.reviewReplySettings.findFirst({ where: { brandId: scope.brandId, workspaceId: scope.workspaceId } });
  if (!reviewRepliesEnabled() || effectiveMode(settings) === "OFF") throw new PublishingError("Review replies are off. Turn them on in Reply settings first.", 409);
  const next = row.attempt + 1;
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.reviewReply.updateMany({
      where: seen(row, now),
      data: { status: "APPROVED", mode: "APPROVAL", reason: null, dueAt: now, decidedBy: scope.userId, decidedAt: now, attempt: next, busyTries: 0, checks: 0, resends: 0 },
    });
    if (count !== 1) throw changed();
    await queueReply(tx, row, next, now);
    await tx.auditEvent.create({ data: audit(scope, row, "google.review.reply_approved") });
  });
}

/** POST review-replies/[id]/skip `{ attempt }`: no reply from the app for this review; the text goes. */
export async function skipReply(scope: Scope, id: string, body: z.infer<typeof AttemptBody>, now = new Date()) {
  const row = await rowOf(scope, id);
  const allowed = ["DRAFTED", "APPROVED", "FAILED", "UNKNOWN"].includes(row.status) || (row.status === "POSTING" && isStuck(row, now));
  if (!allowed || row.attempt !== body.attempt) throw changed();
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.reviewReply.updateMany({ where: seen(row, now), data: { status: "SKIPPED", reason: "person", draft: null, dueAt: null, decidedBy: scope.userId, decidedAt: now, attempt: row.attempt + 1 } });
    if (count !== 1) throw changed();
    await tx.auditEvent.create({ data: audit(scope, row, "google.review.reply_skipped") });
  });
}
