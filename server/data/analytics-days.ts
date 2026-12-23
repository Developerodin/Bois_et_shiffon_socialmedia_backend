import type { DataSource } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/server/db/prisma";
import { enqueueJob, type Lease } from "@/server/jobs/queue";
import { SEARCH_AI_SINCE, SEARCH_CONSOLE_ZONE, type DateRange, type SearchAiDto } from "@/shared";
import { HISTORY_WINDOW_DAYS, NEXT_MS, quietToken, syncFirst } from "./history";
import { alpha2 } from "./iso-country";
import { fetchSearchAiDays, figures, HISTORY_MONTHS, MAX_PAGE_KEY, mostShown, SearchConsoleError, type SearchAiDay } from "./search-console";
import { addDays, dayDate, dropPendingBackfill, monthsBefore, previousRange, SEARCH_LATE_DAYS, zoneToday } from "./sources";

/**
 * Days of an outside account's own numbers, saved (AnalyticsDay) for when the account can't be read; the pages stay live
 * while it answers. Today: Google's AI results ("search-ai") of the chosen Search Console site.
 *
 * One job, `data.days`, reads the newest days due, a window at a time, HISTORY_WINDOW_DAYS every NEXT_MS, until none is
 * due. The site's daily sync queues it, so it follows that sync's days: a day is asked for once it has a SITE row, which
 * keeps the search history's own bounds (a young site, a day Google no longer holds). The rows are the state: a first
 * fill, a hole after an outage and a site chosen again are all days due (dueDays).
 *
 * Failure modes: a window that fails is tried again TRIES times, then day by day; a day that still fails is left for the
 * next daily job and the days below it go on, so it never blocks them. LOST_MAX days failing in a row is Google being
 * down: it stops till then. (Ceiling: days older than that many that always fail are never reached.) A limit, a lost permission,
 * a refused login or a refused request ends it quietly till then too. A write is a whole day, so a retry or two
 * workers write the same row. Our own errors are thrown (the queue's 3 tries).
 */
export const ANALYTICS_DAYS_JOB = "data.days";
const SEARCH_AI = "search-ai";
/** Google reports a day 2 to 3 days late and may still change it: read daily this long, and once more after. A later change isn't picked up. */
const RECENT_DAYS = 7;
const TRIES = 3;
const LOST_MAX = 14;

const Payload = z.object({
  dataSourceId: z.string(), workspaceId: z.string(), brandId: z.string(),
  /** Only days before this one: the window above was given up for now. */
  below: z.string().optional(),
  /** Times this window failed. */
  tries: z.number().int().default(0),
  /** Days in a row that failed on their own. */
  lost: z.number().int().default(0),
});
type SourceRef = Pick<DataSource, "id" | "workspaceId" | "brandId">;

const daysPrefix = (sourceId: string) => `data:${sourceId}:days:`;
const enqueue = (s: SourceRef, key: string, state: { below?: string; tries?: number; lost?: number } = {}, runAt?: Date) =>
  enqueueJob({
    type: ANALYTICS_DAYS_JOB, workspaceId: s.workspaceId, brandId: s.brandId, runAt, maxAttempts: 3,
    payload: { dataSourceId: s.id, workspaceId: s.workspaceId, brandId: s.brandId, ...state },
    idempotencyKey: `${daysPrefix(s.id)}${key}`,
  });

/** SEARCH_CONSOLE's afterRun: once a day, unless its reads are still going (they take the newest days first). */
export async function enqueueSearchAiDays(source: SourceRef) {
  const going = await prisma.job.findFirst({
    where: { type: ANALYTICS_DAYS_JOB, status: { in: ["PENDING", "RUNNING"] }, brandId: source.brandId, idempotencyKey: { startsWith: daysPrefix(source.id) } },
    select: { id: true },
  });
  if (!going) await enqueue(source, new Date().toISOString().slice(0, 10));
}

/**
 * The newest days to read, newest first, all within one window: synced days with no row, or whose row was read before the
 * day was RECENT_DAYS old and not yet today.
 */
async function dueDays(source: DataSource, now: Date, below?: string): Promise<string[]> {
  if (!source.syncedThrough) return [];
  const kept = monthsBefore(zoneToday(SEARCH_CONSOLE_ZONE, now), HISTORY_MONTHS);
  const oldest = kept > SEARCH_AI_SINCE ? kept : SEARCH_AI_SINCE;
  const rows = await prisma.$queryRaw<{ day: string }[]>`
    SELECT to_char(s.day, 'YYYY-MM-DD') AS day FROM "SearchDay" s
    LEFT JOIN "AnalyticsDay" a ON a."brandId" = s."brandId" AND a.source = ${SEARCH_AI} AND a."accountId" = s."siteUrl" AND a.day = s.day
    WHERE s."brandId" = ${source.brandId} AND s."siteUrl" = ${source.externalId} AND s.dimension = 'SITE'
      AND s.day >= ${dayDate(oldest)}::date AND s.day <= ${source.syncedThrough}::date AND s.day < ${below ?? "infinity"}::date
      AND (a.day IS NULL OR a."readAt" < LEAST(s.day + ${RECENT_DAYS}::int, ${dayDate(now.toISOString().slice(0, 10))}::date))
    ORDER BY s.day DESC LIMIT ${HISTORY_WINDOW_DAYS}`;
  return rows.map((r) => r.day).filter((d) => d > addDays(rows[0].day, -HISTORY_WINDOW_DAYS));
}

/** What in a page's address can name one order, customer or gift card. */
const PRIVATE = /\/(orders|checkouts|account|gift_cards|cart\/c)\/.+$/;
/** Pages as they are kept: private parts cut, an address with an e-mail in it or too long left out, equal ones added up. */
function keptPages(pages: SearchAiDay["pages"]): SearchAiDay["pages"] {
  const by = new Map<string, SearchAiDay["pages"][number]>();
  for (const [url, clicks, impressions] of pages) {
    if (url.length > MAX_PAGE_KEY || /@|%40/.test(url)) continue;
    const page = url.replace(PRIVATE, "/$1/…");
    const had = by.get(page);
    by.set(page, [page, clicks + (had?.[1] ?? 0), impressions + (had?.[2] ?? 0)]);
  }
  return [...by.values()];
}

/** Job handler: one window. See the module comment. */
export async function runAnalyticsDays(payload: unknown, lease: Lease) {
  const p = Payload.parse(payload);
  const source = await prisma.dataSource.findFirst({
    where: { id: p.dataSourceId, workspaceId: p.workspaceId, brandId: p.brandId, kind: "SEARCH_CONSOLE", status: { not: "OFF" }, brand: { status: "ACTIVE" } },
  });
  if (!source) return;
  const now = new Date();
  // Keyed by this job: run twice, it queues one.
  const again = (state: { below?: string; tries?: number; lost?: number }) => enqueue(source, lease.jobId, state, new Date(Date.now() + NEXT_MS));
  const quiet = (why: string) => console.warn("[data] AI days stopped", source.brandId, why);

  const days = await dueDays(source, now, p.below);
  if (!days.length) return;
  if (await syncFirst(source, now)) return void (await again({ below: p.below, tries: p.tries, lost: p.lost }));
  const token = await quietToken(source);
  if (token === null) return quiet("reconnect");

  /** Reads and writes these days; false: Google cut the answer, so nothing is written. */
  const read = async (due: string[]) => {
    const got = await fetchSearchAiDays(token, source.externalId, { from: due[due.length - 1], to: due[0] });
    if (got.cut && due.length > 1) return false;
    await prisma.$transaction(got.days.filter((d) => due.includes(d.day)).map((d) => {
      const key = { brandId: source.brandId, source: SEARCH_AI, accountId: source.externalId, day: dayDate(d.day) };
      const row = { readAt: now, data: { ...d.data, pages: keptPages(d.data.pages) } };
      return prisma.analyticsDay.upsert({ where: { brandId_source_accountId_day: key }, create: { ...key, workspaceId: source.workspaceId, ...row }, update: row });
    }));
    return true;
  };
  const failed = (e: unknown) => e instanceof SearchConsoleError && e.reason === "failed" && !e.refused;

  let { below, lost } = p;
  try {
    if (p.tries < TRIES && (await read(days))) lost = 0;
    else {
      for (const day of days) {
        try {
          await read([day]);
          lost = 0;
        } catch (e) {
          if (!failed(e)) throw e;
          quiet(`${day} failed, left for the next day`);
          below = days[days.length - 1];
          lost++;
        }
      }
    }
  } catch (e) {
    if (failed(e)) return void (await again({ below, tries: p.tries + 1, lost }));
    if (e instanceof SearchConsoleError) return quiet(e.refused ? "refused" : e.reason);
    throw e;
  }
  if (lost >= LOST_MAX) return quiet("no answer");
  if ((await dueDays(source, now, below)).length) await again({ below, lost });
}

/**
 * The AI report from the saved days, or null when there are none in `asked`. It ends on the last saved day that was read
 * SEARCH_LATE_DAYS after it or later: Google was still counting the ones after, and while it can't be read they stay too
 * low, like a fall that never was. (A day with nothing shown needs one day more: it may not have been reported yet.) It goes back to the first missing day, so a hole shortens it rather than making it too low.
 * `firstIncomplete` (firstIncompleteOf): it ends before that day too, for when Google is later than SEARCH_LATE_DAYS.
 */
export async function savedSearchAi(scope: { workspaceId: string; brandId: string }, siteUrl: string, asked: DateRange, firstIncomplete?: string): Promise<SearchAiDto["report"]> {
  const from = asked.from < SEARCH_AI_SINCE ? SEARCH_AI_SINCE : asked.from;
  const rows = await prisma.$queryRaw<{ day: string; total: SearchAiDay["total"]; readAt: Date }[]>`
    SELECT to_char(day, 'YYYY-MM-DD') AS day, data->'total' AS total, "readAt" FROM "AnalyticsDay"
    WHERE "workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId} AND source = ${SEARCH_AI} AND "accountId" = ${siteUrl}
      AND day BETWEEN ${dayDate(from)}::date AND ${dayDate(asked.to)}::date AND day < ${firstIncomplete ?? "infinity"}::date
    ORDER BY day DESC`;
  const last = rows.findIndex((r) => r.readAt >= dayDate(addDays(r.day, SEARCH_LATE_DAYS + (r.total.web[1] > 0 ? 0 : 1))));
  if (last < 0) return null;
  const held = rows.slice(last).filter((r, i) => r.day === addDays(rows[last].day, -i)).reverse();
  const range = { from: held[0].day, to: held[held.length - 1].day };
  const days = { gte: dayDate(range.from), lte: dayDate(range.to) };
  const [lists, all] = await Promise.all([
    prisma.$queryRaw<{ list: string; name: string; clicks: number; impressions: number }[]>`
      SELECT l.list, e->>0 AS name, sum((e->>1)::int)::int AS clicks, sum((e->>2)::int)::int AS impressions
      FROM "AnalyticsDay" a CROSS JOIN (VALUES ('devices'), ('countries'), ('pages')) l(list) CROSS JOIN jsonb_array_elements(a.data->l.list) e
      WHERE a."workspaceId" = ${scope.workspaceId} AND a."brandId" = ${scope.brandId} AND a.source = ${SEARCH_AI} AND a."accountId" = ${siteUrl}
        AND a.day BETWEEN ${days.gte}::date AND ${days.lte}::date
      GROUP BY 1, 2`,
    prisma.searchDay.aggregate({ where: { ...scope, siteUrl, dimension: "SITE", day: days }, _sum: { clicks: true } }),
  ]);
  const listed = (list: string) => lists.filter((r) => r.list === list).map((r) => ({ ...r, keys: [r.name] }));
  const totalOf = (place: keyof SearchAiDay["total"]) => figures(held.map(({ total }) => ({ clicks: total[place]?.[0], impressions: total[place]?.[1] })));
  return {
    ...range,
    totals: totalOf("web"),
    previous: null,
    previousRange: previousRange(range),
    allClicks: all._sum.clicks ?? 0,
    days: held.map(({ day, total: { web } }) => ({ day, ...figures([{ clicks: web[0], impressions: web[1] }]) })),
    pages: mostShown(listed("pages")),
    countries: mostShown(listed("countries"), alpha2),
    devices: mostShown(listed("devices")),
    places: (["web", "webMultimodal", "discover"] as const).map((name) => ({ name, ...totalOf(name) })).filter((p) => p.impressions > 0),
  };
}

/** The Search Console sites a brand has or had, with how many rows of each are saved: what deleteSearchDays would delete. */
export const savedSearchSites = (brandId: string) => prisma.$queryRaw<{ siteUrl: string; aiDays: number; searchRows: number; queryRows: number }[]>`
  SELECT "siteUrl", sum(ai)::int AS "aiDays", sum(search)::int AS "searchRows", sum(query)::int AS "queryRows" FROM (
    SELECT "externalId" AS "siteUrl", 0 AS ai, 0 AS search, 0 AS query FROM "DataSource" WHERE "brandId" = ${brandId} AND kind = 'SEARCH_CONSOLE'
    UNION ALL SELECT "accountId", count(*), 0, 0 FROM "AnalyticsDay" WHERE "brandId" = ${brandId} AND source = ${SEARCH_AI} GROUP BY 1
    UNION ALL SELECT "siteUrl", 0, count(*), 0 FROM "SearchDay" WHERE "brandId" = ${brandId} GROUP BY 1
    UNION ALL SELECT "siteUrl", 0, 0, count(*) FROM "SearchQueryDay" WHERE "brandId" = ${brandId} GROUP BY 1
  ) s GROUP BY 1 ORDER BY 1`;

/**
 * Deletes a brand's saved Search Console and AI days, of one site or all (scripts/delete-search-days.ts), and switches the
 * site off, so choosing it again starts over. Nothing is deleted while a working login still reads one of them ("login":
 * the next daily sync would fill it again) or a job of one is running ("running": it holds its access and would write its
 * days back). In that order: a job that starts once the login is gone writes nothing.
 */
export async function deleteSearchDays(brandId: string, siteUrl?: string) {
  const sources = await prisma.dataSource.findMany({ where: { brandId, kind: "SEARCH_CONSOLE", externalId: siteUrl } });
  const logins = sources.flatMap((s) => (s.status === "OFF" ? [] : (s.connectionId ?? [])));
  if (await prisma.integrationConnection.count({ where: { id: { in: logins }, status: "ACTIVE" } })) return "login";
  // A site switched off counts too: its job may have begun before.
  const running = { type: { startsWith: "data." }, status: "RUNNING" as const, OR: sources.map((s) => ({ payload: { path: ["dataSourceId"], equals: s.id } })) };
  if (await prisma.job.count({ where: running })) return "running";
  return prisma.$transaction(async (tx) => {
    const { count: aiDays } = await tx.analyticsDay.deleteMany({ where: { brandId, source: SEARCH_AI, accountId: siteUrl } });
    const { count: searchRows } = await tx.searchDay.deleteMany({ where: { brandId, siteUrl } });
    const { count: queryRows } = await tx.searchQueryDay.deleteMany({ where: { brandId, siteUrl } });
    await tx.dataSource.updateMany({ where: { id: { in: sources.map((s) => s.id) } }, data: { status: "OFF" } });
    for (const s of sources) await dropPendingBackfill(tx, s.id);
    return { aiDays, searchRows, queryRows };
  }, { timeout: 120_000 });
}
