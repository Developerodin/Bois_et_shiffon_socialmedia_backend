import { call, ProviderError } from "@/server/integrations/providers";
import type { SyncStop } from "@/server/data/sync-stop";
import { alpha2 } from "@/server/data/iso-country";
import { addDays, monthsBefore, previousRange, SEARCH_LATE_DAYS, zoneToday } from "@/server/data/sources";
import { parseRange, SEARCH_AI_SINCE, SEARCH_BRANDED_SINCE, SEARCH_CONSOLE_ZONE, SEARCH_SOURCE_TYPES, type AccountProblemId, type DateRange, type SearchAiDto, type SearchAiFigures, type SearchAiRow, type SearchSourcesDto } from "@/shared";

/**
 * Search Console API client (webmasters v3). Pure: it takes an access token (from `accessToken(conn)`) and returns
 * buffered rows; it never writes to the database. The caller writes only days with `complete: true`.
 *
 * Days are Google's days (Pacific time), passed and returned as "YYYY-MM-DD" exactly as Google reports them.
 *
 * Failure modes:
 * - 401 or invalid_grant → "reconnect" (token revoked, or the Google app is unverified and refresh tokens die after
 *   7 days in Testing mode). Not retried.
 * - 403 → "permission" (the site was removed from this Google account); the connection itself stays fine.
 * - 429 or a 403 quota/rate error → "rate_limited": stop, return what is complete so far (a partial window).
 * - 5xx, a network error or a timeout → "failed", also keeping the days already complete.
 * - The run passed MAX_MS → "capped", keeping the days already complete.
 * - The last ~2 days are preliminary (`dataState: "all"`), which is why the daily job re-reads 3.
 * - A failed query call (QUERY or QUERY_PAGE) marks only that day's queries incomplete and skips the query calls of
 *   the run's later days (a load-quota error would repeat); SITE and PAGE go on.
 * Request URLs are never logged and the token is scrubbed from any logged provider text (it rides in a header, but
 * Google's error text is not ours to trust).
 */

/*
 * Google's limits and behaviour, read from Google's documentation on 2026-11-26 (not from memory):
 * - https://developers.google.com/webmaster-tools/limits : Search Analytics 1,200 queries per minute per site and per
 *   user, 40,000 per minute and 30,000,000 per day per project. A separate "load" quota, short-term (10-minute chunks)
 *   and long-term (1-day chunks): "Queries are expensive when you group and/or filter by either page or query string.
 *   Queries grouped/filtered by page AND query string are the most expensive", and load grows with the date range,
 *   so every page and query call here asks for one day. Exceeding it returns "quota exceeded"; Google says wait 15
 *   minutes (a rate-limited backfill window is retried an hour later, PARTIAL_RETRY_MS in sources.ts; a daily run is
 *   not retried, and the next day's run re-reads the 3 days). A daily run makes 1 + 3 × 3 = 10 calls, a 30-day window 91.
 * - https://developers.google.com/webmaster-tools/v1/searchanalytics/query : rowLimit 1–25,000 (default 1,000), paging
 *   by startRow, so 500 rows need one request. "Results are sorted by click count, in descending order, unless you
 *   group by date": the top 500 are the 500 most-clicked rows (ties arbitrary), which declines.ts's cap floor relies
 *   on. dataState "all" includes fresh data; "All values after the first_incomplete_date may still change". That is
 *   `metadata.first_incomplete_date`, "the first date for which the data is still being collected and processed", only
 *   with dataState "all", grouped by date, and when the range has such a day (read 2026-12-23). Google's API definition
 *   (searchconsole.googleapis.com/$discovery/rest?version=v1) spells it firstIncompleteDate, so both are read.
 * - https://developers.google.com/webmaster-tools/v1/how-tos/all-your-data : at most 50K rows per day per search type,
 *   sorted by clicks; "Data is typically available after 2-3 days"; grouping by page and/or query "may drop some data".
 * - https://developers.google.com/search/blog/2022/10/performance-data-deep-dive : "the actual anonymized queries are
 *   always omitted from the tables", so query sums sit below the site total.
 * - Not stated anywhere read: whether IDN hosts come back as punycode or Unicode. urlKey (shared/seo-url.ts) folds
 *   both into one key, but reads match stored rows by urlVariants' exact (punycode) spellings, so a page stored with a
 *   Unicode host or a raw non-ASCII path would match no variant (ceiling, named at urlVariants).
 */
const API = "https://www.googleapis.com/webmasters/v3";
export const SEARCH_CONSOLE_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";

/** How far back Google keeps a site's days. */
export const HISTORY_MONTHS = 16;
/** Top pages kept per day, read in one request. Google orders rows by clicks, so this is the top 500 by clicks; page sums sit below the site total. */
export const PAGES_PER_DAY = 500;
const MAX_MS = 4 * 60_000;
/** Longer page URLs are skipped and counted, so the stored key stays bounded. */
export const MAX_PAGE_KEY = 1000;
/** Top queries and top query-page pairs kept per day, one request each (sorted by clicks, as pages). */
export const QUERIES_PER_DAY = 500;
/** Longer query text is skipped and counted. */
export const MAX_QUERY_KEY = 200;
/** UTF-8 bytes of siteUrl + query + page: Postgres refuses a btree entry over ~2,700 bytes and the INCLUDE columns add a little. */
export const MAX_QUERY_ROW_KEY_BYTES = 2_000;

export type StopReason = Exclude<SyncStop, "missing_scope">;

/** Message is the stop itself: the routes word it (search-sync liveSites). */
export class SearchConsoleError extends Error {
  /** `refused`: a 400, Google doesn't accept the request itself, so asking again won't help. */
  constructor(readonly reason: StopReason, readonly problem?: AccountProblemId, readonly refused = false) {
    super(`Search Console ${reason}`);
  }
}

export type Metrics = { clicks: number; impressions: number; positionSum: number };
export type PageMetrics = Metrics & { page: string };
export type QueryMetrics = Metrics & { query: string; page: string };
/**
 * `complete`: SITE and PAGE were read. `queriesComplete`: both query calls were read too (the caller replaces a
 * day's query rows only then). `queries` have page "".
 */
export type SearchDayResult = {
  day: string;
  site: Metrics;
  pages: PageMetrics[];
  skippedPages: number;
  complete: boolean;
  queries: QueryMetrics[];
  queryPages: QueryMetrics[];
  skippedQueries: number;
  queriesComplete: boolean;
};
/**
 * `problem`: the known cause behind `stoppedReason` (REASON_PROBLEMS). `firstIncomplete`: the first day Google is still
 * counting; null: it named none in the window; absent: the site's days weren't read.
 */
export type SearchWindow = { days: SearchDayResult[]; firstIncomplete?: string | null; stoppedReason?: StopReason; problem?: AccountProblemId };

type Row = { keys?: string[]; clicks?: number; impressions?: number; position?: number };
const DAY = /^\d{4}-\d{2}-\d{2}$/;
type Answer = { rows?: Row[]; metadata?: { first_incomplete_date?: string; firstIncompleteDate?: string } };
/** The first day of a by-date answer Google is still counting, or null. */
const incompleteIn = ({ metadata: m }: Answer) => {
  const day = m?.first_incomplete_date ?? m?.firstIncompleteDate;
  return parseRange(day, day, 1)?.from ?? null; // only a real day
};

/** Google's names for a limit answered with 403 (quotaExceeded, userRateLimitExceeded, RATE_LIMIT_EXCEEDED). Never its text: that names the site. */
const LIMITED = /quota|rate_?limit|dailyLimit/i;

function reasonOf(e: ProviderError): StopReason {
  const status = e.status;
  if (status === 401 || /invalid_grant/.test(e.message)) return "reconnect";
  if (status === 429 || (status === 403 && LIMITED.test(e.reason ?? ""))) return "rate_limited";
  if (status === 403) return "permission";
  return "failed";
}

/** Google's name for a 403 any of its APIs can answer, as the cause it means (Google's ErrorInfo). "ours": the API is off in our project. */
export const GOOGLE_REFUSALS: Record<string, AccountProblemId> = { ACCESS_TOKEN_SCOPE_INSUFFICIENT: "google-scope-missing", SERVICE_DISABLED: "ours", accessNotConfigured: "ours" };
/**
 * The same with Search Console's own (webmaster-tools/v1/errors); not yet met on a real sync. "insufficientPermissions"
 * alone can mean the login or the site, so it keeps the general sentence.
 */
const REASON_PROBLEMS: Record<string, AccountProblemId> = { ...GOOGLE_REFUSALS, forbidden: "google-site-access" };
const problemIn = (e: ProviderError, reason: StopReason): AccountProblemId | undefined =>
  reason === "permission" ? REASON_PROBLEMS[e.reason ?? ""] : reason === "failed" && (e.status ?? 0) >= 500 ? "provider-down" : undefined;

/** `refusedIs`: what a 400 (Google doesn't offer this for the site) answers instead of failing. */
async function google<T>(token: string, url: string, body?: unknown, opts: { refusedIs?: T } = {}): Promise<T> {
  try {
    return await call<T>(url, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    // fetch's own failures (network, the 15 s timeout): the error can carry the URL, so only its name is logged.
    if (e instanceof TypeError || (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError"))) {
      console.error("[search-console] failed", e.name);
      throw new SearchConsoleError("failed", "provider-down");
    }
    if (!(e instanceof ProviderError)) throw e;
    const reason = reasonOf(e);
    console.error("[search-console]", reason, e.message.split(token).join("[token]"));
    if (e.status === 400 && opts.refusedIs !== undefined) return opts.refusedIs;
    throw new SearchConsoleError(reason, problemIn(e, reason), e.status === 400);
  }
}

/** Sites this Google account can read, verified ones only. A connection granted without the Search Console scope must reconnect. */
export async function listSites(token: string, grantedScopes: string[]): Promise<{ siteUrl: string; permissionLevel: string }[]> {
  if (!grantedScopes.includes(SEARCH_CONSOLE_SCOPE)) throw new SearchConsoleError("reconnect");
  const r = await google<{ siteEntry?: { siteUrl: string; permissionLevel: string }[] }>(token, `${API}/sites`);
  return (r.siteEntry ?? []).filter((s) => s.permissionLevel !== "siteUnverifiedUser");
}

/** One query over the whole range. */
const rangeAnswer = (token: string, siteUrl: string, range: DateRange, body: object, opts: { refusedIs?: Answer } = {}) =>
  google<Answer>(token, `${API}/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`, { startDate: range.from, endDate: range.to, dataState: "all", ...body }, opts);
/** Its rows. */
const rangeRows = async (...asked: Parameters<typeof rangeAnswer>) => (await rangeAnswer(...asked)).rows ?? [];
/** The same for what Google doesn't offer every site (the branded split, a result type): its 400 counts as no rows. */
const optionalRows = (token: string, siteUrl: string, range: DateRange, body: object) => rangeRows(token, siteUrl, range, body, { refusedIs: {} });

/** The first day of `range` the site was shown in search, or null for none: one ungrouped call, light on the load quota. */
export async function firstSearchDay(token: string, siteUrl: string, range: DateRange): Promise<string | null> {
  const rows = await rangeRows(token, siteUrl, range, { dimensions: ["date"], rowLimit: 1_000 });
  return rows.filter((r) => r.impressions).map((r) => r.keys?.[0] ?? "").filter(Boolean).sort()[0] ?? null;
}

/**
 * Clicks per page, split branded or not by Google, from `range.from`: one call, the 25,000 most clicked page-and-kind
 * pairs. Ceiling: past that a page's less clicked half can be cut, so a page found both ways can count as found one way.
 * Upgrade: read on with startRow.
 */
export async function fetchBrandedPages(token: string, siteUrl: string, range: DateRange): Promise<{ page: string; branded: boolean; clicks: number }[]> {
  const rows = await optionalRows(token, siteUrl, range, { dimensions: ["page", "brandedClassification"], rowLimit: 25_000 });
  return rows.flatMap((r) => {
    const [page, kind] = r.keys ?? [];
    return page && (kind === "BRANDED" || kind === "NON_BRANDED") ? [{ page, branded: kind === "BRANDED", clicks: r.clicks ?? 0 }] : [];
  });
}

/** Rows kept per AI list, and how many Google is asked for: it sorts by clicks, which AI results often have none of, and the lists are by impressions. */
const AI_ROWS = 25;
const AI_ASKED = 5_000;
export const figures = (rows: readonly Row[]): SearchAiFigures => {
  const [clicks, impressions] = [rows.reduce((n, r) => n + (r.clicks ?? 0), 0), rows.reduce((n, r) => n + (r.impressions ?? 0), 0)];
  return { clicks, impressions, ctr: impressions ? clicks / impressions : null };
};

/** The AI_ROWS shown most, of one row a name. */
export const mostShown = (rows: readonly Row[], name: (key: string) => string = (k) => k): SearchAiRow[] =>
  rows.map((r) => ({ name: name(r.keys?.[0] ?? ""), ...figures([r]) })).filter((r) => r.name && r.impressions > 0).sort((a, b) => b.impressions - a.impressions || b.clicks - a.clicks).slice(0, AI_ROWS);

/** [clicks, impressions] */
type Counts = [number, number];
/** One Google day of AI results. A place Google refuses for the site is left out; lists hold Google's own names, with their counts. */
export type SearchAiDay = {
  total: { web: Counts; webMultimodal?: Counts; discover?: Counts };
  devices: [string, ...Counts][];
  countries: [string, ...Counts][];
  pages: [string, ...Counts][];
};
/** The most rows Google gives one call. */
const MAX_ROWS = 25_000;

/**
 * Every day of `range` in Google's AI results, one for one (none: Google has no row, so zeros), in six calls. Pages add up
 * to more than the total (one result can show several): never derive a total from them. Any failure throws, but for a 400 on Lens
 * or Discover.
 * `cut`: a list was as long as Google sends. By date it sends the oldest day first, so the newest days may be missing: read
 * the days one by one. A single day that is cut is all we can get of it.
 */
export async function fetchSearchAiDays(token: string, siteUrl: string, range: DateRange): Promise<{ days: { day: string; data: SearchAiDay }[]; cut: boolean }> {
  const ai = (body: { dimensions: string[]; type?: string }) => rangeRows(token, siteUrl, range, { scope: "generativeAi", rowLimit: MAX_ROWS, ...body });
  const place = (type: string) => ai({ dimensions: ["date"], type }).catch((e: unknown) => {
    if (e instanceof SearchConsoleError && e.refused) return null;
    throw e;
  });
  const [web, devices, countries, pages, webMultimodal, discover] = await Promise.all([
    ai({ dimensions: ["date"] }), ai({ dimensions: ["date", "device"] }), ai({ dimensions: ["date", "country"] }), ai({ dimensions: ["date", "page"] }),
    place("webMultimodal"), place("discover"),
  ]);
  const byDay = (rows: Row[]) => Map.groupBy(rows, (r) => r.keys?.[0]);
  const by = { web: byDay(web), lens: webMultimodal && byDay(webMultimodal), discover: discover && byDay(discover), devices: byDay(devices), countries: byDay(countries), pages: byDay(pages) };
  const counts = (rows: Row[] = []): Counts => [figures(rows).clicks, figures(rows).impressions];
  const list = (rows: Row[] = []) => rows.flatMap((r): [string, ...Counts][] => (r.keys?.[1] ? [[r.keys[1], r.clicks ?? 0, r.impressions ?? 0]] : []));
  return {
    cut: [devices, countries, pages].some((rows) => rows.length >= MAX_ROWS),
    days: daysBetween(range.from, range.to).map((day) => ({
      day,
      data: {
        total: { web: counts(by.web.get(day)), ...(by.lens && { webMultimodal: counts(by.lens.get(day)) }), ...(by.discover && { discover: counts(by.discover.get(day)) }) },
        devices: list(by.devices.get(day)), countries: list(by.countries.get(day)), pages: list(by.pages.get(day)),
      },
    })),
  };
}

/**
 * The site in Google's generative AI results (`scope: "generativeAi"`, read in the query reference and
 * support.google.com/webmasters/answer/16984139 on 2026-12-15): AI Overviews and AI Mode, data from SEARCH_AI_SINCE, no
 * position and no search terms. Seven calls; any failure throws, but for a 400 on one of the two extra places (Lens,
 * Discover), which counts as none: a refused main query must never read as "Google has no AI results".
 * It starts no earlier than the days Google still keeps, whose missing rows would read as 0 too.
 * It ends on the last day Google has finished (searchReportedThrough's rule, on the live answers), so a day still to come
 * isn't a 0 nor a half-counted one a fall, and the period before is as long. The lists wait for that day, so they cover
 * the same ones. No finished day in the range: `days` is empty and nothing is counted.
 */
export async function fetchSearchAi(token: string, siteUrl: string, range: DateRange, today = zoneToday(SEARCH_CONSOLE_ZONE)): Promise<SearchAiDto["report"]> {
  const kept = monthsBefore(today, HISTORY_MONTHS);
  const oldest = kept > SEARCH_AI_SINCE ? kept : SEARCH_AI_SINCE;
  if (range.to < oldest) return null;
  const now = { from: range.from < oldest ? oldest : range.from, to: range.to };
  const before = previousRange(range);
  const compared = before.from >= oldest;
  const byDate = { dimensions: ["date"], rowLimit: 1_000 };
  const answers = await Promise.all([
    rangeAnswer(token, siteUrl, compared ? { from: before.from, to: now.to } : now, { scope: "generativeAi", ...byDate }),
    rangeAnswer(token, siteUrl, now, byDate),
  ]);
  const [dates, all] = answers.map((a) => a.rows ?? []);
  const shown = all.filter((r) => r.impressions).map((r) => r.keys?.[0] ?? "").sort().at(-1) ?? "";
  const settled = addDays(today, -1 - SEARCH_LATE_DAYS);
  // Before the first day either answer is still counting.
  const counting = answers.flatMap((a) => incompleteIn(a) ?? []).sort()[0];
  const through = [shown > settled ? shown : settled, ...(counting ? [addDays(counting, -1)] : [])].sort()[0];
  const some = through >= now.from;
  const counted = { from: now.from, to: some && through < now.to ? through : now.to };
  const prev = previousRange({ from: range.from, to: counted.to });
  const ai = async (body: object) => (some ? rangeRows(token, siteUrl, counted, { scope: "generativeAi", ...body }) : []);
  const place = async (type: string) => (some ? optionalRows(token, siteUrl, counted, { scope: "generativeAi", type }) : []);
  const [pages, countries, devices, lens, discover] = await Promise.all([
    ai({ dimensions: ["page"], rowLimit: AI_ASKED }),
    ai({ dimensions: ["country"], rowLimit: 300 }),
    ai({ dimensions: ["device"] }),
    place("webMultimodal"),
    place("discover"),
  ]);
  const byDay = new Map(dates.map((r) => [r.keys?.[0], r]));
  const finished = (r: Row) => some && (r.keys?.[0] ?? "") <= counted.to;
  const current = dates.filter((r) => (r.keys?.[0] ?? "") >= now.from && finished(r));
  const totals = figures(current);
  return {
    ...counted,
    totals,
    previous: compared && some ? figures(dates.filter((r) => (r.keys?.[0] ?? "") >= prev.from && (r.keys?.[0] ?? "") < now.from)) : null,
    previousRange: prev,
    allClicks: figures(all.filter(finished)).clicks,
    days: !some ? [] : daysBetween(counted.from, counted.to).map((day) => ({ day, ...figures([byDay.get(day) ?? {}]) })),
    pages: mostShown(pages),
    countries: mostShown(countries, alpha2),
    devices: mostShown(devices),
    places: [{ name: "web", ...totals }, { name: "webMultimodal", ...figures(lens) }, { name: "discover", ...figures(discover) }].filter((p) => p.impressions > 0),
  };
}

/**
 * Clicks over the whole range, split branded or not, and from each result type beside the web's (one call each, no page
 * or query grouping, so cheap on Google's load quota). Names and dates read from Google's query reference on 2026-12-15:
 * `brandedClassification` has data from SEARCH_BRANDED_SINCE and only for main properties with enough searches.
 * A 400 is Google not offering that split for this site: it counts as none, and is logged. Any other failure throws, so
 * a half-read answer is never kept.
 * Its answers aren't by day, so they don't say which days Google is still counting: `firstIncomplete` is the last sync's
 * (firstIncompleteOf), and they end the day before it. One left from syncs that stopped cuts no more than the
 * SEARCH_LATE_DAYS Google can be late, as these are read live. No day left: nothing is asked, `to` is before the range.
 */
export async function fetchSearchSources(token: string, siteUrl: string, asked: DateRange, today = zoneToday(SEARCH_CONSOLE_ZONE), firstIncomplete?: string): Promise<Omit<SearchSourcesDto, "hasSite">> {
  const finished = firstIncomplete && [addDays(firstIncomplete, -1), addDays(today, -1 - SEARCH_LATE_DAYS)].sort()[1];
  const cut = finished && finished < asked.to ? { to: finished } : {};
  const range = { ...asked, ...cut };
  if (range.to < range.from) return { branded: null, sources: [], ...cut };
  const rows = (from: string, body: object) => optionalRows(token, siteUrl, { from, to: range.to }, body);
  const from = range.from < SEARCH_BRANDED_SINCE ? SEARCH_BRANDED_SINCE : range.from;
  const [split, ...types] = await Promise.all([
    from > range.to ? [] : rows(from, { dimensions: ["brandedClassification"] }),
    ...SEARCH_SOURCE_TYPES.map(async (type) => ({ type, clicks: (await rows(range.from, { type }))[0]?.clicks ?? 0 })),
  ]);
  const of = (key: string) => split.find((r) => r.keys?.[0] === key)?.clicks ?? 0;
  const branded = { branded: of("BRANDED"), nonBranded: of("NON_BRANDED"), from };
  const kept = monthsBefore(today, HISTORY_MONTHS);
  return {
    branded: branded.branded + branded.nonBranded ? branded : null,
    sources: types.filter((t) => t.clicks > 0).sort((a, b) => b.clicks - a.clicks),
    ...(range.from < kept && kept <= range.to && { from: kept }),
    ...cut,
  };
}

const metrics = (r: Row): Metrics => {
  const impressions = r.impressions ?? 0;
  return { clicks: r.clicks ?? 0, impressions, positionSum: (r.position ?? 0) * impressions };
};

function daysBetween(from: string, to: string): string[] {
  if (!DAY.test(from) || !DAY.test(to) || from > to) throw new Error("from/to must be YYYY-MM-DD with from <= to");
  const out: string[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
  return out;
}

/**
 * Site totals and top pages for each Google day in [from, to], all buffered before returning. SITE comes from one
 * windowed call (`dimensions: ["date"]`); PAGE is one request per day (top PAGES_PER_DAY). A day is `complete` only
 * when the SITE call and its PAGE request succeeded. On the first failure, or once the run passes MAX_MS, the walk
 * stops: the failing day and all later days come back incomplete, with `stoppedReason`. A bug still throws.
 * `history` (search-history.ts): walks newest to oldest, asks no queries for days before `queriesFrom`, and a failed query
 * call stops the walk with its day incomplete, as no later run comes back for it. With `queriesOnly` SITE and PAGE aren't asked.
 */
export async function fetchSearchWindow(token: string, siteUrl: string, from: string, to: string, history?: { queriesFrom: string; queriesOnly?: boolean }): Promise<SearchWindow> {
  const days = daysBetween(from, to);
  const url = `${API}/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;
  const empty = (day: string): SearchDayResult => ({
    day,
    site: { clicks: 0, impressions: 0, positionSum: 0 },
    pages: [],
    skippedPages: 0,
    complete: false,
    queries: [],
    queryPages: [],
    skippedQueries: 0,
    queriesComplete: false,
  });
  const result = days.map(empty);
  let firstIncomplete: string | null | undefined;
  const started = Date.now();
  let queriesOn = true;
  const bytes = (s: string) => new TextEncoder().encode(s).length;
  const queryRows = async (day: string, dimensions: string[], out: QueryMetrics[]) => {
    let skipped = 0;
    const r = await google<{ rows?: Row[] }>(token, url, { startDate: day, endDate: day, dimensions, dataState: "all", rowLimit: QUERIES_PER_DAY });
    for (const row of r.rows ?? []) {
      const query = row.keys?.[0] ?? "";
      const page = dimensions.length > 1 ? (row.keys?.[1] ?? "") : "";
      const bad = !query || query.length > MAX_QUERY_KEY || (dimensions.length > 1 && (!page || page.length > MAX_PAGE_KEY));
      if (bad || bytes(siteUrl + query + page) > MAX_QUERY_ROW_KEY_BYTES) skipped++;
      else out.push({ query, page, ...metrics(row) });
    }
    return skipped;
  };

  try {
    const site = history?.queriesOnly ? {} : await google<Answer>(token, url, { startDate: from, endDate: to, dimensions: ["date"], dataState: "all", rowLimit: days.length });
    if (!history?.queriesOnly) firstIncomplete = incompleteIn(site);
    // A day Google has no row for had no impressions: it stays zero.
    const byDay = new Map((site.rows ?? []).map((r) => [r.keys?.[0], metrics(r)]));
    for (const d of result) d.site = byDay.get(d.day) ?? d.site;

    for (const d of history ? [...result].reverse() : result) {
      if (Date.now() - started > MAX_MS) return { days: result, firstIncomplete, stoppedReason: "capped" };
      const pages: PageMetrics[] = [];
      let skipped = 0;
      const r = history?.queriesOnly ? {} : await google<{ rows?: Row[] }>(token, url, { startDate: d.day, endDate: d.day, dimensions: ["page"], dataState: "all", rowLimit: PAGES_PER_DAY });
      for (const row of r.rows ?? []) {
        const page = row.keys?.[0] ?? "";
        if (!page || page.length > MAX_PAGE_KEY) skipped++;
        else pages.push({ page, ...metrics(row) });
      }
      d.pages = pages;
      d.skippedPages = skipped;
      d.complete = true;
      if (!queriesOn || (history && d.day < history.queriesFrom)) continue;
      try {
        const queries: QueryMetrics[] = [];
        const queryPages: QueryMetrics[] = [];
        const skippedQueries = (await queryRows(d.day, ["query"], queries)) + (await queryRows(d.day, ["query", "page"], queryPages));
        Object.assign(d, { queries, queryPages, skippedQueries, queriesComplete: true });
      } catch (e) {
        if (history) d.complete = false;
        if (history || !(e instanceof SearchConsoleError)) throw e;
        queriesOn = false; // this day's and later days' queries stay incomplete; their SITE and PAGE rows still count
      }
    }
    return { days: result, firstIncomplete };
  } catch (e) {
    if (!(e instanceof SearchConsoleError)) throw e;
    return { days: result, firstIncomplete, stoppedReason: e.reason, ...(e.problem && { problem: e.problem }) };
  }
}
