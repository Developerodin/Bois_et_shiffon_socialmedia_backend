import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { accessToken, markReconnect } from "@/server/services/connections";
import { ProviderError } from "@/server/integrations/providers";
import { reportFault } from "@/server/services/our-faults";
import { CredentialsUnavailable, loginProblem, ReconnectNeeded } from "@/server/services/reconnect-needed";
import { POST_READ_DAYS } from "./post-metrics-read";
import { readPostMetrics, type ConnectionToRead, type MetricsProvider, type PostMetrics } from "./post-metrics";
import { brandTimeZone, registerSync, stopReason, zoneToday, type SyncContext, type SyncOutcome } from "./sources";
import type { SyncStop } from "./sync-stop";

/**
 * The POST_METRICS runner (plan Task 4b): one source per brand, connection null, so each due post's own connection is
 * loaded here (same brand, ACTIVE). Picks due posts in SQL with the decay below, reads them with post-metrics.ts and
 * upserts one PostMetric row per post per brand-local day, so a repeated run on the same day rewrites the same row.
 * Every row is kept. Past day 30 a post is read about once a month until it is a year old (POST_READ_DAYS).
 */

/** Read again every `every` days while the post is younger than `before` days; after the last band, once per STEP_DAYS. */
export const DECAY = [{ before: 7, every: 1 }, { before: 14, every: 3 }, { before: 30, every: 7 }] as const;
const OLD_DAYS = DECAY[DECAY.length - 1].before;
/**
 * An older post is due once in each 30-day step of its age, and only in the step's first 3 days: a failed read stores no
 * row, so one that is deleted or always refused is tried 3 times a month, not daily for a year. A post missed on those
 * days (account disconnected, a run over its limits) waits for its next step.
 */
const STEP_DAYS = 30;
const STEP_TRY_DAYS = 3;
const DAY_SECS = 86_400;
/** ponytail: due posts read per brand per run. Posts under day 30 first, then oldest read first, so a brand over this catches up the next days. */
export const DUE_LIMIT = 500;
/** Reading stops this long into a run (below the job's 240 s deadline) and writes what it read ("capped"). */
const READ_MS = 150_000;
/** Instagram and Threads cost one GET per post: at most this many per connection per run; the rest go next run. */
export const PER_POST_LIMIT = 200;

/** `now` as the naive UTC timestamp Prisma's timestamp(3) columns hold. */
const utc = (d: Date) => Prisma.sql`(${d.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

/**
 * The decay as SQL over attempt `a` and its last read `m."readAt"`. Younger than day 30: never read, or last read at
 * least its band's interval ago (6 h of slack, so a run a little earlier than yesterday's still counts the day). Older:
 * in the first days of a 30-day step, and not read since that step began.
 */
export function dueSql(now: Date) {
  const age = Prisma.sql`(${utc(now)} - a."publishedAt")`;
  const every = Prisma.join(DECAY.map((d) => Prisma.sql`WHEN ${age} < make_interval(days => ${d.before}::int) THEN ${d.every}::int`), " ");
  const intoStep = Prisma.sql`mod(extract(epoch FROM ${age}), ${STEP_DAYS * DAY_SECS}::int)`;
  // The plain publishedAt bound lets the index seek; the age CASE below then picks the band.
  return Prisma.sql`a."publishedAt" <= ${utc(now)} AND a."publishedAt" > ${utc(now)} - make_interval(days => ${POST_READ_DAYS}::int)
    AND CASE WHEN ${age} < make_interval(days => ${OLD_DAYS}::int)
      THEN m."readAt" IS NULL OR m."readAt" <= ${utc(now)} - make_interval(days => CASE ${every} END) + interval '6 hours'
      ELSE ${intoStep} < ${STEP_TRY_DAYS * DAY_SECS}::int AND (m."readAt" IS NULL OR extract(epoch FROM (${utc(now)} - m."readAt")) > ${intoStep}) END`;
}

/** `old`: past day 30, on the monthly reads. */
type Due = { id: string; old: boolean; connectionId: string; provider: MetricsProvider; externalId: string };

/** The brand's posts due a read, those under day 30 first, then oldest read first (never read before anything), of the accounts in `status`. Stories have no lasting numbers. */
export function duePosts(scope: { workspaceId: string; brandId: string }, now: Date, limit = DUE_LIMIT, status: "ACTIVE" | "ERROR" = "ACTIVE") {
  return prisma.$queryRaw<Due[]>`
    SELECT a.id, a."connectionId", a.provider::text AS provider, a."externalId",
      a."publishedAt" <= ${utc(now)} - make_interval(days => ${OLD_DAYS}::int) AS old
    FROM "PublicationAttempt" a
    JOIN "ContentItem" c ON c.id = a."contentItemId"
    JOIN "IntegrationConnection" ic ON ic.id = a."connectionId" AND ic."workspaceId" = a."workspaceId" AND ic."brandId" = a."brandId" AND ic.status = ${status}::"ConnectionStatus"
    LEFT JOIN LATERAL (SELECT max(pm."readAt") AS "readAt" FROM "PostMetric" pm WHERE pm."publicationAttemptId" = a.id) m ON true
    WHERE a."workspaceId" = ${scope.workspaceId} AND a."brandId" = ${scope.brandId}
      -- A Facebook Reel's numbers may need a permission we don't ask for: a refusal would mark the Page's other posts too.
      AND a.status = 'PUBLISHED' AND a.provider IN ('INSTAGRAM', 'META', 'THREADS') AND c.channel NOT IN ('INSTAGRAM_STORY', 'FACEBOOK_REEL', 'FACEBOOK_STORY')
      AND a."externalId" IS NOT NULL
      -- A Facebook page post id is "<pageId>_<postId>"; a bare photo id has no post insights.
      -- Same rule as hasFacebookPostId in post-metrics.ts.
      AND (a.provider <> 'META' OR strpos(a."externalId", '_') > 0)
      AND ${dueSql(now)}
    ORDER BY old, m."readAt" ASC NULLS FIRST, a."publishedAt" ASC
    LIMIT ${limit}`;
}

/** One row per post per day: a second read the same day replaces the first. */
export async function upsertMetrics(scope: { workspaceId: string; brandId: string }, day: string, readAt: Date, rows: { attemptId: string; metrics: PostMetrics }[]) {
  if (!rows.length) return 0;
  const col = (k: keyof PostMetrics) => rows.map((r) => r.metrics[k] ?? null);
  return prisma.$executeRaw`
    INSERT INTO "PostMetric" (id, "workspaceId", "brandId", "publicationAttemptId", day, "readAt", reach, views, likes, comments, shares, saves, interactions, navigation)
    SELECT u.id, ${scope.workspaceId}, ${scope.brandId}, u.aid, ${day}::date, ${utc(readAt)}, u.reach, u.views, u.likes, u.comments, u.shares, u.saves, u.interactions, u.navigation
    FROM unnest(${rows.map(() => randomUUID())}::text[], ${rows.map((r) => r.attemptId)}::text[], ${col("reach")}::int[], ${col("views")}::int[],
      ${col("likes")}::int[], ${col("comments")}::int[], ${col("shares")}::int[], ${col("saves")}::int[], ${col("interactions")}::int[], ${col("navigation")}::int[])
      AS u(id, aid, reach, views, likes, comments, shares, saves, interactions, navigation)
    ON CONFLICT ("publicationAttemptId", day) DO UPDATE SET "readAt" = EXCLUDED."readAt", reach = EXCLUDED.reach, views = EXCLUDED.views,
      likes = EXCLUDED.likes, comments = EXCLUDED.comments, shares = EXCLUDED.shares, saves = EXCLUDED.saves, interactions = EXCLUDED.interactions,
      navigation = EXCLUDED.navigation`;
}

const WORST: SyncStop[] = ["permission", "missing_scope", "rate_limited", "capped", "failed"];
/**
 * The worst stop across connections, as the run's reason (a reconnect skips that connection's posts only). One
 * connection failing is partial for the brand (the others were written), so it counts as capped, not a throw.
 */
function outcomeReason(stops: SyncStop[]): SyncOutcome["reason"] {
  const worst = WORST.find((s) => stops.includes(s));
  return stopReason(worst === "failed" ? "capped" : worst);
}

export async function syncPostMetrics(ctx: Pick<SyncContext, "source"> & { signal?: AbortSignal }, now = new Date()): Promise<SyncOutcome> {
  const scope = { workspaceId: ctx.source.workspaceId, brandId: ctx.source.brandId };
  // One row past the limit says whether more are waiting than this run reads.
  const fetched = await duePosts(scope, now, DUE_LIMIT + 1);
  const due = fetched.slice(0, DUE_LIMIT);
  const byConnection = new Map<string, Due[]>();
  for (const d of due) byConnection.set(d.connectionId, [...(byConnection.get(d.connectionId) ?? []), d]);

  // With the accounts already waiting for a reconnect: a query more, only while there is one, says whether any has a post due.
  const found = await prisma.integrationConnection.findMany({
    where: { ...scope, OR: [{ id: { in: [...byConnection.keys()] }, status: "ACTIVE" }, { provider: { in: ["INSTAGRAM", "META", "THREADS"] }, status: "ERROR" }] },
  });
  const connections = found.filter((c) => c.status === "ACTIVE");
  const toRead: ConnectionToRead[] = [];
  // More posts due than one run reads: the rest go the next runs, and the page says some days are still loading.
  const stops: SyncStop[] = fetched.length > DUE_LIMIT ? ["capped"] : [];
  const ours: CredentialsUnavailable[] = [];
  let notNow: ProviderError | null = null;
  let skipped = found.length > connections.length && (await duePosts(scope, now, 1, "ERROR")).length > 0;
  for (const conn of connections) {
    let token: string;
    try {
      token = await accessToken(conn);
    } catch (e) {
      // One account that can't be read now (a fault of ours, or its renewal failing) doesn't hold back the others.
      if (e instanceof CredentialsUnavailable) {
        ours.push(e);
        continue;
      }
      if (e instanceof ProviderError) {
        notNow = e;
        stops.push("failed");
        continue;
      }
      if (!(e instanceof ReconnectNeeded)) throw e;
      console.warn("[post-metrics] connection needs reconnecting; its posts skipped", conn.id);
      skipped = true;
      continue;
    }
    const due = byConnection.get(conn.id)!;
    const posts = due[0].provider === "META" ? due : due.slice(0, PER_POST_LIMIT);
    if (posts.length < due.length) stops.push("capped");
    toRead.push({ connectionId: conn.id, provider: posts[0].provider, token, posts: posts.map((p) => ({ attemptId: p.id, postId: p.externalId })) });
  }
  for (const fault of new Set(ours.map((e) => e.fault))) await reportFault(fault);
  // Nothing to read but for our fault: thrown, so the job is retried and a server without it may read them.
  if (ours.length && !toRead.length) throw ours[0];
  // Nor but for renewals that failed for now: the same, a later try may work.
  if (notNow && !toRead.length) throw notNow;

  const stopAt = Date.now() + READ_MS;
  const outOfTime = () => !!ctx.signal?.aborted || Date.now() > stopAt;
  // Every account's posts under day 30 before any account's older ones; an account that stopped isn't asked again.
  const oldIds = new Set(due.filter((d) => d.old).map((d) => d.id));
  const part = (old: boolean) => toRead.map((c) => ({ ...c, posts: c.posts.filter((p) => oldIds.has(p.attemptId) === old) })).filter((c) => c.posts.length);
  const young = part(false);
  const youngReads = young.length ? await readPostMetrics(young, { stop: outOfTime }) : [];
  const older = part(true).filter((c) => !youngReads.some((r) => r.connectionId === c.connectionId && r.stoppedReason));
  const oldReads = older.length ? await readPostMetrics(older, { stop: outOfTime }) : [];
  const results = [...youngReads, ...oldReads];
  const rows: { attemptId: string; metrics: PostMetrics }[] = [];
  const blocked = results.some((r) => r.appBlocked);
  if (blocked) await reportFault("meta-app-paused");
  for (const r of results) {
    const stop = r.stoppedReason;
    // An older post's refusal is only logged: it would put the source in ERROR and ring the bell every month for a year.
    const old = oldReads.includes(r);
    // A refused token (190 / 401) is the connection's own state: Connections shows it; the other connections go on.
    if (stop === "reconnect") {
      skipped = true;
      const conn = connections.find((c) => c.id === r.connectionId);
      if (conn) await markReconnect(conn.id, r.refusal ?? loginProblem(conn.provider), undefined, toRead.find((c) => c.connectionId === conn.id)?.token);
    } else if (stop && !(old && stop === "permission")) stops.push(stop);
    for (const p of r.posts) {
      if (p.ok) rows.push({ attemptId: p.attemptId, metrics: p.metrics });
      else if (p.reason === "permission" && !old) stops.push("permission");
    }
  }

  const count = await upsertMetrics(scope, zoneToday(await brandTimeZone(scope), now), now, rows);
  // A skipped account's numbers are missing, so the run isn't whole: okAt stays until it is reconnected or has no post due.
  const reason = outcomeReason(stops) ?? (skipped ? "partial" : null);
  // Our app paused, for every account: not retried, like the ads (a 5258xxx refusal is the posts' "permission", below).
  if (blocked && reason !== "permission") return { count, reason: "failed", cause: "ours" };
  // A permission or rate stop says more than "partial", so it keeps its own words.
  if (ours.length && (!reason || reason === "partial")) return { count, reason: "partial", cause: "ours" };
  const cause = reason === "permission" ? (blocked ? "ours" : "meta-permission") : reason === "partial" && skipped ? "account-skipped" : undefined;
  return { count, reason, ...(cause && { cause }) };
}

registerSync("POST_METRICS", (ctx) => syncPostMetrics(ctx));

/**
 * Daily sweep step, before the data step queues runs: one POST_METRICS source per brand that has a post published to
 * Instagram, Facebook or Threads. Creates missing ones only; an existing (or switched-off) source is left as it is.
 * ponytail: one grouped scan of published attempts (index brandId, status, publishedAt); fine to tens of thousands.
 */
export async function ensurePostMetricSources() {
  const brands = await prisma.publicationAttempt.groupBy({
    by: ["workspaceId", "brandId"],
    where: { status: "PUBLISHED", provider: { in: ["INSTAGRAM", "META", "THREADS"] } },
  });
  if (!brands.length) return 0;
  const { count } = await prisma.dataSource.createMany({
    data: brands.map((b) => ({ workspaceId: b.workspaceId, brandId: b.brandId, kind: "POST_METRICS" as const, externalId: "" })),
    skipDuplicates: true,
  });
  return count;
}
