import { z } from "zod";
import type { ContentChannel, ContentStatus, PublicationStatus, QualityOverall } from "@prisma/client";
import { brandZone } from "@/server/brand-zone";
import { dayStart } from "@/server/content/offer-checks";
import { heldWorkflowIds } from "@/server/content/workflow-ideas";
import { draftStandings } from "@/server/content/draft-author";
import { prisma } from "@/server/db/prisma";
import { brandConnections, CHANNEL_PROVIDER, framesOut, handChannels, LIVE_STATUSES, postByHand } from "@/server/services/publishing";
import { wontGoOut } from "@/server/services/x-allowed";
import { IDEA_EXPIRABLE, POST_STEPS, postStep, publishIssueOf, STAGE_WAITING_STATUSES, STATUS_GROUPS, TRACK_PAGE_SIZE, TRACK_REST, TRACK_REST_MAX, type PostStep, type TrackGroup, type TrackIdea, type TrackPage, type TrackPost } from "@/shared";

type Scope = { workspaceId: string; brandId: string };

// The years the web's filter takes: a day at the far ends has no instant in some zones.
const day = z.string().date().regex(/^20/);
const Query = z.object({
  q: z.string().trim().max(200).default(""),
  step: z.enum(POST_STEPS).optional(),
  from: day.optional(),
  to: day.optional(),
  idea: z.string().min(1).max(64).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  rest: z.coerce.number().int().min(1).max(TRACK_REST_MAX).default(TRACK_REST),
});
const HELP: Record<keyof z.infer<typeof Query>, string> = {
  q: "at most 200 characters", step: POST_STEPS.join(", "), from: "a day, 20YY-MM-DD", to: "a day, 20YY-MM-DD", idea: "an idea id", page: "1 or more", rest: `1 to ${TRACK_REST_MAX}`,
};
export type TrackQuery = z.infer<typeof Query>;

/** The query from a URL's parameters, or the reason it is refused (a 400). */
export function parseTrackQuery(params: URLSearchParams): TrackQuery | string {
  const read = Query.safeParse(Object.fromEntries((Object.keys(HELP) as (keyof typeof HELP)[]).flatMap((k) => (params.has(k) ? [[k, params.get(k)]] : []))));
  if (!read.success) {
    const key = read.error.issues[0]!.path[0] as keyof typeof HELP;
    return `${key}: ${HELP[key]}`;
  }
  if (read.data.from && read.data.to && read.data.from > read.data.to) return "from must not be after to";
  return read.data;
}

type Row = {
  id: string; ideaId: string | null; title: string; channel: ContentChannel; status: ContentStatus; scheduledFor: Date | null; createdAt: Date;
  studio: boolean; byHand: boolean; workflowId: string | null; connectionId: string | null; handReel: boolean | null;
  written: boolean; byPerson: boolean | null; checkOptional?: boolean; overall: QualityOverall | null; attempt: PublicationStatus | null; attemptConnectionId: string | null;
  /** Read only for a booked Facebook story: which frames are out (wontGoOut). */ attemptTarget: unknown;
};
type Post = Row & { step: PostStep; publishIssue: "FAILED" | "CHECK" | null };

/** A run still RUNNING this long after it started has lost its worker (the same half hour as the web's agentsAtWork). */
const RUN_MAX_MS = 30 * 60_000;

/**
 * The posts a Creator run has right now: the one its last event says it is writing, or the one it was started for and
 * hasn't saved. A run that only waits in the queue, or has posts still to come, has none.
 */
export async function writingNow(s: Scope, now: Date): Promise<Set<string>> {
  const runs = await prisma.agentRun.findMany({
    where: { workspaceId: s.workspaceId, brandId: s.brandId, agentKey: "creator", status: "RUNNING", startedAt: { gte: new Date(now.getTime() - RUN_MAX_MS) } },
    select: { input: true, events: { orderBy: { id: "desc" }, take: 1, select: { data: true, entityId: true } } },
  });
  return new Set(runs.flatMap(({ input, events: [last] }) => {
    const id = (last?.data as { writing?: unknown } | null | undefined)?.writing ?? (input as { itemId?: unknown } | null)?.itemId;
    return typeof id === "string" && last?.entityId !== id ? [id] : [];
  }));
}

/** The statuses the Creator writes at: a run on any other post has moved it on already. */
const WRITABLE: readonly string[] = STAGE_WAITING_STATUSES.creator;
export const canBeWriting = (status: string): boolean => WRITABLE.includes(status);

/** The brand's posts but the cancelled ones, each with its step. `writing`: also read the Creator's runs. */
async function readPosts(s: Scope, now: Date, writing: boolean): Promise<Post[]> {
  const [rows, busy] = await Promise.all([
    // A published post's stage needs neither its check nor its version, so the history isn't probed for them.
    prisma.$queryRaw<Row[]>`
      SELECT i.id, i."opportunityId" AS "ideaId", i.title, i.channel::text AS channel, i.status::text AS status, i."scheduledFor", i."createdAt", i.studio, i."byHand",
        i."workflowId", i."connectionId", CASE WHEN i.status IN ('PLANNED', 'BRIEF_READY') THEN i.brief->'handReel' = 'true'::jsonb END AS "handReel",
        v.id IS NOT NULL AS written, v."createdBy" <> 'agent' AS "byPerson", c.overall::text AS overall, p.status::text AS attempt, p."connectionId" AS "attemptConnectionId",
        CASE WHEN i.channel = 'FACEBOOK_STORY' AND p.status = 'SCHEDULED' THEN p.target END AS "attemptTarget"
      FROM "ContentItem" i
      LEFT JOIN LATERAL (SELECT id, "createdBy" FROM "ContentVersion" WHERE "contentItemId" = i.id AND i.status NOT IN ('PUBLISHED', 'REVIEWED') ORDER BY version DESC LIMIT 1) v ON true
      LEFT JOIN LATERAL (SELECT overall FROM "QualityCheck" WHERE "contentVersionId" = v.id ORDER BY "createdAt" DESC LIMIT 1) c ON true
      LEFT JOIN LATERAL (SELECT status, "connectionId", target FROM "PublicationAttempt" WHERE "contentItemId" = i.id ORDER BY "createdAt" DESC LIMIT 1) p ON true
      WHERE i."workspaceId" = ${s.workspaceId} AND i."brandId" = ${s.brandId} AND i.status <> 'CANCELLED'`,
    writing ? writingNow(s, now) : new Set<string>(),
  ]);
  // A person's draft at review waits for approval, as the posts list reads it (draft-author.ts).
  const standings = await draftStandings(prisma, rows.filter((r) => r.status === "DRAFT_REVIEW" && r.byPerson).map((r) => r.id));
  for (const r of rows) Object.assign(r, standings.get(r.id));
  return rows.map((r) => {
    const publishIssue = publishIssueOf(r.attempt, r.status);
    return { ...r, publishIssue, step: postStep({ ...stageFields(r), publishIssue }, busy.has(r.id) && canBeWriting(r.status)) };
  });
}

const stageFields = (r: Row) => ({
  status: r.status, studio: r.studio, workflowId: r.workflowId,
  brief: r.handReel ? { handReel: true as const } : null,
  latest: r.written ? { check: r.overall ? { overall: r.overall } : null, ...(r.checkOptional ? { checkOptional: true } : {}) } : null,
});

const LIVE: readonly string[] = LIVE_STATUSES;
const isLive = (p: Row) => !!p.attempt && LIVE.includes(p.attempt);
const DONE: readonly string[] = [...STATUS_GROUPS.published, "REJECTED"];
const at = (p: Row) => p.scheduledFor?.getTime() ?? Infinity;
const byDate = (a: Row, b: Row) => (at(a) === at(b) ? 0 : at(a) - at(b)) || a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1);

const group = (posts: readonly Post[], now: number): Omit<TrackGroup, "posts"> => {
  const steps: TrackGroup["steps"] = {};
  let next = Infinity;
  for (const p of posts) {
    steps[p.step] = (steps[p.step] ?? 0) + 1;
    if (!DONE.includes(p.status) && at(p) >= now) next = Math.min(next, at(p));
  }
  return { postCount: posts.length, steps, nextAt: next === Infinity ? null : new Date(next).toISOString() };
};

/**
 * Ideas with their posts. `can.decide` (content.create): only they are told an idea was dismissed; for anyone else one that
 * still has a post (a reel made before it was dismissed) reads as planned, as leaving it out would say it too. `can.accounts`, `can.runs`: may see account names, and what a run is doing.
 *
 * Order: ideas with a post still to go out, the soonest first; those whose dates are all past, the latest first; then
 * ideas without posts: shortlisted, to decide, snoozed, each by Scout's score. Every filter and the order run over all of
 * the brand's ideas and posts, so a match on any page is found; a change between two reads can move an idea to another
 * page, never drop it (each page is read whole again on every poll).
 *
 * ponytail: each call reads every post of the brand (its step, not its text) and every idea that can show. Measured
 * 2026-12-15 on Docker Postgres: 10,000 posts and 5,000 ideas, about 150 ms whatever the filter, the existing indexes
 * serving it ([workspaceId, brandId, status] for both). Past about 30,000 posts, keep each post's step in a column of its
 * own and page in SQL.
 */
export async function trackIdeas(s: Scope, q: TrackQuery, can: { decide: boolean; accounts: boolean; runs: boolean }, now = new Date()): Promise<TrackPage> {
  const connections = brandConnections(s);
  const [posts, holding, zone, channelByHand, { off }] = await Promise.all([readPosts(s, now, can.runs), heldWorkflowIds(s), q.from || q.to ? brandZone(s) : null, handChannels(s, undefined, connections), connections]);
  const withPosts = [...new Set(posts.flatMap((p) => p.ideaId ?? []))];
  const ideas = await prisma.opportunity.findMany({
    where: {
      workspaceId: s.workspaceId,
      brandId: s.brandId,
      // Without a post: what is still to decide or plan, a workflow's own ideas also past their window (the daily sweep
      // leaves them alone). With one: whatever became of the idea.
      OR: [{ status: "PLANNED" }, { status: { in: [...IDEA_EXPIRABLE] }, OR: [{ validUntil: null }, { validUntil: { gt: now } }] }, { status: { in: ["NEW", "SHORTLISTED"] }, workflowId: { in: holding } }, { id: { in: withPosts } }],
    },
    select: { id: true, title: true, status: true, score: true, workflowId: true, snoozedUntil: true, validUntil: true, createdAt: true },
  });

  const known = new Set(ideas.map((o) => o.id));
  const byIdea = new Map<string, Post[]>();
  const others: Post[] = [];
  for (const p of posts.sort(byDate)) {
    if (!p.ideaId || !known.has(p.ideaId)) others.push(p);
    else if (byIdea.has(p.ideaId)) byIdea.get(p.ideaId)!.push(p);
    else byIdea.set(p.ideaId, [p]);
  }

  const start = q.from && zone ? dayStart(q.from, zone.timeZone).getTime() : -Infinity;
  const end = q.to && zone ? dayStart(new Date(Date.parse(`${q.to}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10), zone.timeZone).getTime() : Infinity;
  const narrowed = !!(q.step || q.from || q.to);
  const fits = (p: Post) => (!q.step || p.step === q.step) && (!(q.from || q.to) || (p.scheduledFor !== null && at(p) >= start && at(p) < end));
  const words = q.q.toLowerCase();
  const named = (title: string) => title.toLowerCase().includes(words);

  const RANK: Partial<Record<string, number>> = { PLANNED: 2, SHORTLISTED: 2, SNOOZED: 4 };
  const rows = ideas
    .filter((o) => (!q.idea || o.id === q.idea) && named(o.title))
    .map((o) => {
      const all = byIdea.get(o.id) ?? [];
      const sum = group(all, now.getTime());
      const last = Math.max(...all.map((p) => p.scheduledFor?.getTime() ?? 0));
      const snoozeOver = o.status === "SNOOZED" && !!o.snoozedUntil && o.snoozedUntil <= now;
      // Smaller first in both.
      const rank = all.length ? (sum.nextAt ? 0 : 1) : snoozeOver ? 3 : (RANK[o.status] ?? 3);
      const key = !all.length ? -o.score : sum.nextAt ? Date.parse(sum.nextAt) : -last;
      return { o, sum, rank, key, posts: all.filter(fits) };
    })
    .filter((r) => !narrowed || r.posts.length)
    .sort((a, b) => a.rank - b.rank || a.key - b.key || b.o.createdAt.getTime() - a.o.createdAt.getTime() || (a.o.id < b.o.id ? -1 : 1));
  const page = Math.min(q.page, Math.max(1, Math.ceil(rows.length / TRACK_PAGE_SIZE)));
  const shown = rows.slice((page - 1) * TRACK_PAGE_SIZE, page * TRACK_PAGE_SIZE);

  // A post without an idea has no idea's name to search: its own title is what a search can find it by. The coming ones
  // first, then those without a date, then the past, the latest first, so a long history never hides what is next.
  const past = (p: Post) => (p.scheduledFor === null ? 1 : at(p) >= now.getTime() ? 0 : 2);
  const loose = q.idea ? [] : others.filter((p) => fits(p) && named(p.title)).sort((a, b) => past(a) - past(b) || (past(a) === 2 ? byDate(b, a) : byDate(a, b)));
  const looseShown = loose.slice(0, q.rest);

  const accountOf = (p: Post) => (isLive(p) ? p.attemptConnectionId : null) ?? p.connectionId;
  const accountIds = can.accounts ? [...new Set([...shown.flatMap((r) => r.posts), ...looseShown].flatMap((p) => accountOf(p) ?? []))] : [];
  const names = new Map(accountIds.length ? (await prisma.integrationConnection.findMany({ where: { ...s, id: { in: accountIds } }, select: { id: true, displayName: true } })).map((c) => [c.id, c.displayName]) : []);
  const whyNot = (p: Post) => {
    const provider = CHANNEL_PROVIDER[p.channel];
    return p.status === "SCHEDULED" && p.attempt === "SCHEDULED" && provider && off(provider, p.channel) ? wontGoOut(provider, p.channel, framesOut(p.attemptTarget)) : null;
  };
  const view = (p: Post): TrackPost => ({
    id: p.id, title: p.title, channel: p.channel, step: p.step, scheduledFor: p.scheduledFor?.toISOString() ?? null, byHand: p.byHand, channelByHand: postByHand(p, isLive(p), channelByHand(p.channel)), publishIssue: p.publishIssue, wontGoOut: whyNot(p), ...stageFields(p),
    ...(can.accounts ? { account: names.get(accountOf(p) ?? "") ?? null } : {}),
  });
  const held = new Set(holding);
  return {
    ideas: shown.map(({ o, sum, posts: mine }): TrackIdea => ({
      id: o.id, title: o.title, status: o.status === "DISMISSED" && !can.decide ? "PLANNED" : o.status,
      inWorkflow: (o.status === "NEW" || o.status === "SHORTLISTED") && !!o.workflowId && held.has(o.workflowId),
      snoozedUntil: o.snoozedUntil?.toISOString() ?? null, validUntil: o.validUntil?.toISOString() ?? null,
      ...sum, posts: mine.map(view),
    })),
    total: rows.length,
    page,
    rest: loose.length ? { ...group(others, now.getTime()), matched: loose.length, posts: looseShown.map(view) } : null,
  };
}
