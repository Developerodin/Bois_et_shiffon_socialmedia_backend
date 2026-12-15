import { Prisma } from "@prisma/client";
import { ACTIVE_USERS_DAYS, OVERVIEW_DEFAULT_DAYS, OVERVIEW_MAX_DAYS, type AdminFigure, type DateRange, type TrendMetric } from "@/shared";
import { addDays, dayDate, dayOf, parseDayRange, previousRange, utcToday } from "@/server/data/sources";
import { prisma } from "@/server/db/prisma";
import { TEST_WORKSPACE } from "@/server/services/platform-admin";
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
export const OVERVIEW_RANGE_DETAIL = `from and to must be YYYY-MM-DD days, from not after to, to not after today (UTC), at most ${OVERVIEW_MAX_DAYS} days.`;

export function figure(value: number, previous: number): AdminFigure {
  const changePct = previous ? Math.round(((value - previous) / previous) * 1000) / 10 : value ? "new" : 0;
  return { value, previous, changePct };
}

type Ledger = { calls: number; usd: Prisma.Decimal | null; tokens: bigint | null };
/** What the page before the date range calls a spend total; the `30` fields are the range. */
type OldTotals = { aiUsd: number; aiUsd30: number; apiUsd: number; apiUsd30: number; calls: number; calls30: number; apiCalls: number; apiCalls30: number; tokens: number; lastCall: Date | null };

export const platformOverview = (range: DateRange) => ttlCached(`overview:${range.from}:${range.to}`, FIGURES_MS, () => readOverview(range));

async function readOverview(range: DateRange) {
  const previous = previousRange(range);
  const [start, end, before] = [dayDate(range.from), dayDate(addDays(range.to, 1)), dayDate(previous.from)];
  const customer = Prisma.sql`"workspaceId" IN (SELECT id FROM "Workspace")`;
  const inRange = Prisma.sql`"createdAt" >= ${start}`;
  const [[workspaces], [users], [ai], [api], top, old, unpriced] = await Promise.all([
    prisma.$queryRaw<{ now: number; before: number }[]>`
      SELECT COUNT(*)::int AS now, (COUNT(*) FILTER (WHERE "createdAt" < ${start}))::int AS before FROM "Workspace" WHERE "createdAt" < ${end}`,
    // Past counts use today's status: no history of it is kept.
    prisma.$queryRaw<{ now: number; before: number }[]>`
      SELECT (COUNT(*) FILTER (WHERE "deletedAt" IS NULL OR "deletedAt" >= ${end}))::int AS now,
        (COUNT(*) FILTER (WHERE "createdAt" < ${start} AND ("deletedAt" IS NULL OR "deletedAt" >= ${start})))::int AS before
      FROM "User" WHERE status = 'ACTIVE' AND NOT "isPlatformAdmin" AND "createdAt" < ${end}`,
    prisma.$queryRaw<{ calls: number; callsBefore: number; usd: Prisma.Decimal | null; usdBefore: Prisma.Decimal | null; customerCalls: number; customerUsd: Prisma.Decimal | null; customerTokens: bigint | null; testCalls: number; testUsd: Prisma.Decimal | null; testTokens: bigint | null }[]>`
      SELECT (COUNT(*) FILTER (WHERE ${inRange} AND "workspaceId" <> ${TEST_WORKSPACE}))::int AS calls,
        (COUNT(*) FILTER (WHERE "createdAt" < ${start} AND "workspaceId" <> ${TEST_WORKSPACE}))::int AS "callsBefore",
        SUM("costUsd") FILTER (WHERE ${inRange} AND "workspaceId" <> ${TEST_WORKSPACE}) AS usd,
        SUM("costUsd") FILTER (WHERE "createdAt" < ${start} AND "workspaceId" <> ${TEST_WORKSPACE}) AS "usdBefore",
        (COUNT(*) FILTER (WHERE ${inRange} AND ${customer}))::int AS "customerCalls",
        SUM("costUsd") FILTER (WHERE ${inRange} AND ${customer}) AS "customerUsd",
        SUM(COALESCE("inputTokens", 0) + COALESCE("outputTokens", 0)) FILTER (WHERE ${inRange} AND ${customer}) AS "customerTokens",
        (COUNT(*) FILTER (WHERE ${inRange} AND "workspaceId" = ${TEST_WORKSPACE}))::int AS "testCalls",
        SUM("costUsd") FILTER (WHERE ${inRange} AND "workspaceId" = ${TEST_WORKSPACE}) AS "testUsd",
        SUM(COALESCE("inputTokens", 0) + COALESCE("outputTokens", 0)) FILTER (WHERE ${inRange} AND "workspaceId" = ${TEST_WORKSPACE}) AS "testTokens"
      FROM "AiWorkflowRun" WHERE "createdAt" >= ${before} AND "createdAt" < ${end}`,
    prisma.$queryRaw<{ customerCalls: number; customerUsd: Prisma.Decimal | null; testCalls: number; testUsd: Prisma.Decimal | null }[]>`
      SELECT (COUNT(*) FILTER (WHERE ${customer}))::int AS "customerCalls", SUM("costUsd") FILTER (WHERE ${customer}) AS "customerUsd",
        (COUNT(*) FILTER (WHERE "workspaceId" = ${TEST_WORKSPACE}))::int AS "testCalls", SUM("costUsd") FILTER (WHERE "workspaceId" = ${TEST_WORKSPACE}) AS "testUsd"
      FROM "ApiCall" WHERE "createdAt" >= ${start} AND "createdAt" < ${end}`,
    // Costliest first; workspaces that cost nothing fill the five, so a quiet period still lists some.
    prisma.$queryRaw<{ id: string; name: string; plan: string | null; members: number; calls: number; apiCalls: number; aiUsd: Prisma.Decimal; apiUsd: Prisma.Decimal; tokens: bigint }[]>`
      SELECT w.id, w.name, s."planId" AS plan, (SELECT COUNT(*) FROM "WorkspaceMember" m WHERE m."workspaceId" = w.id)::int AS members,
        COALESCE(a.calls, 0) AS calls, COALESCE(c.calls, 0) AS "apiCalls", COALESCE(a.usd, 0) AS "aiUsd", COALESCE(c.usd, 0) AS "apiUsd", COALESCE(a.tokens, 0) AS tokens
      FROM "Workspace" w
      LEFT JOIN (SELECT "workspaceId", COUNT(*)::int AS calls, SUM("costUsd") AS usd, SUM(COALESCE("inputTokens", 0) + COALESCE("outputTokens", 0)) AS tokens
        FROM "AiWorkflowRun" WHERE "createdAt" >= ${start} AND "createdAt" < ${end} GROUP BY 1) a ON a."workspaceId" = w.id
      LEFT JOIN (SELECT "workspaceId", COUNT(*)::int AS calls, SUM("costUsd") AS usd
        FROM "ApiCall" WHERE "createdAt" >= ${start} AND "createdAt" < ${end} GROUP BY 1) c ON c."workspaceId" = w.id
      LEFT JOIN "Subscription" s ON s."workspaceId" = w.id AND s.status = 'ACTIVE'
      WHERE w."createdAt" < ${end}
      ORDER BY COALESCE(a.usd, 0) + COALESCE(c.usd, 0) DESC, w."createdAt" DESC, w.id LIMIT 5`,
    spentBefore(range.from),
    unpricedCalls(),
  ]);
  const seen = await lastSeen(top.map((w) => w.id));

  const totals = (was: OldSpend | undefined, now: { calls: number; aiUsd: Prisma.Decimal | null; tokens: bigint | null; apiCalls: number; apiUsd: Prisma.Decimal | null }, lastCall: Date | null = null): OldTotals => ({
    aiUsd: (was?.aiUsd ?? 0) + num(now.aiUsd), aiUsd30: num(now.aiUsd), apiUsd: (was?.apiUsd ?? 0) + num(now.apiUsd), apiUsd30: num(now.apiUsd),
    calls: (was?.calls ?? 0) + now.calls, calls30: now.calls, apiCalls: (was?.apiCalls ?? 0) + now.apiCalls, apiCalls30: now.apiCalls,
    tokens: (was?.tokens ?? 0) + num(now.tokens), lastCall,
  });
  const customersBefore = [...old].filter(([id]) => id !== TEST_WORKSPACE).reduce((a, [, s]) => addOld(a, s), blankOld());
  return {
    range,
    previous,
    figures: {
      workspaces: figure(workspaces!.now, workspaces!.before),
      users: figure(users!.now, users!.before),
      aiCalls: figure(ai!.calls, ai!.callsBefore),
      aiUsd: figure(num(ai!.usd), num(ai!.usdBefore)),
      revenue: null, // no payments are recorded anywhere
    },
    topWorkspaces: top.map((w) => ({ id: w.id, name: w.name, plan: w.plan, members: w.members, aiCalls: w.calls, usd: num(w.aiUsd) + num(w.apiUsd), lastActive: seen.get(w.id)?.active ?? null })),
    // AdminOverviewOld, for the page before the date range.
    users: users!.now,
    unpriced,
    workspaceCount: workspaces!.now,
    customers: totals(customersBefore, { calls: ai!.customerCalls, aiUsd: ai!.customerUsd, tokens: ai!.customerTokens, apiCalls: api!.customerCalls, apiUsd: api!.customerUsd }),
    tests: totals(old.get(TEST_WORKSPACE), { calls: ai!.testCalls, aiUsd: ai!.testUsd, tokens: ai!.testTokens, apiCalls: api!.testCalls, apiUsd: api!.testUsd }),
    top: top.map((w) => ({ id: w.id, name: w.name, spend: totals(old.get(w.id), w, seen.get(w.id)?.call ?? null), lastActive: seen.get(w.id)?.active ?? null })),
  };
}

/**
 * The newest AI call and the newest customer action of each workspace. What admins did to it (opening it, setting its
 * plan) isn't the customer being active. One index row per workspace for the call; for the action, the rows from the
 * newest back to the first that isn't an admin's.
 */
async function lastSeen(ids: string[]) {
  const rows = await prisma.$queryRaw<{ id: string; call: Date | null; active: Date | null }[]>`
    SELECT id, call, GREATEST(call, action) AS active FROM (
      SELECT w.id, (SELECT MAX(a."createdAt") FROM "AiWorkflowRun" a WHERE a."workspaceId" = w.id) AS call,
        (SELECT MAX(e."createdAt") FROM "AuditEvent" e WHERE e."workspaceId" = w.id AND e.action NOT LIKE 'platform.%' AND e.action <> 'plan.set') AS action
      FROM unnest(${ids}::text[]) AS w(id)) x`;
  return new Map(rows.map((r) => [r.id, r]));
}

// ── For the page before the date range (AdminOverviewOld): remove with it ───────────────────────────────────────────

const HOUR_MS = 3_600_000;
type OldSpend = { aiUsd: number; apiUsd: number; calls: number; apiCalls: number; tokens: number };
const blankOld = (): OldSpend => ({ aiUsd: 0, apiUsd: 0, calls: 0, apiCalls: 0, tokens: 0 });
const addOld = (a: OldSpend, b: OldSpend): OldSpend => ({ aiUsd: a.aiUsd + b.aiUsd, apiUsd: a.apiUsd + b.apiUsd, calls: a.calls + b.calls, apiCalls: a.apiCalls + b.apiCalls, tokens: a.tokens + b.tokens });

/**
 * Each existing workspace's (and the test set's) spend before a day, for that page's "all time" line: added to the
 * range's own, so the two always agree. It reads the whole ledger up to that day, whose rows no longer change, so it
 * is kept an hour.
 */
const spentBefore = (day: string) =>
  ttlCached(`overview-before:${day}`, HOUR_MS, async () => {
    const end = dayDate(day);
    const known = Prisma.sql`"createdAt" < ${end} AND ("workspaceId" = ${TEST_WORKSPACE} OR "workspaceId" IN (SELECT id FROM "Workspace"))`;
    const [ai, api] = await Promise.all([
      prisma.$queryRaw<(Ledger & { id: string })[]>`
        SELECT "workspaceId" AS id, COUNT(*)::int AS calls, SUM("costUsd") AS usd, SUM(COALESCE("inputTokens", 0) + COALESCE("outputTokens", 0)) AS tokens
        FROM "AiWorkflowRun" WHERE ${known} GROUP BY 1`,
      prisma.$queryRaw<(Ledger & { id: string })[]>`SELECT "workspaceId" AS id, COUNT(*)::int AS calls, SUM("costUsd") AS usd FROM "ApiCall" WHERE ${known} GROUP BY 1`,
    ]);
    const out = new Map<string, OldSpend>();
    for (const r of ai) out.set(r.id, { ...blankOld(), aiUsd: num(r.usd), calls: r.calls, tokens: num(r.tokens) });
    for (const r of api) out.set(r.id, { ...(out.get(r.id) ?? blankOld()), apiUsd: num(r.usd), apiCalls: r.calls });
    return out;
  });

/** Calls logged before costs were stored (2026-10-29), which no sum holds. Bounded by that day, so only those are read. */
const unpricedCalls = () =>
  ttlCached("overview-unpriced", HOUR_MS, () =>
    prisma.aiWorkflowRun.count({ where: { createdAt: { lt: dayDate("2026-10-30") }, costUsd: null, model: { not: "mock" }, status: { not: "FAILED" } } }));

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
