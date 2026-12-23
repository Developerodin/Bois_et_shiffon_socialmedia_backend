import {
  SEARCH_CONSOLE_ZONE, SEARCH_PAGE_SORTS, SEARCH_PAGES_LIMIT, SEARCH_QUERIES_LIMIT, urlVariants, type DateRange, type SearchMetrics, type SearchPageSort,
  type SearchPagesDto, type SearchQueriesDto, type SearchSummaryDto,
} from "@/shared";
import { prisma } from "@/server/db/prisma";
import { dayOf, endingBy, firstIncompleteOf, historyOf, previousRange, searchReportedThrough } from "@/server/data/sources";
import { sameSite } from "@/server/research/crawl";

/**
 * Search Console reads for the Performance page: only SearchDay, never Google. Every query is scoped to the brand and
 * to its chosen site (the source that isn't OFF), so another brand's rows or a previously chosen site never show.
 */

type Sums = { clicks: number | null; impressions: number | null; positionSum: number | null };
export function metrics(s: Sums): SearchMetrics {
  const clicks = s.clicks ?? 0;
  const impressions = s.impressions ?? 0;
  return { clicks, impressions, ctr: impressions ? clicks / impressions : null, position: impressions ? (s.positionSum ?? 0) / impressions : null };
}

const asDate = (day: string) => new Date(`${day}T00:00:00Z`);
type Scope = { workspaceId: string; brandId: string };
const SUM = { clicks: true, impressions: true, positionSum: true } as const;

/** The brand's chosen Search Console source (the one that isn't OFF): its site, the last day it holds, the first one Google was still counting and whether all Google's older days are read, or null. */
export async function chosenSource(scope: Scope): Promise<{ siteUrl: string; syncedThrough: string | null; firstIncomplete?: string; historyRead: boolean } | null> {
  const source = await prisma.dataSource.findFirst({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "SEARCH_CONSOLE", status: { not: "OFF" } },
    select: { externalId: true, syncedThrough: true, settings: true },
  });
  return source ? { siteUrl: source.externalId, syncedThrough: source.syncedThrough?.toISOString().slice(0, 10) ?? null, firstIncomplete: firstIncompleteOf(source.settings), historyRead: !!historyOf(source.settings)?.doneAt } : null;
}

/**
 * The first day from which every SITE day up to the synced one is stored (null: nothing stored yet): a previous period
 * starting earlier would compare against missing days. Not simply the oldest row: a site chosen again after a while
 * holds its old days, then a gap until the history read (search-history.ts) fills it.
 */
export async function siteDataFrom(scope: Scope, siteUrl: string): Promise<string | null> {
  const [first] = await prisma.$queryRaw<{ day: string }[]>`
    SELECT to_char(d.day, 'YYYY-MM-DD') AS day FROM "SearchDay" d
    WHERE d."brandId" = ${scope.brandId} AND d."siteUrl" = ${siteUrl} AND d.dimension = 'SITE'
      AND d.day <= COALESCE((SELECT "syncedThrough" FROM "DataSource" WHERE "workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId} AND kind = 'SEARCH_CONSOLE' AND "externalId" = ${siteUrl}), 'infinity'::date)
      AND NOT EXISTS (SELECT 1 FROM "SearchDay" p WHERE p."brandId" = d."brandId" AND p."siteUrl" = d."siteUrl" AND p.dimension = 'SITE' AND p.day = d.day - 1)
    ORDER BY d.day DESC LIMIT 1`;
  return first?.day ?? null;
}

/** `range` without the days before `dataFrom` or after `through`: the lists add up the same days as the totals. Ends before it starts when none is left. */
export const coveredRange = (range: DateRange, dataFrom: string | null, through: string | null): DateRange => ({
  from: dataFrom && dataFrom > range.from ? dataFrom : range.from,
  to: through && through < range.to ? through : range.to,
});

const throughOf = (scope: Scope, source: NonNullable<Awaited<ReturnType<typeof chosenSource>>>) =>
  searchReportedThrough(scope.brandId, source.siteUrl, source.syncedThrough, source.firstIncomplete);

/** The last day Google has finished for the brand's chosen site; null with no site or before its first sync. */
export async function searchThrough(scope: Scope): Promise<string | null> {
  const source = await chosenSource(scope);
  return source && throughOf(scope, source);
}

/** The brand's chosen site (its source that isn't OFF), or null. */
export async function chosenSite(scope: Scope) {
  return (await chosenSource(scope))?.siteUrl ?? null;
}
// No workspaceId filter: the brand is already the route's (scoped with its workspace by chosenSite), and the
// (brandId, siteUrl, dimension, day) INCLUDE index then answers index-only.
const rowsOf = (scope: Scope, siteUrl: string, r: DateRange, dimension: "SITE" | "PAGE") =>
  ({ brandId: scope.brandId, siteUrl, dimension, day: { gte: asDate(r.from), lte: asDate(r.to) } });

/** `manage` (integrations.manage): only they see the site's URL; everyone else gets `hasSite`. */
export async function searchSummary(scope: Scope, asked: DateRange, opts: { manage: boolean }): Promise<SearchSummaryDto> {
  const source = await chosenSource(scope);
  const through = source && (await throughOf(scope, source));
  const range = endingBy(asked, through);
  const prev = previousRange(range);
  const base = { daysIn: SEARCH_CONSOLE_ZONE, range, previousRange: prev } as const;
  if (!source) {
    const zero = metrics({ clicks: 0, impressions: 0, positionSum: 0 });
    return { hasSite: false, ...(opts.manage ? { siteUrl: null } : {}), ...base, totals: zero, previous: zero, days: [], dataFrom: null, historyRead: false, previousCovered: false };
  }
  const { siteUrl, historyRead } = source;
  const [previous, stored, dataFrom] = await Promise.all([
    prisma.searchDay.aggregate({ where: rowsOf(scope, siteUrl, prev, "SITE"), _sum: SUM }),
    prisma.searchDay.findMany({ where: rowsOf(scope, siteUrl, range, "SITE"), orderBy: { day: "asc" }, select: { day: true, clicks: true, impressions: true, positionSum: true } }),
    siteDataFrom(scope, siteUrl),
  ]);
  // Days left from before a gap are out: the totals are then of the days from `dataFrom` on, as the page says.
  const days = stored.filter((d) => (!dataFrom || d.day >= asDate(dataFrom)) && (!through || d.day <= asDate(through)));
  // The range's totals are the sum of its days (one row a day), so they never disagree with the chart.
  const sum = days.reduce((t, d) => ({ clicks: t.clicks + d.clicks, impressions: t.impressions + d.impressions, positionSum: t.positionSum + d.positionSum }), { clicks: 0, impressions: 0, positionSum: 0 });
  return {
    hasSite: true,
    ...(opts.manage ? { siteUrl } : {}),
    ...base,
    totals: metrics(sum),
    previous: metrics(previous._sum),
    days: days.map((d) => ({ day: d.day.toISOString().slice(0, 10), ...metrics(d) })),
    dataFrom,
    historyRead,
    previousCovered: !!dataFrom && dataFrom <= prev.from && !(through && through < range.from),
  };
}

// The cursor is the offset, tagged with its list ("" for pages, "q-" for queries) and its sort, so a cursor from
// another list or sort is refused.
const encodeCursor = (tag: string, sort: SearchPageSort, offset: number) => Buffer.from(`${tag}${sort}:${offset}`).toString("base64url");
function decodeCursor(cursor: string, tag: string, sort: SearchPageSort): number | null {
  const m = /^([a-z-]+):(\d{1,6})$/.exec(Buffer.from(cursor, "base64url").toString());
  return m && m[1] === tag + sort ? Number(m[2]) : null;
}

/**
 * `?sort&cursor` → { sort, offset }, or null for an unknown sort or a cursor that isn't this list's and sort's.
 * `tag`: "" for pages (the default), QUERY_CURSOR for queries.
 */
export function parsePagesQuery(params: URLSearchParams, tag = ""): { sort: SearchPageSort; offset: number } | null {
  const sort = (params.get("sort") ?? "clicks") as SearchPageSort;
  if (!SEARCH_PAGE_SORTS.includes(sort)) return null;
  const cursor = params.get("cursor");
  if (!cursor) return { sort, offset: 0 };
  const offset = decodeCursor(cursor, tag, sort);
  return offset === null ? null : { sort, offset };
}
export const QUERY_CURSOR = "q-";

/**
 * Pages summed over the range, by the sort, SEARCH_PAGES_LIMIT a call.
 * ponytail: grouped per request with an offset over 500 pages a day (183k index-only rows a year; the chat runs three such reads at once). Precompute per
 * sync if it gets slow.
 */
export async function searchPages(scope: Scope, range: DateRange, q: { sort: SearchPageSort; offset: number }): Promise<SearchPagesDto> {
  const source = await chosenSource(scope);
  if (!source) return { pages: [], nextCursor: null };
  const { siteUrl } = source;
  const covered = coveredRange(range, ...(await Promise.all([siteDataFrom(scope, siteUrl), throughOf(scope, source)])));
  const rows = await prisma.searchDay.groupBy({
    by: ["page"],
    where: rowsOf(scope, siteUrl, covered, "PAGE"),
    _sum: SUM,
    orderBy: [{ _sum: { [q.sort]: "desc" } }, { page: "asc" }],
    skip: q.offset,
    take: SEARCH_PAGES_LIMIT + 1,
  });
  const more = rows.length > SEARCH_PAGES_LIMIT;
  return {
    pages: rows.slice(0, SEARCH_PAGES_LIMIT).map((p) => ({ page: p.page, ...metrics(p._sum) })),
    nextCursor: more ? encodeCursor("", q.sort, q.offset + SEARCH_PAGES_LIMIT) : null,
  };
}

/**
 * True when `url` is an http(s) URL on the brand's website or its chosen Search Console site (www ignored; a
 * `sc-domain:` property counts by its domain). Reads that take a page from the caller check this first, so a crafted
 * URL can't reach another site's rows.
 */
export async function pageOnBrandSite(scope: Scope, url: string): Promise<boolean> {
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    host = u.hostname;
  } catch {
    return false;
  }
  const [profile, site] = await Promise.all([
    prisma.brandProfile.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { websiteUrl: true } }),
    chosenSite(scope),
  ]);
  const hosts: string[] = [];
  for (const raw of [profile?.websiteUrl, site]) {
    if (!raw) continue;
    if (raw.startsWith("sc-domain:")) hosts.push(raw.slice("sc-domain:".length).toLowerCase());
    else {
      try {
        hosts.push(new URL(raw).hostname);
      } catch {
        // an unparsable stored URL names no host
      }
    }
  }
  return hosts.some((h) => sameSite(h, host));
}

const ratio = (part: number, whole: number | null) => (whole ? part / whole : null);

/**
 * Queries summed over the range, by the sort, SEARCH_QUERIES_LIMIT a call; with `page`, the QUERY_PAGE rows whose
 * page is one of its stored spellings (urlVariants). The caller checks the page is on the brand's site first.
 * Coverage divides by the site's SITE rows (or the page's PAGE rows) over the days that have query rows, so days
 * before queries were synced don't count against it.
 * ponytail: grouped per request with an offset over 500 rows a day (183k a year), as searchPages.
 */
export async function searchQueries(scope: Scope, range: DateRange, q: { sort: SearchPageSort; offset: number; page?: string }): Promise<SearchQueriesDto> {
  const none = { queries: [], nextCursor: null, coverage: { clicks: null, impressions: null }, since: null };
  const source = await chosenSource(scope);
  if (!source) return none;
  const { siteUrl } = source;
  const pages = q.page ? urlVariants(q.page) : null;
  if (pages && !pages.length) return none;
  const [dataFrom, through] = await Promise.all([siteDataFrom(scope, siteUrl), throughOf(scope, source)]);
  const covered = coveredRange(range, dataFrom, through);
  const days = { gte: asDate(covered.from), lte: asDate(covered.to) };
  const where = { brandId: scope.brandId, siteUrl, day: days, ...(pages ? { dimension: "QUERY_PAGE" as const, page: { in: pages } } : { dimension: "QUERY" as const }) };
  const [rows, first, queryDays] = await Promise.all([
    prisma.searchQueryDay.groupBy({ by: ["query"], where, _sum: SUM, orderBy: [{ _sum: { [q.sort]: "desc" } }, { query: "asc" }], skip: q.offset, take: SEARCH_QUERIES_LIMIT + 1 }),
    prisma.searchQueryDay.findFirst({ where: { brandId: scope.brandId, siteUrl, dimension: "QUERY" }, orderBy: { day: "asc" }, select: { day: true } }),
    prisma.searchQueryDay.groupBy({ by: ["day"], where: { brandId: scope.brandId, siteUrl, day: days, dimension: "QUERY" } }),
  ]);
  const since = first ? dayOf(first.day) : null;
  const inDays = { in: queryDays.map((d) => d.day) };
  const [part, whole] = await Promise.all([
    prisma.searchQueryDay.aggregate({ where: { ...where, day: inDays }, _sum: SUM }),
    prisma.searchDay.aggregate({ where: { brandId: scope.brandId, siteUrl, day: inDays, ...(pages ? { dimension: "PAGE" as const, page: { in: pages } } : { dimension: "SITE" as const }) }, _sum: SUM }),
  ]);
  const more = rows.length > SEARCH_QUERIES_LIMIT;
  return {
    queries: rows.slice(0, SEARCH_QUERIES_LIMIT).map((r) => ({ query: r.query, ...metrics(r._sum) })),
    nextCursor: more ? encodeCursor(QUERY_CURSOR, q.sort, q.offset + SEARCH_QUERIES_LIMIT) : null,
    coverage: { clicks: ratio(part._sum.clicks ?? 0, whole._sum.clicks), impressions: ratio(part._sum.impressions ?? 0, whole._sum.impressions) },
    // Rows from before a gap in the days (a site chosen again) don't count as covered.
    since: since && dataFrom && dataFrom > since ? dataFrom : since,
  };
}
