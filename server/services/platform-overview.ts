import { Prisma } from "@prisma/client";
import { ACTIVE_USERS_DAYS, OVERVIEW_DEFAULT_DAYS, OVERVIEW_MAX_DAYS, period, type AdminFigure, type DateRange, type TrendMetric } from "@/shared";
import { addDays, dayDate, dayOf, parseDayRange, previousRange, utcToday } from "@/server/data/sources";
import { prisma } from "@/server/db/prisma";
import { callsWithoutCost, lastSeen, TEST_WORKSPACE } from "@/server/services/platform-admin";
import { ttlCached } from "@/server/usage/ttl-cache";

/**
 * The console's Overview: figures for a range of UTC days against the same number of days before it, the costliest
 * workspaces and the trend. Every read of the ledger and of page views is bound to the range (twice its length for the
 * comparison) and kept a minute.
 * ponytail: fine to a few million ledger or page view rows in the range. Past that, a PlatformDay(day, workspaceId,
 * aiCalls, aiUsd, apiUsd, activeUsers) table filled by the daily sweep replaces these reads; Usage & Spend's "All time"
 * should move to it first.
 */
const FIGURES_MS = 60_000;
const num = (d: Prisma.Decimal | number | bigint | null | undefined) => Number(d ?? 0);

/** `?from&to`, the default range when neither is given, or null for one the Overview can't take. */
export function overviewRange(params: URLSearchParams, today = utcToday()): DateRange | null {
  if (!params.get("from") && !params.get("to")) return { from: addDays(today, 1 - OVERVIEW_DEFAULT_DAYS), to: today };
  const range = parseDayRange(params, OVERVIEW_MAX_DAYS);
  return range && range.to <= today ? range : null;
}
/** Usage & Spend's range: `?from&to` as above, else `?days=` 7, 30 (the default), 90 or "all". Null for dates it can't take. */
export function spendRange(params: URLSearchParams, today = utcToday()): DateRange | "all" | null {
  if (params.get("from") || params.get("to")) return overviewRange(params, today);
  const { days } = period(params.get("days") ?? undefined);
  return days ? { from: addDays(today, 1 - days), to: today } : "all";
}
export const OVERVIEW_RANGE_DETAIL = `from and to must be YYYY-MM-DD days, from not after to, to not after today (UTC), at most ${OVERVIEW_MAX_DAYS} days.`;

/** `unpriced`: calls in the period before whose cost was never recorded; with any, its spend is too low to compare with. */
export function figure(value: number, previous: number, unpriced = 0): AdminFigure {
  const changePct = unpriced ? null : previous ? Math.round(((value - previous) / previous) * 1000) / 10 : value ? "new" : 0;
  return { value, previous, changePct };
}

export const platformOverview = (range: DateRange) => ttlCached(`overview:${range.from}:${range.to}`, FIGURES_MS, () => readOverview(range));

async function readOverview(range: DateRange) {
  const previous = previousRange(range);
  const [start, end, before] = [dayDate(range.from), dayDate(addDays(range.to, 1)), dayDate(previous.from)];
  const inRange = Prisma.sql`"createdAt" >= ${start}`;
  const [[workspaces], [users], [ai], top, unpricedBefore] = await Promise.all([
    prisma.$queryRaw<{ now: number; before: number }[]>`
      SELECT COUNT(*)::int AS now, (COUNT(*) FILTER (WHERE "createdAt" < ${start}))::int AS before FROM "Workspace" WHERE "createdAt" < ${end}`,
    // Past counts use today's status: no history of it is kept.
    prisma.$queryRaw<{ now: number; before: number }[]>`
      SELECT (COUNT(*) FILTER (WHERE "deletedAt" IS NULL OR "deletedAt" >= ${end}))::int AS now,
        (COUNT(*) FILTER (WHERE "createdAt" < ${start} AND ("deletedAt" IS NULL OR "deletedAt" >= ${start})))::int AS before
      FROM "User" WHERE status = 'ACTIVE' AND NOT "isPlatformAdmin" AND "createdAt" < ${end}`,
    prisma.$queryRaw<{ calls: number; callsBefore: number; usd: Prisma.Decimal | null; usdBefore: Prisma.Decimal | null }[]>`
      SELECT (COUNT(*) FILTER (WHERE ${inRange} AND "workspaceId" <> ${TEST_WORKSPACE}))::int AS calls,
        (COUNT(*) FILTER (WHERE "createdAt" < ${start} AND "workspaceId" <> ${TEST_WORKSPACE}))::int AS "callsBefore",
        SUM("costUsd") FILTER (WHERE ${inRange} AND "workspaceId" <> ${TEST_WORKSPACE}) AS usd,
        SUM("costUsd") FILTER (WHERE "createdAt" < ${start} AND "workspaceId" <> ${TEST_WORKSPACE}) AS "usdBefore"
      FROM "AiWorkflowRun" WHERE "createdAt" >= ${before} AND "createdAt" < ${end}`,
    // Costliest first; workspaces that cost nothing fill the five, so a quiet period still lists some.
    prisma.$queryRaw<{ id: string; name: string; plan: string | null; members: number; calls: number; aiUsd: Prisma.Decimal; apiUsd: Prisma.Decimal }[]>`
      SELECT w.id, w.name, s."planId" AS plan, (SELECT COUNT(*) FROM "WorkspaceMember" m WHERE m."workspaceId" = w.id)::int AS members,
        COALESCE(a.calls, 0) AS calls, COALESCE(a.usd, 0) AS "aiUsd", COALESCE(c.usd, 0) AS "apiUsd"
      FROM "Workspace" w
      LEFT JOIN (SELECT "workspaceId", COUNT(*)::int AS calls, SUM("costUsd") AS usd
        FROM "AiWorkflowRun" WHERE "createdAt" >= ${start} AND "createdAt" < ${end} GROUP BY 1) a ON a."workspaceId" = w.id
      LEFT JOIN (SELECT "workspaceId", SUM("costUsd") AS usd
        FROM "ApiCall" WHERE "createdAt" >= ${start} AND "createdAt" < ${end} GROUP BY 1) c ON c."workspaceId" = w.id
      LEFT JOIN "Subscription" s ON s."workspaceId" = w.id AND s.status = 'ACTIVE'
      WHERE w."createdAt" < ${end}
      ORDER BY COALESCE(a.usd, 0) + COALESCE(c.usd, 0) DESC, w."createdAt" DESC, w.id LIMIT 5`,
    callsWithoutCost({ range: previous }),
  ]);
  const seen = await lastSeen(top.map((w) => w.id));

  return {
    range,
    previous,
    figures: {
      workspaces: figure(workspaces!.now, workspaces!.before),
      users: figure(users!.now, users!.before),
      aiCalls: figure(ai!.calls, ai!.callsBefore),
      aiUsd: figure(num(ai!.usd), num(ai!.usdBefore), unpricedBefore),
      revenue: null, // no payments are recorded anywhere
    },
    topWorkspaces: top.map((w) => ({ id: w.id, name: w.name, plan: w.plan, members: w.members, aiCalls: w.calls, usd: num(w.aiUsd) + num(w.apiUsd), lastActive: seen.get(w.id)?.active ?? null })),
  };
}

// ── Trend ───────────────────────────────────────────────────────────────────

/** One value per day of the range, empty days included. */
export async function platformTrend(metric: TrendMetric, asked: DateRange, today = utcToday()) {
  let range = asked;
  let note: string | null = null;
  const firstKept = addDays(today, 1 - ACTIVE_USERS_DAYS);
  if (metric === "active" && asked.from < firstKept) {
    note = `Page views are kept for ${ACTIVE_USERS_DAYS} days, so active users are only known from ${firstKept}.`;
    if (asked.to < firstKept) return { metric, range, days: [], note };
    range = { from: firstKept, to: asked.to };
  }
  return { metric, range, days: await ttlCached(`trend:${metric}:${range.from}:${range.to}`, FIGURES_MS, () => readTrend(metric, range)), note };
}

async function readTrend(metric: TrendMetric, range: DateRange) {
  const [start, end] = [dayDate(range.from), dayDate(addDays(range.to, 1))];
  type Row = { day: Date; n: number };
  let running = 0;
  let rows: Row[];
  if (metric === "ai") {
    rows = await prisma.$queryRaw<Row[]>`SELECT date_trunc('day', "createdAt") AS day, COUNT(*)::int AS n FROM "AiWorkflowRun"
      WHERE "createdAt" >= ${start} AND "createdAt" < ${end} AND "workspaceId" <> ${TEST_WORKSPACE} GROUP BY 1`;
  } else if (metric === "active") {
    // ponytail: counts distinct people over the range's page views, fine to a few million rows; then the daily table
    // named above, or an index on ("createdAt") INCLUDE ("userId").
    rows = await prisma.$queryRaw<Row[]>`SELECT date_trunc('day', pv."createdAt") AS day, COUNT(DISTINCT pv."userId")::int AS n FROM "PageView" pv
      WHERE pv."createdAt" >= ${start} AND pv."createdAt" < ${end}
        AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u.id = pv."userId" AND u."isPlatformAdmin") GROUP BY 1`;
  } else {
    [running, rows] = await Promise.all([
      prisma.workspace.count({ where: { createdAt: { lt: start } } }),
      prisma.$queryRaw<Row[]>`SELECT date_trunc('day', "createdAt") AS day, COUNT(*)::int AS n FROM "Workspace" WHERE "createdAt" >= ${start} AND "createdAt" < ${end} GROUP BY 1`,
    ]);
  }
  const byDay = new Map(rows.map((r) => [dayOf(r.day), r.n]));
  const days: { day: string; value: number }[] = [];
  for (let day = range.from; day <= range.to; day = addDays(day, 1)) {
    const n = byDay.get(day) ?? 0;
    days.push({ day, value: metric === "workspaces" ? (running += n) : n });
  }
  return days;
}
