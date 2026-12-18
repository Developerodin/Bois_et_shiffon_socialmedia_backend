import "server-only";
import type { AgentEventLevel, AgentRunStatus, ApprovalVerdict, ContentChannel, ContentStatus, PublicationStatus, QualityOverall } from "@prisma/client";
import { mainChoices } from "@/server/content/draft-author";
import { savedTypeChanges, typeChanges as changesOf } from "@/server/content/post-type";
import { personName } from "@/server/content/person-name";
import { prisma } from "@/server/db/prisma";
import { channelByHand, PublishingError } from "@/server/services/publishing";
import { CHANNEL_SPEC } from "@/shared";

/**
 * A post's timeline (plan Phase 7): where it is on its way from idea to published, each step dated from the rows that
 * record it, and, apart from that, what the agents did on it. Editorial, approval and publication state come from
 * durable rows (the idea, the post, its versions, checks, decisions and publication attempts); agent events date only
 * "Brief ready" (no row records it) and make the agents' list. Nothing is parsed from an event's message.
 */

export const TIMELINE_STAGES = ["idea", "planned", "brief", "draft", "checked", "awaiting", "approved", "scheduled", "manual", "published"] as const;
export type TimelineStageKey = (typeof TIMELINE_STAGES)[number];

export type TimelineStage = {
  key: TimelineStageKey;
  /** Reached: the post got this far. `at`: when, or null when no row dates it (a hand-written brief, the move to approval). */
  reached: boolean;
  at: string | null;
};

export type TimelineAgentRun = {
  runId: string;
  agentKey: string;
  status: AgentRunStatus;
  /** Its first and last event on this post, and the last event's level and words (as the agent log shows them). */
  firstAt: string;
  lastAt: string;
  level: AgentEventLevel;
  message: string;
};

export type PostTimeline = {
  itemId: string;
  status: ContentStatus;
  workflowId: string | null;
  stages: TimelineStage[];
  /** The older versions a person made the main one again, newest first (releaseState's list). */
  mainVersions: { by: string; version: number; from: number; replaced: number; at: string; approvalKept: boolean }[];
  /** The post's type changes (post, carousel, reel), newest first (releaseState's list). */
  typeChanges: { by: string; version: number; from: string; to: string; at: string }[];
  /** The agents' runs on this post, oldest first; null when the person can't read the agent log (agents.read). */
  agents: TimelineAgentRun[] | null;
};

/** How many of a post's agent events are read at most (a post gets tens: a brief, a few drafts, their checks). */
export const TIMELINE_EVENTS = 200;

const AFTER_APPROVAL: readonly ContentStatus[] = ["APPROVED", "SCHEDULED", "PUBLISHED", "REVIEWED"];
const AT_OR_AFTER_APPROVAL_ASK: readonly ContentStatus[] = ["AWAITING_APPROVAL", ...AFTER_APPROVAL];

export type TimelineRows = {
  item: { id: string; status: ContentStatus; channel: ContentChannel; workflowId: string | null; createdAt: Date };
  /** The brand posts this channel by hand now (channelByHand). */
  byHand: boolean;
  idea: { createdAt: Date } | null;
  versions: { createdAt: Date }[];
  checks: { createdAt: Date; overall: QualityOverall }[];
  decisions: { createdAt: Date; verdict: ApprovalVerdict }[];
  attempts: { createdAt: Date; status: PublicationStatus; publishedAt: Date | null }[];
  /**
   * The audit rows that say a post went out without a PUBLISHED attempt: "I posted it" (content.publish.manual, every
   * X post, and any post posted by hand) and a part-posted story left as it is (content.publish.partial-done).
   */
  postedRows?: { createdAt: Date; action: string }[];
  /** Agent events on the post, oldest first. */
  events: { createdAt: Date; agentKey: string; level: AgentEventLevel; message: string; runId: string }[];
  runs: { id: string; status: AgentRunStatus }[];
  mainVersions?: PostTimeline["mainVersions"];
  typeChanges?: PostTimeline["typeChanges"];
};

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const first = <T extends { createdAt: Date }>(rows: readonly T[]) => rows.reduce<T | null>((a, r) => (!a || r.createdAt < a.createdAt ? r : a), null);
const last = <T extends { createdAt: Date }>(rows: readonly T[]) => rows.reduce<T | null>((a, r) => (!a || r.createdAt > a.createdAt ? r : a), null);

/**
 * The timeline from its rows (pure). Up to Draft written, a step is reached when its row exists or the post's status
 * is past it; Quality checked only when a check exists (it is optional for what a person writes: draft-author.ts); from Awaiting approval on, by the post's status alone (rows of an earlier draft or a cancelled schedule
 * don't count). `at` is the first such row's time, except Approved (the latest approval: a newer draft is approved
 * again), Scheduled (the latest attempt not cancelled or failed) and Published (its attempt's publishedAt, else the
 * audit row that says it went out: "I posted it" or a part-posted story left as it is).
 * A by-hand channel (channelByHand) shows "manual" (ready to post by hand) instead of "scheduled"; the other shows none.
 * On a channel that is by hand only without an account (LinkedIn), a post that was booked or posted keeps the way it went,
 * whatever is connected or disconnected later.
 * A post posted by hand ("I posted it") was never booked: its Scheduled stays unreached.
 * Steps a post never takes stay unreached: an idea-less post's Idea, a cancelled post's later steps.
 */
export function buildTimeline(rows: TimelineRows, withAgents: boolean): PostTimeline {
  const { item } = rows;
  const after = (statuses: readonly ContentStatus[]) => statuses.includes(item.status);
  const briefEvent = first(rows.events.filter((e) => e.agentKey === "brief" && e.level === "SUCCESS"));
  const firstVersion = first(rows.versions);
  const firstCheck = first(rows.checks);
  const approval = last(rows.decisions.filter((d) => d.verdict === "APPROVED"));
  // A cancelled or failed attempt never scheduled the post as it stands (a Move cancels the old one: the new one dates it).
  const attempt = last(rows.attempts.filter((a) => a.status !== "CANCELLED" && a.status !== "FAILED"));
  const published = rows.attempts.filter((a) => a.status === "PUBLISHED" && a.publishedAt).sort((a, b) => a.publishedAt!.getTime() - b.publishedAt!.getTime())[0];
  const handPosted = last((rows.postedRows ?? []).filter((r) => r.action === "content.publish.manual"));
  const postedAt = published?.publishedAt ?? last(rows.postedRows ?? [])?.createdAt;
  // "I posted it" with no attempt that published: it went out by hand, so it was never scheduled to post by itself.
  const byHandPosted = !published && !!handPosted && after(["PUBLISHED", "REVIEWED"]);
  const byHand = CHANNEL_SPEC[item.channel].handWhenUnconnected && (attempt || byHandPosted) ? !attempt : rows.byHand;
  const drafted = !!firstVersion || after(["DRAFT_REVIEW", ...AT_OR_AFTER_APPROVAL_ASK]);
  // From the approval ask on, the post's status alone says how far it is: a post approved, then redrafted, is back
  // before approval, and one whose schedule was cancelled is back at Approved. Rows only date those steps.
  const approvedNow = after(AFTER_APPROVAL);

  const stage = (key: TimelineStageKey, reached: boolean, at: Date | null | undefined): TimelineStage => ({ key, reached, at: reached ? iso(at) : null });
  const all: TimelineStage[] = [
    stage("idea", !!rows.idea, rows.idea?.createdAt),
    stage("planned", true, item.createdAt),
    stage("brief", !!briefEvent || drafted || item.status === "BRIEF_READY", briefEvent?.createdAt),
    stage("draft", drafted, firstVersion?.createdAt),
    stage("checked", !!firstCheck, firstCheck?.createdAt),
    // No row records the move to approval: reached, undated (the check before it is dated just above).
    stage("awaiting", after(AT_OR_AFTER_APPROVAL_ASK), null),
    stage("approved", approvedNow, approval?.createdAt),
    ...(byHand
      ? [stage("manual", approvedNow, approval?.createdAt)]
      : [stage("scheduled", after(["SCHEDULED", "PUBLISHED", "REVIEWED"]) && !byHandPosted, attempt?.createdAt)]),
    stage("published", after(["PUBLISHED", "REVIEWED"]), postedAt),
  ];

  let agents: TimelineAgentRun[] | null = null;
  if (withAgents) {
    const statusOf = new Map(rows.runs.map((r) => [r.id, r.status]));
    const byRun = new Map<string, TimelineRows["events"]>();
    for (const e of rows.events) byRun.set(e.runId, [...(byRun.get(e.runId) ?? []), e]);
    agents = [...byRun.entries()]
      .map(([runId, evs]) => {
        const lastEv = evs[evs.length - 1]!;
        return { runId, agentKey: evs[0]!.agentKey, status: statusOf.get(runId) ?? "SUCCEEDED", firstAt: evs[0]!.createdAt.toISOString(), lastAt: lastEv.createdAt.toISOString(), level: lastEv.level, message: lastEv.message };
      })
      .sort((a, b) => a.firstAt.localeCompare(b.firstAt));
  }
  return { itemId: item.id, status: item.status, workflowId: item.workflowId, stages: all, mainVersions: rows.mainVersions ?? [], typeChanges: rows.typeChanges ?? [], agents };
}

/**
 * A post's timeline, read within the brand (another brand's post is "not found"). Agent events only for a person who
 * can read the agent log (`withAgents`: agents.read), and at most TIMELINE_EVENTS of them, oldest first
 * (AgentEvent_entityType_entityId_idx). A fixed number of queries (one more for a published post: how it went out).
 * ponytail: a post with more than TIMELINE_EVENTS agent events loses its newest ones here (and Brief ready keeps its
 * date only if within them); page by id when posts get that many rewrites.
 * `reveal`: a nameless person shows their email (project.members.manage, as in the post view).
 */
export async function postTimeline(scope: { workspaceId: string; brandId: string }, itemId: string, withAgents: boolean, reveal = false): Promise<PostTimeline> {
  const item = await prisma.contentItem.findFirst({
    where: { id: itemId, workspaceId: scope.workspaceId, brandId: scope.brandId },
    select: { id: true, status: true, channel: true, workflowId: true, createdAt: true, opportunityId: true },
  });
  if (!item) throw new PublishingError("Post not found", 404);
  const [idea, versions, decisions, attempts, events, postedRows, mains, types, byHand] = await Promise.all([
    item.opportunityId ? prisma.opportunity.findFirst({ where: { id: item.opportunityId, brandId: scope.brandId }, select: { createdAt: true } }) : null,
    prisma.contentVersion.findMany({ where: { contentItemId: item.id }, select: { createdAt: true, checks: { select: { createdAt: true, overall: true } } } }),
    prisma.approvalDecision.findMany({ where: { contentItemId: item.id, brandId: scope.brandId }, select: { createdAt: true, verdict: true } }),
    prisma.publicationAttempt.findMany({ where: { contentItemId: item.id, brandId: scope.brandId }, select: { createdAt: true, status: true, publishedAt: true } }),
    prisma.agentEvent.findMany({
      where: { entityType: "ContentItem", entityId: item.id, brandId: scope.brandId, workspaceId: scope.workspaceId },
      orderBy: { id: "asc" },
      take: TIMELINE_EVENTS,
      select: { createdAt: true, agentKey: true, level: true, message: true, runId: true },
    }),
    // Only a published post can have been posted without an attempt that published.
    item.status === "PUBLISHED" || item.status === "REVIEWED"
      ? prisma.auditEvent.findMany({
          where: { workspaceId: scope.workspaceId, brandId: scope.brandId, entityType: "ContentItem", entityId: item.id, action: { in: ["content.publish.manual", "content.publish.partial-done"] } },
          orderBy: { createdAt: "desc" },
          take: 5,
          select: { createdAt: true, action: true },
        })
      : [],
    mainChoices(prisma, scope, [item.id]),
    changesOf(prisma, item.id).then(savedTypeChanges),
    channelByHand(scope, item.channel),
  ]);
  const by = [...mains, ...types].flatMap((m) => (m.by ? [m.by] : []));
  const people = by.length ? await prisma.user.findMany({ where: { id: { in: by } }, select: { id: true, name: true, email: true } }) : [];
  const nameOf = (id: string | null) => {
    const u = people.find((p) => p.id === id);
    return u ? personName(u, { reveal }) : "Someone";
  };
  const mainVersions = mains.map(({ itemId: _i, type: _t, by, at, ...m }) => ({ ...m, by: nameOf(by), at: at.toISOString() }));
  const typeChanges = types.map((t) => ({ ...t, by: nameOf(t.by) }));
  const runIds = withAgents ? [...new Set(events.map((e) => e.runId))] : [];
  const runs = runIds.length ? await prisma.agentRun.findMany({ where: { id: { in: runIds }, brandId: scope.brandId }, select: { id: true, status: true } }) : [];
  return buildTimeline(
    { item, byHand, idea, versions, checks: versions.flatMap((v) => v.checks), decisions, attempts, events, runs, postedRows, mainVersions, typeChanges },
    withAgents,
  );
}
