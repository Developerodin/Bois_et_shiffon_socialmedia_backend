import type { BusinessMetrics, BusinessSummaryDto, DateRange } from "@/shared";
import { prisma } from "@/server/db/prisma";
import { cachedRead } from "@/server/db/read-cache";
import { businessConnection, google, limit } from "@/server/google/business";
import { BUSINESS_DAYS_SOURCE } from "./google-business-source";
import { metricsUrl, parseDailyMetrics, type BusinessDay } from "./google-business";
import { copySyncedAtOf, KEEP_DAYS } from "./google-business-sync";
import { addDays, brandTimeZone, dayDate, dayOf, previousRange, zoneToday } from "./sources";

/**
 * The Business Profile tab (GET google/business/summary). Stored days (the sync's last KEEP_DAYS) where there are any,
 * Google live for anything older, through `google()` (screens' rules: one try plus one after a renewed token, fixed
 * texts) and a 10-minute cache of Google's raw rows, never of sums. A location with no stored day yet reads it all live.
 * Sums, the previous period and the review counts are worked out per request.
 */

/** How far back Google is asked (days before today in the brand's zone). To be set from the probe; 540 ≈ 18 months. */
export const EARLIEST_DAYS = 540;
const LIVE_TTL_MS = 10 * 60_000;

export const businessMetrics = (values: BusinessDay["values"]): BusinessMetrics => ({
  calls: values.CALL_CLICKS,
  directions: values.BUSINESS_DIRECTION_REQUESTS,
  websiteClicks: values.WEBSITE_CLICKS,
  searchViews: values.BUSINESS_IMPRESSIONS_DESKTOP_SEARCH + values.BUSINESS_IMPRESSIONS_MOBILE_SEARCH,
  mapsViews: values.BUSINESS_IMPRESSIONS_DESKTOP_MAPS + values.BUSINESS_IMPRESSIONS_MOBILE_MAPS,
});
const ZERO: BusinessMetrics = { calls: 0, directions: 0, websiteClicks: 0, searchViews: 0, mapsViews: 0 };
const sum = (days: BusinessMetrics[]) =>
  days.reduce((a, d) => ({ calls: a.calls + d.calls, directions: a.directions + d.directions, websiteClicks: a.websiteClicks + d.websiteClicks, searchViews: a.searchViews + d.searchViews, mapsViews: a.mapsViews + d.mapsViews }), ZERO);

/** `asked` clamped to `earliest`..`yesterday`: never refused for being too old or too new. */
export function clampRange(asked: DateRange, earliest: string, yesterday: string): DateRange {
  const to = asked.to > yesterday ? yesterday : asked.to < earliest ? earliest : asked.to;
  const from = asked.from < earliest ? earliest : asked.from > to ? to : asked.from;
  return { from, to };
}

/**
 * New reviews per brand-local day from the copy, for the last 28 days (from local midnight 27 days ago: always inside
 * the copy's 28 days, so the count is complete). Counts only.
 */
export async function newReviewsByDay(scope: { workspaceId: string; brandId: string }, locationId: string, zone: string, today: string) {
  const since = addDays(today, -(KEEP_DAYS - 1));
  const rows = await prisma.$queryRaw<{ day: string; count: number }[]>`
    SELECT to_char(((("createTime" AT TIME ZONE 'UTC') AT TIME ZONE ${zone}))::date, 'YYYY-MM-DD') AS day, count(*)::int AS count
    FROM "GoogleReview"
    WHERE "workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId} AND "locationId" = ${locationId}
      AND "createTime" >= (((${since}::date)::timestamp AT TIME ZONE ${zone}) AT TIME ZONE 'UTC')
    GROUP BY 1 ORDER BY 1`;
  return { days: rows, total: rows.reduce((n, r) => n + r.count, 0) };
}

/** Google's days `from`..`to`, live (10-minute cache of the raw rows per brand, location and range). */
function liveDays(scope: { brandId: string }, conn: NonNullable<Awaited<ReturnType<typeof businessConnection>>>, from: string, to: string) {
  return cachedRead(`read:google-business-metrics:${scope.brandId}:${conn.externalAccountId}:${from}:${to}`, LIVE_TTL_MS, async () => {
    await limit(scope, "read");
    return parseDailyMetrics(await google(conn, metricsUrl(conn.externalAccountId, from, to)));
  });
}

export async function businessSummary(scope: { workspaceId: string; brandId: string }, asked: DateRange, opts: { manage: boolean }, now = new Date()): Promise<BusinessSummaryDto> {
  const conn = await businessConnection(scope);
  if (!conn) return { hasLocation: false };
  const zone = await brandTimeZone(scope);
  const today = zoneToday(zone, now);
  const earliest = addDays(today, -EARLIEST_DAYS);
  const range = clampRange(asked, earliest, addDays(today, -1));
  const before = previousRange(range);
  const fetchFrom = before.from > earliest ? before.from : earliest;
  const storedFrom = addDays(today, -KEEP_DAYS);
  const location = conn.externalAccountId;

  const [stored, source] = await Promise.all([
    prisma.analyticsDay.findMany({
      where: { workspaceId: scope.workspaceId, brandId: scope.brandId, source: BUSINESS_DAYS_SOURCE, accountId: location, day: { gte: dayDate(fetchFrom > storedFrom ? fetchFrom : storedFrom), lte: dayDate(range.to) } },
      select: { day: true, data: true },
    }),
    prisma.dataSource.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "GOOGLE_BUSINESS", externalId: location, status: { not: "OFF" } }, select: { settings: true } }),
  ]);
  // With stored days, only what is older than them is read live; with none yet, all of it.
  const liveTo = stored.length ? addDays(storedFrom, -1) : range.to;
  const [live, reviews] = await Promise.all([
    fetchFrom <= liveTo ? liveDays(scope, conn, fetchFrom, liveTo) : Promise.resolve([]),
    newReviewsByDay(scope, location, zone, today),
  ]);
  const byDay = new Map<string, BusinessMetrics>();
  for (const d of live) if (d.day <= liveTo) byDay.set(d.day, businessMetrics(d.values));
  for (const d of stored) byDay.set(dayOf(d.day), businessMetrics(d.data as BusinessDay["values"]));
  const days = [...byDay.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, m]) => ({ day, ...m }));
  const inRange = days.filter((d) => d.day >= range.from && d.day <= range.to);
  const inBefore = days.filter((d) => d.day >= before.from && d.day <= before.to);
  return {
    hasLocation: true,
    ...(opts.manage ? { locationName: conn.displayName } : {}),
    range,
    previousRange: before,
    totals: sum(inRange),
    previous: sum(inBefore),
    days: inRange,
    dataFrom: inRange[0]?.day ?? null,
    previousCovered: before.from >= earliest && byDay.has(before.from),
    earliest,
    newReviews: { ...reviews, zone, copySyncedAt: copySyncedAtOf(source?.settings) },
  };
}

