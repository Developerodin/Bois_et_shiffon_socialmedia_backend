import { call, ProviderError } from "@/server/integrations/providers";
import { GOOGLE_REFUSALS } from "@/server/data/search-console";
import { addDays, previousRange, rangeDays } from "@/server/data/sources";
import { problemOf } from "@/server/services/reconnect-needed";
import type { AccountProblemId, DateRange, SiteAnalytics, SiteFigures, SitePropertyDto, SiteRow, SiteStep } from "@/shared";

/**
 * Google Analytics (GA4) client: Admin API for the list of properties, Data API for one report. Pure: takes an access
 * token, reads live and stores nothing (server/services/site-analytics.ts caches). The token rides in a header and
 * Google's own error text never leaves here: only a fixed reason does.
 *
 * Failure modes (`problem` on the error: the known cause): 401 → "reconnect"; 403 → "permission" (the login lost the property, or the API is off in our Cloud
 * project); 429 → "rate_limited" (a property allows 200,000 tokens a day; one report here spends about 15); anything
 * else, a timeout or a network error → "failed". A report is whole or it is an error, never partly filled.
 * Google leaves out days and steps without data: those are real zeros and are filled in as 0.
 */
const ADMIN = "https://analyticsadmin.googleapis.com/v1beta";
const DATA = "https://analyticsdata.googleapis.com/v1beta";
export const ANALYTICS_SCOPE = "https://www.googleapis.com/auth/analytics.readonly";
/** A property as Google names it; checked before it goes into a URL. */
export const PROPERTY_ID = /^properties\/\d{1,20}$/;
const PROPERTY_PAGES = 10; // ponytail: 10 × 200 accounts; a login with more sees the first 2,000
const TOP = 10;
const STEPS: SiteStep[] = ["view_item", "add_to_cart", "begin_checkout", "purchase"];

export type AnalyticsStop = "reconnect" | "permission" | "rate_limited" | "failed";
export class GoogleAnalyticsError extends Error {
  constructor(readonly reason: AnalyticsStop, readonly problem?: AccountProblemId) {
    super(`Google Analytics ${reason}`);
  }
}

async function google<T>(token: string, url: string, body?: unknown): Promise<T> {
  try {
    return await call<T>(url, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    const status = e instanceof ProviderError ? e.status : undefined;
    const reason: AnalyticsStop = status === 401 ? "reconnect" : status === 403 ? "permission" : status === 429 ? "rate_limited" : "failed";
    console.error("[google-analytics]", reason, status ?? (e instanceof Error ? e.name : "error"));
    // Only a report (it has a body) is about one property; a refused list is no property's.
    const refused = () => GOOGLE_REFUSALS[(e as ProviderError).reason ?? ""] ?? (body ? "google-analytics-access" : undefined);
    throw new GoogleAnalyticsError(reason, reason === "permission" ? refused() : reason !== "failed" ? undefined : (status ?? 0) >= 500 ? "provider-down" : problemOf(e));
  }
}

/** Every property the login can read, with the account it sits under (names repeat across accounts). */
export async function listProperties(token: string): Promise<SitePropertyDto[]> {
  type Page = { accountSummaries?: { displayName?: string; propertySummaries?: { property: string; displayName?: string }[] }[]; nextPageToken?: string };
  const out: SitePropertyDto[] = [];
  let pageToken = "";
  for (let i = 0; i < PROPERTY_PAGES; i++) {
    const page = await google<Page>(token, `${ADMIN}/accountSummaries?${new URLSearchParams({ pageSize: "200", ...(pageToken ? { pageToken } : {}) })}`);
    for (const a of page.accountSummaries ?? [])
      for (const p of a.propertySummaries ?? []) out.push({ id: p.property, name: p.displayName || p.property, account: a.displayName ?? "" });
    pageToken = page.nextPageToken ?? "";
    if (!pageToken) break;
  }
  return out;
}

type Report = { rows?: { dimensionValues?: { value?: string }[]; metricValues?: { value?: string }[] }[]; metadata?: { currencyCode?: string; timeZone?: string } };

const names = (...n: string[]) => n.map((name) => ({ name }));
const SPLIT = ["sessions", "ecommercePurchases", "purchaseRevenue"];
/**
 * Automated visits: a square 1600 x 1600 screen, which no real device has. Checked on a live property 2026-12-23: 241,000
 * visits from March 2025 on, none with a purchase, and the month they came in was back to its usual size without them.
 * ponytail: one known bot's mark, not a detector; another bot needs its own mark here.
 */
const AUTOMATED = { filter: { fieldName: "screenResolution", stringFilter: { matchType: "EXACT", value: "1600x1600" } } };
const PEOPLE = { notExpression: AUTOMATED };
/** Where Google puts a Meta ad's visits when it doesn't know the link's tags. Never its own ads' groups: a campaign there may share a name. */
const META_HIDES_IN = ["Unassigned", "Paid Social", "Paid Other"];
const n = (v: string | undefined) => (v !== undefined && Number.isFinite(Number(v)) ? Number(v) : 0);
const cents = (v: number) => Math.round(v * 100) / 100;

export type LandingRow = { page: string; sessions: number; purchases: number; revenue: number };
/**
 * Visits from Google's unpaid search results and what they earned: in all, and per landing page (a path, no query string;
 * the 10,000 that earned most), amounts unrounded, and the hosts they happened on. The total is its own report, so what the rows leave out can be told.
 */
export async function readGoogleLandings(token: string, property: string, range: DateRange): Promise<{ currency: string; total: Omit<LandingRow, "page">; rows: LandingRow[]; hosts: string[] }> {
  if (!PROPERTY_ID.test(property)) throw new Error("not a Google Analytics property id");
  const is = (fieldName: string, value: string) => ({ filter: { fieldName, stringFilter: { matchType: "EXACT", value } } });
  const common = {
    dateRanges: [{ startDate: range.from, endDate: range.to }], metrics: names(...SPLIT),
    dimensionFilter: { andGroup: { expressions: [is("sessionDefaultChannelGroup", "Organic Search"), is("sessionSource", "google")] } },
  };
  const { reports } = await google<{ reports?: Report[] }>(token, `${DATA}/${property}:batchRunReports`, {
    requests: [common, { ...common, dimensions: names("landingPage"), limit: "10000", orderBys: [{ metric: { metricName: "purchaseRevenue" }, desc: true }, { metric: { metricName: "sessions" }, desc: true }] },
      { ...common, dimensions: names("hostName"), limit: "100", orderBys: [{ metric: { metricName: "sessions" }, desc: true }] }],
  });
  if (reports?.length !== 3) {
    console.error("[google-analytics] a batch came back short");
    throw new GoogleAnalyticsError("failed");
  }
  const values = (row: NonNullable<Report["rows"]>[number] | undefined) => {
    const v = row?.metricValues?.map((m) => m.value) ?? [];
    return { sessions: n(v[0]), purchases: n(v[1]), revenue: n(v[2]) };
  };
  return {
    currency: reports[0].metadata?.currencyCode ?? "EUR",
    total: values(reports[0].rows?.[0]),
    rows: (reports[1].rows ?? []).map((row) => ({ page: row.dimensionValues?.[0]?.value ?? "", ...values(row) })),
    hosts: (reports[2].rows ?? []).map((row) => row.dimensionValues?.[0]?.value ?? "").filter(Boolean),
  };
}

/** Google Analytics takes no earlier day: this kind of property began then. */
const GA4_SINCE = "2015-08-14";
/** The first day the property has a visit (null: none yet) and its zone, in one small report. */
export async function readSiteStart(token: string, property: string): Promise<{ firstDay: string | null; timeZone: string }> {
  if (!PROPERTY_ID.test(property)) throw new Error("not a Google Analytics property id");
  const r = await google<Report>(token, `${DATA}/${property}:runReport`, {
    dateRanges: [{ startDate: GA4_SINCE, endDate: "today" }], dimensions: names("date"), metrics: names("sessions"), limit: "1", orderBys: [{ dimension: { dimensionName: "date" } }],
  });
  const day = r.rows?.[0]?.dimensionValues?.[0]?.value;
  return { firstDay: day ? day.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3") : null, timeZone: r.metadata?.timeZone ?? "" };
}

/**
 * One property's report for the range and the same number of days before it: two batch calls (Google takes 5 reports a
 * batch), without the automated visits. `metaCampaigns`: names of the brand's Meta campaigns; visits whose link carries
 * one are the channel "Meta ads". Without either extra report in Google's answer the figures stand; refused, it is an error like any other.
 */
export async function readSiteAnalytics(token: string, property: string, range: DateRange, now = new Date(), metaCampaigns: string[] = []): Promise<SiteAnalytics> {
  if (!PROPERTY_ID.test(property)) throw new Error("not a Google Analytics property id");
  const before = previousRange(range);
  // The days before a range of several years can start before Google takes any.
  const dates = (r: DateRange) => ({ startDate: r.from < GA4_SINCE ? GA4_SINCE : r.from, endDate: r.to });
  const only = { dateRanges: [dates(range)], dimensionFilter: PEOPLE as object };
  const split = (dimension: string, limit: number) => ({
    ...only, dimensions: names(dimension), metrics: names(...SPLIT), limit: String(limit), orderBys: [{ metric: { metricName: "sessions" }, desc: true }],
  });
  const batch = (requests: unknown[]) => google<{ reports?: Report[] }>(token, `${DATA}/${property}:batchRunReports`, { requests });
  const totalsOf = (r: DateRange) => ({ dateRanges: [dates(r)], dimensionFilter: PEOPLE, metrics: names("activeUsers", "newUsers", "sessions", "engagementRate", "ecommercePurchases", "purchaseRevenue") });
  const [a, b] = await Promise.all([
    batch([totalsOf(range), totalsOf(before), { ...only, dimensions: names("date"), metrics: names(...SPLIT, "engagedSessions"), limit: String(rangeDays(range)) }, split("sessionDefaultChannelGroup", 20),
      ...(metaCampaigns.length ? [{ ...split("sessionDefaultChannelGroup", 20), dimensionFilter: { andGroup: { expressions: [PEOPLE, { filter: { fieldName: "sessionCampaignName", inListFilter: { values: metaCampaigns } } }] } } }] : [])]),
    batch([
      split("landingPage", TOP), split("country", TOP), split("deviceCategory", 5),
      { ...only, dimensions: names("eventName"), metrics: names("totalUsers"), dimensionFilter: { andGroup: { expressions: [PEOPLE, { filter: { fieldName: "eventName", inListFilter: { values: STEPS } } }] } } },
      { ...only, metrics: names("sessions"), dimensionFilter: AUTOMATED },
    ]),
  ]);
  if ((a.reports?.length ?? 0) < 4 || (b.reports?.length ?? 0) < 4) {
    console.error("[google-analytics] a batch came back short");
    throw new GoogleAnalyticsError("failed");
  }
  const [now_, prev, daily, channels, fromMeta] = a.reports!;
  const [pages, countries, devices, steps, automated] = b.reports!;

  const figures = (r: Report): SiteFigures => {
    const v = r.rows?.[0]?.metricValues?.map((m) => m.value) ?? [];
    const sessions = n(v[2]);
    return { users: n(v[0]), newUsers: n(v[1]), sessions, engagementRate: sessions ? n(v[3]) : null, purchases: n(v[4]), revenue: cents(n(v[5])) };
  };
  const key = (row: NonNullable<Report["rows"]>[number]) => row.dimensionValues?.[0]?.value ?? "";
  const values = (row: NonNullable<Report["rows"]>[number]) => {
    const v = row.metricValues?.map((m) => m.value) ?? [];
    return { sessions: n(v[0]), purchases: n(v[1]), revenue: cents(n(v[2])) };
  };
  const rows = (r: Report): SiteRow[] => (r.rows ?? []).map((row) => ({ name: key(row) || "(not set)", ...values(row) }));
  const byDay = new Map((daily.rows ?? []).map((row) => [key(row), { ...values(row), engaged: n(row.metricValues?.[3]?.value) }])); // "20261209"
  const byStep = new Map((steps.rows ?? []).map((row) => [key(row), n(row.metricValues?.[0]?.value)]));

  return {
    currency: now_.metadata?.currencyCode ?? "EUR",
    timeZone: now_.metadata?.timeZone ?? "",
    range,
    previousRange: before,
    totals: figures(now_),
    previous: figures(prev),
    days: Array.from({ length: rangeDays(range) }, (_, i) => addDays(range.from, i)).map((day) => ({ day, ...(byDay.get(day.replaceAll("-", "")) ?? { sessions: 0, engaged: 0, purchases: 0, revenue: 0 }) })),
    channels: withMetaAds(rows(channels), fromMeta ? rows(fromMeta) : []),
    pages: rows(pages),
    countries: rows(countries),
    devices: rows(devices),
    steps: STEPS.map((step) => ({ step, users: byStep.get(step) ?? 0 })),
    leftOut: automated ? n(automated.rows?.[0]?.metricValues?.[0]?.value) : null,
    readAt: now.toISOString(),
  };
}

/** The channels with the visits of `meta` (per channel, those whose link names a Meta campaign) moved to their own row. */
function withMetaAds(channels: SiteRow[], meta: SiteRow[]): SiteRow[] {
  const ads: SiteRow = { name: "Meta ads", sessions: 0, purchases: 0, revenue: 0 };
  const left = channels.map((c) => {
    const m = META_HIDES_IN.includes(c.name) ? meta.find((x) => x.name === c.name) : undefined;
    if (!m) return c;
    ads.sessions += m.sessions;
    ads.purchases! += m.purchases!;
    ads.revenue = cents(ads.revenue! + m.revenue!);
    // Google counts each report on its own, so a part can come out a little over its whole.
    return { ...c, sessions: Math.max(0, c.sessions - m.sessions), purchases: Math.max(0, c.purchases! - m.purchases!), revenue: cents(c.revenue! - m.revenue!) };
  });
  return ads.sessions ? [...left.filter((c) => c.sessions || c.purchases), ads].sort((x, y) => y.sessions - x.sessions) : channels;
}
