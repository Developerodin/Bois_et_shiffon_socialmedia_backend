import type { Prisma } from "@prisma/client";
import { brandZone } from "@/server/brand-zone";
import { prisma } from "@/server/db/prisma";
import { enqueueJob } from "@/server/jobs/queue";
import { channelsOff, ownSwitchName, offWhere, restSwitchedOff } from "@/server/services/x-allowed";
import { noRefreshProviders, type OAuthProvider } from "@/server/integrations/providers";
import { dayStart, wallTime } from "@/server/content/offer-checks";
import { approvedMedia, currentApproval, framesOut, loadItem, lock, productGate, PUBLISH_JOB, PublishingError, sameList, TX } from "@/server/services/publishing";
import { recordDateChange, sameInstant as same } from "@/server/services/date-history";
import { xSpendWarning } from "@/server/services/x-spend";
import { CHAT_CHANNELS, isReelChannel, POST_DATE_FINAL, POST_DATE_PERMISSION, postDateMode, postDateRefusal, type PostDateWarning } from "@/shared";

/**
 * A post's planned date and time (ContentItem.scheduledFor), set, changed, cleared or moved by a person. One action for
 * the post panel, the New post flow and (later) calendar drag-and-drop. Owner's rules (2026-12-03):
 * - Before it is booked (FREE): set, change or clear, any number of times; content.create, as editing the post.
 * - SCHEDULED: Move only (no clearing), to a time from now on; publish.execute, as scheduling.
 * - Published, reviewed, rejected, cancelled: read-only.
 * A date change never publishes and never re-asks for approval: it doesn't touch the version or the decisions, and it
 * never calls autoPublish (only an approval does). It starts no agent run and queues no job, except Move's one
 * replacement publish job.
 */
export const DATE_ACTIONS = ["content.date.set", "content.date.clear", "content.date.move"];
export type DateWarning = PostDateWarning;
export type DateChange = { from: Date | null; to: Date | null; timeZone: string; warnings: DateWarning[]; replayed: boolean };

/** The local day `at` falls on in `zone`, as [start, end). A day starting in a DST gap starts at its first real minute (dayStart). */
export function dayBounds(at: Date, zone: string): [Date, Date] {
  const day = wallTime(at, zone).slice(0, 10);
  const next = new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10) + 1)).toISOString().slice(0, 10);
  return [dayStart(day, zone), dayStart(next, zone)];
}

/**
 * Sets (to: a date), clears (to: null) or, for a scheduled post, moves its date. `from` is the date the person saw:
 * the compare-and-set token, checked under the post's lock, so of two changes made from the same view exactly one
 * wins (the other: 409). `requestId` makes a retry return the first result without a second change or notice.
 *
 * Move swaps the booking inside ONE transaction: the old attempt goes SCHEDULED → CANCELLED by compare-and-set and a new
 * SCHEDULED attempt plus its publish job are created. The publish worker claims an attempt with its own
 * compare-and-set (executePublication: SCHEDULED → PUBLISHING, by attempt id), so the attempt id is the fencing
 * token: a worker holding the old job finds the old attempt CANCELLED and posts nothing; a worker that claimed first
 * leaves it PUBLISHING and Move is refused ("being published right now"), never a second booking. A failure anywhere
 * rolls the whole swap back, so the old booking stands. The partial unique index (one SCHEDULED attempt per post) backs
 * this at the database. A publish already started is never touched: PUBLISHING, PENDING_VERIFY (outcome unknown, a
 * person checks the account) and PARTIAL (story) all refuse Move until settled.
 */
export async function setPostDate(input: {
  workspaceId: string;
  brandId: string;
  userId: string;
  perms: ReadonlySet<string>;
  itemId: string;
  from: Date | null;
  to: Date | null;
  requestId: string;
  now?: Date;
  /** Never told what X posts cost. */
  clientReviewer?: boolean;
}): Promise<DateChange> {
  const now = input.now ?? new Date();
  return prisma.$transaction(async (tx) => {
    await lock(tx, input.itemId);
    const { item, latest } = await loadItem(input, input.itemId, tx);
    const replay = await tx.auditEvent.findFirst({
      where: { workspaceId: input.workspaceId, brandId: input.brandId, entityType: "ContentItem", entityId: item.id, action: { in: DATE_ACTIONS }, metadata: { path: ["requestId"], equals: input.requestId } },
    });
    if (replay) {
      const m = replay.metadata as { from: string | null; to: string | null; timeZone: string; warnings?: DateWarning[] };
      // The same request id with another date is a new choice, not a retry: say so instead of replaying the old one.
      if ((m.to ?? null) !== (input.to?.toISOString() ?? null)) throw new PublishingError("The date changed meanwhile. Reload the post and try again.", 409, "date.stale");
      return { from: m.from ? new Date(m.from) : null, to: m.to ? new Date(m.to) : null, timeZone: m.timeZone, warnings: m.warnings ?? [], replayed: true };
    }
    const mode = postDateMode(item.status);
    if (mode === "final") throw new PublishingError(POST_DATE_FINAL, 409, "date.final");
    if (!input.perms.has(POST_DATE_PERMISSION[mode])) throw new PublishingError(postDateRefusal(item.status, input.perms)!, 403, "date.forbidden");
    if (!same(item.scheduledFor, input.from)) throw new PublishingError("The date changed meanwhile. Reload the post and try again.", 409, "date.stale");
    // Shown and judged in the brand's zone, else UTC; the person's browser zone no longer decides it (2026-12-04).
    const { timeZone } = await brandZone(input, tx);
    if (same(item.scheduledFor, input.to)) return { from: item.scheduledFor, to: item.scheduledFor, timeZone, warnings: [], replayed: false };

    let booking: { id: string; connectionId: string } | undefined;
    if (mode === "move") {
      if (!input.to) throw new PublishingError("A scheduled post can't lose its date. Move it, or cancel the schedule.", 400, "date.moveOnly");
      if (input.to.getTime() < now.getTime()) throw new PublishingError("Pick a time from now on", 400, "date.past");
      booking = await moveBooking(tx, input, item, latest, input.to, now);
    }
    const to = input.to;
    await tx.contentItem.update({ where: { id: item.id }, data: { scheduledFor: to } });

    const warnings: DateWarning[] = [];
    if (to && mode === "free" && to.getTime() < now.getTime()) {
      warnings.push({ code: "pastDate", message: "This date has passed. The post won't go out by itself on a past date: schedule it, or pick a new date." });
    }
    if (to) {
      const [start, end] = dayBounds(to, timeZone);
      const others = await tx.contentItem.count({
        where: { workspaceId: input.workspaceId, brandId: input.brandId, channel: item.channel, id: { not: item.id }, scheduledFor: { gte: start, lt: end }, status: { notIn: ["CANCELLED", "REJECTED"] } },
      });
      if (others) warnings.push({ code: "sameDayChannel", message: `Another ${CHAT_CHANNELS[item.channel]} post is already planned for this day.` });
    }

    if (to && booking) warnings.push(...(await loginEndsWarning(tx, booking.connectionId, to, timeZone)));
    if (to && booking && !input.clientReviewer) warnings.push(...(await xSpendWarning(tx, { workspaceId: input.workspaceId, connectionId: booking.connectionId, runAt: to })));

    // The person who approved an approved or scheduled post hears about it (not when they made the change themselves).
    const approved = item.status === "APPROVED" || item.status === "SCHEDULED";
    const approval = approved ? await currentApproval(item.id, latest, item.channel, tx) : null;
    await recordDateChange(tx, {
      workspaceId: input.workspaceId, brandId: input.brandId, userId: input.userId, item, from: item.scheduledFor, to, op: mode === "move" ? "move" : to ? "set" : "clear",
      timeZone, requestId: input.requestId, warnings, attemptId: booking?.id, version: latest?.version ?? null, approverId: approval?.userId ?? null, notify: approved,
    });
    return { from: item.scheduledFor, to, timeZone, warnings, replayed: false };
  }, TX);
}

/**
 * The warning for a booking whose account's login ends before it goes out and can't renew itself (noRefresh: LinkedIn).
 * Booked anyway: a reconnect before then keeps the booking, and until then the bell and Connections say so as well.
 */
export async function loginEndsWarning(db: Prisma.TransactionClient, connectionId: string, at: Date, timeZone: string): Promise<DateWarning[]> {
  const c = await db.integrationConnection.findFirst({ where: { id: connectionId }, select: { provider: true, displayName: true, tokenExpiresAt: true } });
  if (!c?.tokenExpiresAt || c.tokenExpiresAt > at || !noRefreshProviders().includes(c.provider as OAuthProvider)) return [];
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", timeZone }).format(c.tokenExpiresAt);
  return [{ code: "loginEnds", message: `The login for ${c.displayName} ends on ${day}, before this post goes out. Reconnect it before then.` }];
}

type Loaded = Awaited<ReturnType<typeof loadItem>>;

/** Move's booking swap (see setPostDate). Returns the new attempt. Runs inside setPostDate's transaction. */
async function moveBooking(tx: Prisma.TransactionClient, input: { workspaceId: string; brandId: string; userId: string }, item: Loaded["item"], latest: Loaded["latest"], to: Date, now: Date) {
  const live = await tx.publicationAttempt.findMany({ where: { contentItemId: item.id, status: { in: ["SCHEDULED", "PUBLISHING", "PENDING_VERIFY", "PARTIAL"] } } });
  if (live.some((a) => a.status === "PUBLISHING")) throw new PublishingError("This post is being published right now. It can't be moved.", 409, "date.publishing");
  if (live.some((a) => a.status === "PENDING_VERIFY")) throw new PublishingError("We don't know yet whether this post went out. Check the account and settle it first.", 409, "date.unsettled");
  if (live.some((a) => a.status === "PARTIAL")) throw new PublishingError("Part of this story is already posted. Post the rest or mark it done.", 409, "date.partial");
  const old = live.filter((a) => a.status === "SCHEDULED");
  if (old.length !== 1) throw new PublishingError("This post isn't booked any more. Reload it.", 409, "date.notBooked");
  const a = old[0]!;
  if ((await channelsOff(input.workspaceId, tx))(a.provider, item.channel)) {
    const out = item.channel === "FACEBOOK_STORY" ? framesOut(a.target) : null;
    throw new PublishingError(out?.posted ? restSwitchedOff(out, true) : `Posting to ${ownSwitchName(item.channel) ?? "this channel"} is switched off ${offWhere(a.provider, item.channel)}. Cancel the schedule and post it by hand.`, 409, "date.notConnected");
  }
  // A booking on an account that was disconnected meanwhile isn't carried to a new time.
  if (!(await tx.integrationConnection.findFirst({ where: { id: a.connectionId, status: "ACTIVE" }, select: { id: true } }))) {
    throw new PublishingError("This post's account isn't connected any more. Reconnect it, then schedule the post again.", 409, "date.notConnected");
  }
  // The approval and the product checks hold at the new time, as scheduling checks them at its time.
  const approval = await currentApproval(item.id, latest, item.channel, tx);
  if (!approval || approval.packageHash !== a.packageHash) throw new PublishingError("The approved draft changed. Reload the post.", 409, "date.approvalChanged");
  // The booking is carried over as it is, so it must still be what scheduling books now: never a video link, and a
  // reel's the approved draft's own video (executePublication checks the same at posting, days later otherwise).
  const t = a.target as { videoUrl?: unknown; videoKey?: unknown; story?: unknown } | null;
  const approvedVideo = isReelChannel(item.channel) ? ((latest?.body as { videoKey?: unknown } | undefined)?.videoKey ?? null) : null;
  if (t?.videoUrl || (isReelChannel(item.channel) && (t?.videoKey ?? null) !== approvedVideo)) {
    throw new PublishingError("This booking's video isn't the approved draft's. Cancel it and schedule the post again.", 409, "date.targetStale");
  }
  // Its pictures too: exactly the approved draft's, in order, and no links (a story's target names none of these).
  const pics = a.target as { media?: string[]; links?: string[]; imageUrl?: string | null; story?: unknown } | null;
  if (!pics?.story && (pics?.links?.length || pics?.imageUrl || !sameList(pics?.media ?? [], approvedMedia(item.channel, latest?.body)))) {
    throw new PublishingError("This booking's pictures aren't the approved draft's. Cancel it and schedule the post again.", 409, "date.targetStale");
  }
  const refused = (await productGate(tx, input, { latest, approval, at: to })).find((i) => i.refuses);
  if (refused) throw new PublishingError(refused.message, 409, "date.productGate");
  // The fence: the worker's claim (executePublication) is the same compare-and-set on this row. One of them wins.
  const { count } = await tx.publicationAttempt.updateMany({ where: { id: a.id, status: "SCHEDULED" }, data: { status: "CANCELLED", error: null } });
  if (count !== 1) throw new PublishingError("This post is being published right now. It can't be moved.", 409, "date.publishing");
  // Its job, if not yet picked up, is retired; one already picked up finds the attempt CANCELLED and posts nothing.
  await tx.job.updateMany({ where: { idempotencyKey: `publish:${a.id}`, status: "PENDING" }, data: { status: "COMPLETED", lastError: "Moved to another time", updatedAt: now } });
  const next = await tx.publicationAttempt.create({
    data: {
      workspaceId: a.workspaceId, brandId: a.brandId, contentItemId: a.contentItemId, contentVersionId: a.contentVersionId, packageHash: a.packageHash,
      connectionId: a.connectionId, provider: a.provider, target: a.target as Prisma.InputJsonValue, runAt: to, createdByUserId: input.userId,
    },
  });
  await enqueueJob({ type: PUBLISH_JOB, workspaceId: a.workspaceId, brandId: a.brandId, payload: { attemptId: next.id }, runAt: to, maxAttempts: 1, idempotencyKey: `publish:${next.id}` }, tx);
  return next;
}
