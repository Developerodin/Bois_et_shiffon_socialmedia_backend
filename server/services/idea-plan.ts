import type { OpportunityStatus, Prisma } from "@prisma/client";
import { z } from "zod";
import { HAND_REEL } from "@/server/agents/chain";
import { brandZone } from "@/server/brand-zone";
import { linkedProducts } from "@/server/catalog/linked";
import { nextSlot, takenKey } from "@/server/content/calendar";
import { heldWorkflowIds, plannerLockKey } from "@/server/content/workflow-ideas";
import { prisma } from "@/server/db/prisma";
import { namedApart } from "@/server/integrations/linkedin-api";
import { channelsOff, offByItself } from "@/server/services/x-allowed";
import { recordDateChange } from "@/server/services/date-history";
import { byHandNow, CHANNEL_PROVIDER, lock, postedCount, PublishingError, storyTargetOf, TX } from "@/server/services/publishing";
import {
  IDEA_PLAN_CHANNELS, IDEA_PLAN_MAX, IDEA_PLANNABLE, ideaPlannable, isReelChannel, MAX_IDEA_PRODUCTS, parsePostingSlots,
  type IdeaPlanned, type IdeaPlanRefusal, type IdeaPlanStart, type IdeaPost,
} from "@/shared";

/**
 * "Plan post" (contract: shared/idea-plan.ts): a person puts one idea on the calendar, with no AI. The posts are as the
 * Planner's (PLANNED, the angle as their brief, tied to the idea), so the Brief writer, Creator and Quality take them. A Reel is the person's to write and film (HAND_REEL).
 *
 * Failure modes: everything happens in one transaction holding the idea's row, so a double click, a second person, a
 * dismissal or the sweep waits and then reads what the first one did. A repeated requestId is found on the idea's
 * opportunity.planned audit row, not in the posts' briefs: a story whose brief has a requestId reads as a paid one the
 * Creator must leave alone (paidStoryUnwritten). A Planner run and this keep out of each other's way on the brand's
 * planning lock: this shares it (people don't block each other) and never waits for a run that has it; a run starting
 * meanwhile waits for this, then finds the idea PLANNED.
 * ponytail: a Planner run stuck QUEUED blocks this for PLANNER_STUCK_MS, as it does a second Run of the Planner.
 */
type Scope = { workspaceId: string; brandId: string };

/** As startAgentRun: a run older than this no longer counts as going. One really still planning holds the lock. */
const PLANNER_STUCK_MS = 30 * 60_000;
const DAY = 86_400_000;

export class IdeaPlanError extends Error {
  constructor(message: string, readonly status: 404 | 409 | 422, readonly code?: IdeaPlanRefusal, readonly posts?: IdeaPost[]) {
    super(message);
  }
}

/** Postgres stores no NUL in text, and no date past its own range: both are refused here, not left to fail there. */
const id = (min: number) => z.string().trim().min(min).max(100).refine((s) => !s.includes("\0"));
const LAST_DAY = Date.parse("2100-01-01T00:00:00Z");

const Body = z.object({
  requestId: id(8),
  posts: z.array(z.object({ channel: z.string().max(40), connectionId: id(1).nullable(), scheduledFor: z.string().datetime({ offset: true }).refine((s) => Date.parse(s) < LAST_DAY) })).min(1).max(IDEA_PLAN_MAX),
});
type Channel = (typeof IDEA_PLAN_CHANNELS)[number];
/** The channels an idea can be planned on here: without the ones switched off by themselves (Facebook Reels). */
const channelsIn = (workspaceId: string) => IDEA_PLAN_CHANNELS.filter((c) => !offByItself(workspaceId, c));

const POST_SELECT = { id: true, title: true, channel: true, status: true, scheduledFor: true } as const satisfies Prisma.ContentItemSelect;
const view = (p: Prisma.ContentItemGetPayload<{ select: typeof POST_SELECT }>): IdeaPost => ({ ...p, channel: p.channel as Channel, scheduledFor: p.scheduledFor?.toISOString() ?? null });
/** The idea's posts that still count: the Planner and reopenIdeas leave out the cancelled ones too. */
const livePosts = async (db: Prisma.TransactionClient, scope: Scope, opportunityId: string) =>
  (await db.contentItem.findMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, opportunityId, status: { not: "CANCELLED" } }, select: POST_SELECT, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })).map(view);

const notFound = () => new IdeaPlanError("Idea not found", 404);

/** What the window starts with; `next` as the Planner dates posts: from tomorrow, on the brand's posting days and time. */
export async function ideaPlanStart(input: Scope, ideaId: string, now = new Date()): Promise<IdeaPlanStart> {
  const scope = { workspaceId: input.workspaceId, brandId: input.brandId };
  const idea = await prisma.opportunity.findFirst({ where: { id: ideaId, ...scope }, select: { id: true, title: true, angle: true, channels: true } });
  if (!idea) throw notFound();
  const [{ timeZone }, profile, connections, dated, posts, off] = await Promise.all([
    brandZone(scope),
    prisma.brandProfile.findFirst({ where: scope, select: { postingSlots: true } }),
    prisma.integrationConnection.findMany({ where: { ...scope, status: { not: "REVOKED" } }, select: { id: true, provider: true, displayName: true, externalAccountId: true, status: true }, orderBy: { createdAt: "asc" } }),
    prisma.contentItem.findMany({ where: { ...scope, scheduledFor: { gte: now }, status: { notIn: ["CANCELLED", "REJECTED"] } }, select: { channel: true, scheduledFor: true } }),
    livePosts(prisma, scope, idea.id),
    channelsOff(scope.workspaceId),
  ]);
  const prefs = parsePostingSlots(profile?.postingSlots);
  const taken = new Set(dated.map((d) => takenKey(d.channel, d.scheduledFor!, timeZone)));
  const { channels, ...shown } = idea;
  return {
    idea: shown,
    timeZone,
    channels: channelsIn(scope.workspaceId).map((channel) => ({
      channel,
      suggested: channels.includes(channel),
      byHand: byHandNow(channel, connections, off),
      accounts: namedApart(connections).filter((c) => c.provider === CHANNEL_PROVIDER[channel] && c.status === "ACTIVE" && !off(c.provider, channel)).map((c) => ({ connectionId: c.id, name: c.displayName })),
      next: nextSlot(channel, new Date(now.getTime() + DAY), taken, 30, undefined, timeZone, prefs)?.toISOString() ?? null,
    })),
    posts,
  };
}

/** Plans the idea, or throws IdeaPlanError. `repeated`: this requestId was answered before, with these posts. */
export async function planIdea(input: Scope & { userId: string }, ideaId: string, raw: unknown, now = new Date()): Promise<IdeaPlanned & { repeated: boolean }> {
  const scope = { workspaceId: input.workspaceId, brandId: input.brandId };
  const parsed = Body.safeParse(raw);
  const channels = channelsIn(scope.workspaceId);
  // One post per channel on offer at most, so where one is off the most is one less, as before it.
  const most = IDEA_PLAN_MAX - (IDEA_PLAN_CHANNELS.length - channels.length);
  if (!parsed.success || parsed.data.posts.length > most) throw new IdeaPlanError(`Choose 1 to ${most} posts, each with a channel, an account or none, and a date and time`, 422);
  const { requestId } = parsed.data;
  const asked = parsed.data.posts.map((p) => {
    const channel = channels.find((c) => c === p.channel);
    if (!channel) throw new IdeaPlanError("An idea can't be planned on that channel", 422, "bad_channel");
    return { channel, connectionId: p.connectionId, scheduledFor: new Date(p.scheduledFor) };
  });
  if (new Set(asked.map((p) => `${p.channel}|${p.connectionId ?? ""}`)).size !== asked.length) throw new IdeaPlanError("The same channel and account is there twice", 422, "same_twice");

  // No account goes out on the channel's first one when auto-publish is on: beside a named account, perhaps the same one.
  if (asked.some((p) => !p.connectionId && asked.some((q) => q.channel === p.channel && q.connectionId))) throw new IdeaPlanError("Choose an account for every post on the same channel", 422, "same_twice");
  if (ideaId.includes("\0")) throw notFound();

  return prisma.$transaction(async (tx) => {
    const [idea] = await tx.$queryRaw<{ id: string; title: string; angle: string; status: OpportunityStatus; validUntil: Date | null; workflowId: string | null; productIds: string[] }[]>`
      SELECT id, title, angle, status, "validUntil", "workflowId", "productIds" FROM "Opportunity"
      WHERE id = ${ideaId} AND "workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId}
      FOR UPDATE`;
    if (!idea) throw notFound();
    const before = await tx.auditEvent.findFirst({
      where: { ...scope, entityType: "Opportunity", entityId: idea.id, action: "opportunity.planned", metadata: { path: ["requestId"], equals: requestId } },
      select: { metadata: true },
    });
    if (before) {
      const ids = (before.metadata as { postIds: string[] }).postIds;
      const rows = await tx.contentItem.findMany({ where: { ...scope, id: { in: ids } }, select: POST_SELECT });
      return { posts: ids.flatMap((id) => rows.filter((r) => r.id === id).map(view)), repeated: true };
    }

    // The lock before the idea's posts are read: once it is ours, no Planner run is writing any.
    const [{ free }] = await tx.$queryRaw<[{ free: boolean }]>`SELECT pg_try_advisory_xact_lock_shared(hashtext(${plannerLockKey(scope.brandId)})) AS free`;
    const posts = await livePosts(tx, scope, idea.id);
    if (posts.length) throw new IdeaPlanError("This idea is already planned", 409, "already_planned", posts);
    const pending = (IDEA_PLANNABLE as readonly OpportunityStatus[]).includes(idea.status);
    if (pending && idea.workflowId && (await heldWorkflowIds(scope, tx)).includes(idea.workflowId)) throw new IdeaPlanError("This idea is waiting in a workflow", 409, "in_workflow");
    // PLANNED with no post left (they were removed) can be planned again.
    if (!ideaPlannable({ status: idea.status === "PLANNED" ? "SHORTLISTED" : idea.status, validUntil: idea.validUntil }, now)) throw new IdeaPlanError("This idea can't be planned: it was put aside, or its time has passed", 409, "not_plannable");
    const going = free && (await tx.agentRun.count({ where: { ...scope, agentKey: "planner", status: { in: ["QUEUED", "RUNNING"] }, createdAt: { gte: new Date(now.getTime() - PLANNER_STUCK_MS) } } }));
    if (!free || going) throw new IdeaPlanError("The Planner is working. Try again in a minute.", 409, "planner_running");

    if (asked.some((p) => p.scheduledFor.getTime() < now.getTime() - 60_000)) throw new IdeaPlanError("Pick a time in the future", 422, "past_date");
    const accountIds = asked.flatMap((p) => p.connectionId ?? []);
    const accounts = accountIds.length ? await tx.integrationConnection.findMany({ where: { ...scope, id: { in: accountIds }, status: "ACTIVE" }, select: { id: true, provider: true } }) : [];
    if (asked.some((p) => p.connectionId && !accounts.some((a) => a.id === p.connectionId && a.provider === CHANNEL_PROVIDER[p.channel]))) throw new IdeaPlanError("Choose a connected account for each channel", 422, "bad_account");

    const { timeZone } = await brandZone(scope, tx);
    const productIds = (await linkedProducts(tx, scope, idea.productIds)).flatMap((l) => l.row?.id ?? []);
    const made: IdeaPost[] = [];
    for (const p of asked) {
      const item = await tx.contentItem.create({
        data: { ...scope, ...p, opportunityId: idea.id, title: idea.title, brief: { angle: idea.angle, ...(isReelChannel(p.channel) ? HAND_REEL : {}) }, productIds: [...new Set(productIds)].slice(0, MAX_IDEA_PRODUCTS), ownerId: input.userId },
        select: POST_SELECT,
      });
      await tx.auditEvent.create({
        data: { ...scope, actorUserId: input.userId, action: "content.create", entityType: "ContentItem", entityId: item.id, metadata: { channel: p.channel, opportunityId: idea.id } },
      });
      await recordDateChange(tx, { ...scope, userId: input.userId, item, from: null, to: p.scheduledFor, source: "create", timeZone });
      made.push(view(item));
    }
    await tx.opportunity.update({ where: { id: idea.id }, data: { status: "PLANNED", statusAt: now, statusByUserId: input.userId } });
    await tx.auditEvent.create({
      data: {
        ...scope, actorUserId: input.userId, action: "opportunity.planned", entityType: "Opportunity", entityId: idea.id,
        metadata: { from: idea.status, to: "PLANNED", requestId, postIds: made.map((p) => p.id) },
      },
    });
    return { posts: made, repeated: false };
  }, TX);
}

/** Nothing of it has gone out, or may have: no attempt is going, done, partly done or unconfirmed. */
const OUT = ["PUBLISHING", "PUBLISHED", "PENDING_VERIFY", "PARTIAL"] as const;

/**
 * "Delete post": a post that hasn't gone out, whatever its step, is deleted for good with its drafts, checks, approvals
 * and bookings, its lines in the agents' runs and its notices; only the audit log keeps that it was there and who deleted
 * it. Its idea goes back to the shortlist, ready to plan again, once no other live post is left (the person's own move,
 * recorded as theirs). Its task stays, without the post. Files in storage stay too, as the library may use them;
 * but a story that took its photo or video from this post can no longer be edited (sources.ts looks it up through the post).
 *
 * Failure modes: the worker's claim takes no lock, so a booking is cancelled by compare-and-set first; one the worker
 * already has refuses the delete and everything rolls back. The idea's row, then the post's lock: planIdea's order, so the
 * two can't deadlock. An agent writing the post reads it again before saving (brief.ts, creator.ts, quality.ts) and drops
 * its work. A second delete is a 404, which the web takes as done.
 */
export async function deletePost(input: Scope & { userId: string; perms: ReadonlySet<string> }, itemId: string, now = new Date()): Promise<void> {
  const scope = { workspaceId: input.workspaceId, brandId: input.brandId };
  await prisma.$transaction(async (tx) => {
    const found = await tx.contentItem.findFirst({ where: { id: itemId, ...scope }, select: { opportunityId: true } });
    if (!found) throw new PublishingError("Post not found", 404);
    const [idea] = found.opportunityId
      ? await tx.$queryRaw<{ id: string; status: OpportunityStatus }[]>`
          SELECT id, status FROM "Opportunity" WHERE id = ${found.opportunityId} AND "workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId} FOR UPDATE`
      : [];
    await lock(tx, itemId);
    const post = await tx.contentItem.findFirst({
      where: { id: itemId, ...scope },
      select: { status: true, byHand: true, channel: true, title: true, scheduledFor: true, publications: { select: { id: true, status: true, target: true } }, renders: { where: { step: { notIn: ["DONE", "FAILED"] } }, select: { id: true } } },
    });
    if (!post) throw new PublishingError("Post not found", 404);
    const out = post.publications.some((a) => (OUT as readonly string[]).includes(a.status) || postedCount(storyTargetOf(a.target)?.progress ?? []) > 0);
    if (out || post.status === "PUBLISHED" || post.status === "REVIEWED") throw new PublishingError("This post is published or going out, so it can't be deleted.", 409, "post.published");
    if (post.renders.length) throw new PublishingError("Its video is being made. Delete it when that is done.", 409, "post.rendering");
    const booked = post.publications.filter((a) => a.status === "SCHEDULED").map((a) => a.id);
    if ((booked.length || post.byHand) && !input.perms.has("publish.execute")) throw new PublishingError("This post is scheduled. Ask someone who can publish to delete it.", 403, "post.scheduled");
    if (booked.length) {
      const { count } = await tx.publicationAttempt.updateMany({ where: { id: { in: booked }, status: "SCHEDULED" }, data: { status: "CANCELLED" } });
      if (count !== booked.length) throw new PublishingError("This post is published or going out, so it can't be deleted.", 409, "post.published");
      await tx.job.updateMany({ where: { idempotencyKey: { in: booked.map((id) => `publish:${id}`) }, status: "PENDING" }, data: { status: "COMPLETED", lastError: "The post was deleted", updatedAt: now } });
    }
    await tx.contentItem.delete({ where: { id: itemId } });
    await tx.agentEvent.deleteMany({ where: { ...scope, entityType: "ContentItem", entityId: itemId } });
    await tx.notification.deleteMany({ where: { ...scope, data: { path: ["itemId"], equals: itemId } } });
    const audit = { ...scope, actorUserId: input.userId };
    await tx.auditEvent.create({ data: { ...audit, action: "content.delete", entityType: "ContentItem", entityId: itemId, metadata: { title: post.title, channel: post.channel, status: post.status, scheduledFor: post.scheduledFor?.toISOString() ?? null } } });
    if (idea?.status !== "PLANNED" || (await livePosts(tx, scope, idea.id)).length) return;
    await tx.opportunity.update({ where: { id: idea.id }, data: { status: "SHORTLISTED", statusAt: now, statusByUserId: input.userId, workflowId: null } });
    await tx.auditEvent.create({ data: { ...audit, action: "opportunity.shortlisted", entityType: "Opportunity", entityId: idea.id, metadata: { from: "PLANNED", to: "SHORTLISTED", deletedPostId: itemId } } });
  }, TX);
}
