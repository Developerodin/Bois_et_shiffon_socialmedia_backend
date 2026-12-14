import { Prisma } from "@prisma/client";
import { GRAPH, readableAdAccount } from "@/server/integrations/providers";
import type { AdsBreakdown, AdsPlace, AdsSlice, AdsStep, AdsTargetingGroup, AgeSpan, DateRange } from "@/shared";
import { mergeGroups, openGroup, placesOf, platformText, type TargetingByCampaign } from "./ads-targeting";
import type { AdWindow, CampaignDay, CampaignRead, CampaignsRead, StopReason } from "./ad-window";

export type { AdDayResult, AdWindow, CampaignDay, CampaignRead, CampaignsRead, StopReason } from "./ad-window";

/**
 * Meta Marketing API insights client. Pure: it takes an access token and an ad account id and returns buffered
 * campaign-day rows; it never writes to the database. The caller replaces each returned day in full (range delete
 * then insert), so a campaign missing from a returned day is gone from that day.
 *
 * Days are the ad account's days (its `timezone_name`), passed and returned as "YYYY-MM-DD" exactly as Meta reports.
 *
 * Rules:
 * - Campaign level, daily grain (`time_increment=1`), read in 7-day chunks with `limit=500`. A chunk is kept only
 *   when every page of it was read; `days` lists every day of every kept chunk (a day with no spend has no campaigns).
 * - Pages are built from the `after` cursor; `paging.next` is never followed (it carries the token). The token rides
 *   in the Authorization header, never in a URL. URLs and Meta's error text are never logged.
 * - Money stays a decimal string exactly as Meta sends it ("12.30"); counts become integers.
 * - `account_currency` on every row must equal the account's currency, or the read stops as "failed".
 *
 * Failure modes (each stops the walk; kept chunks come back with `stoppedReason`):
 * - 190 / 102 / HTTP 401 → "reconnect" (token expired or revoked; expected once the 60-day token runs out).
 * - 4, 17, 32, 613, 80000–80014, HTTP 429, or `x-business-use-case-usage` / `x-ad-account-usage` above
 *   USAGE_STOP_PCT → "rate_limited" (partial window; the next run picks up the rest).
 * - 10, 200–299, HTTP 403 → "permission". An `account_status` readableAdAccount refuses → "permission" too (shown as DISABLED_MESSAGE).
 * - The walk runs at most MAX_MS; past it, the chunks read so far come back with "capped".
 * - Code 1/2 "reduce the amount of data" → the chunk is halved and retried, down to one day; then "failed".
 * - Network, timeout or 5xx is retried RETRIES times, then "failed"; so is anything else (bad JSON, malformed numbers).
 *   A bug (bad arguments) still throws.
 */

/**
 * Which numbers count as a purchase, in one place so the report footnote can quote it.
 * `use_account_attribution_setting=true` makes the API report with each ad set's own attribution setting, which is
 * what Ads Manager shows by default (normally 7-day click, 1-day view). We read the `value` key of the first action
 * type present: `omni_purchase` (Ads Manager's "Purchases" column: website, app and offline), falling back to the pixel's
 * `offsite_conversion.fb_pixel_purchase` for older accounts that report only that.
 * Footnote: "Purchases and purchase value as Meta reports them with each ad set's attribution setting (Ads Manager default)."
 */
export const PURCHASE_ATTRIBUTION = {
  param: "use_account_attribution_setting",
  key: "value",
  actionTypes: ["omni_purchase", "offsite_conversion.fb_pixel_purchase"],
  footnote: "Purchases and purchase value as Meta reports them with each ad set's attribution setting (Ads Manager default).",
} as const;

export const CHUNK_DAYS = 7;
export const PAGE_LIMIT = 500;
/** Stop when any usage header reports a percentage at or above this. */
export const USAGE_STOP_PCT = 75;
const TIMEOUT_MS = 15_000;
const RETRIES = 2;
const MAX_MS = 4 * 60_000;
const FIELDS = "campaign_id,campaign_name,spend,impressions,clicks,actions,action_values,account_currency";

/** Shown instead of the permission message when the account itself is switched off (`disabled: true` on the window). */
export const DISABLED_MESSAGE = "This ad account is disabled in Meta";

/** An ad account's path. Accounts are saved as "act_123"; a bare "123" reads the same one. */
const accountPath = (id: string) => `${GRAPH}/act_${encodeURIComponent(id.replace(/^act_/, ""))}`;

type Action = { action_type?: string; value?: string };
type Row = {
  campaign_id?: string;
  campaign_name?: string;
  spend?: string;
  impressions?: string;
  clicks?: string;
  actions?: Action[];
  action_values?: Action[];
  account_currency?: string;
  date_start?: string;
};
type GraphError = { code?: number; message?: string };
type Answer = { status: number; body: Record<string, unknown> | null; headers: Headers | null };

/** Internal stop signal; the reason is ours, never Meta's text. */
class Stop extends Error {
  constructor(readonly reason: StopReason | "reduce" | "disabled") {
    super(reason);
  }
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function daysBetween(from: string, to: string): string[] {
  if (!DAY.test(from) || !DAY.test(to) || from > to) throw new Error("from/to must be YYYY-MM-DD with from <= to");
  const out: string[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
  return out;
}

function classify(status: number, body: Record<string, unknown> | null): StopReason | "reduce" | null {
  const e = body?.error as GraphError | undefined;
  if (status >= 200 && status < 400 && !e && body) return null;
  const code = e?.code;
  if (status === 401 || code === 190 || code === 102) return "reconnect";
  if (status === 429 || code === 4 || code === 17 || code === 32 || code === 613 || (code !== undefined && code >= 80000 && code <= 80014)) return "rate_limited";
  if ((code === 1 || code === 2) && /reduce the amount of data/i.test(e?.message ?? "")) return "reduce";
  if (code === 10 || (code !== undefined && code >= 200 && code <= 299) || status === 403) return "permission";
  return "failed";
}

/** Highest percentage in the usage headers (business use case: per-type call_count/total_cputime/total_time; ad account: acc_id_util_pct). */
function usagePct(h: Headers | null): number {
  let max = 0;
  const visit = (v: unknown, key = ""): void => {
    if (typeof v === "number" && /call_count|total_cputime|total_time|util_pct/.test(key)) max = Math.max(max, v);
    else if (Array.isArray(v)) v.forEach((x) => visit(x));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) visit(x, k);
  };
  for (const name of ["x-business-use-case-usage", "x-ad-account-usage"]) {
    const raw = h?.get(name);
    if (!raw) continue;
    try {
      visit(JSON.parse(raw));
    } catch {
      // An unreadable header is ignored; the error codes still stop us.
    }
  }
  return max;
}

/** One GET with the token in the header; never throws (network, timeout, bad JSON → status 0). */
async function get(token: string, url: string, timeoutMs = TIMEOUT_MS): Promise<Answer> {
  try {
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null, headers: res.headers };
  } catch {
    return { status: 0, body: null, headers: null };
  }
}

async function graph(token: string, url: string, { retries = RETRIES, timeoutMs = TIMEOUT_MS } = {}): Promise<Answer> {
  let a = await get(token, url, timeoutMs);
  for (let n = 0; n < retries && (a.status === 0 || a.status >= 500) && !(a.body?.error as GraphError | undefined)?.code; n++) a = await get(token, url, timeoutMs);
  const reason = classify(a.status, a.body);
  if (reason) {
    // Only our reason and Meta's numeric code: no URL, no provider text.
    if (reason !== "reduce") console.error("[meta-ads]", reason, a.status, (a.body?.error as GraphError | undefined)?.code ?? null);
    throw new Stop(reason);
  }
  return a;
}

/** Meta's money string, checked with Prisma.Decimal and returned as Meta wrote it ("12.30" stays "12.30"). */
const decimal = (v: string | undefined) => {
  if (v === undefined) return "0";
  let d: Prisma.Decimal;
  try {
    d = new Prisma.Decimal(v);
  } catch {
    throw new Stop("failed");
  }
  if (!d.isFinite() || d.isNegative()) throw new Stop("failed");
  return v;
};
const count = (v: string | undefined) => new Prisma.Decimal(decimal(v)).toDecimalPlaces(0).toNumber();
const purchaseOf = (list: Action[] | undefined) => {
  for (const type of PURCHASE_ATTRIBUTION.actionTypes) {
    const hit = list?.find((a) => a.action_type === type);
    if (hit) return hit[PURCHASE_ATTRIBUTION.key];
  }
  return undefined;
};

/**
 * Walks every page of one Graph list from the `after` cursor (never `paging.next`, which carries the token), handing
 * each page's `data` to `onPage`. Usage at or above USAGE_STOP_PCT with more pages to come stops it as "rate_limited";
 * `busy` says usage was high on the last page. Options: `deadline` (epoch ms) stops it as "capped" before the next
 * page; `requireData` makes a body without a `data` array "failed" instead of an empty page (a list whose
 * completeness marks rows removed must not read a malformed answer as "nothing there"). Insights keep the old
 * empty-page reading. `limit` is the page size (default PAGE_LIMIT). `graph` sets each page's retries and timeout
 * (default: the sync's); with a `deadline` too, each page's timeout is cut to the time left, and a page that times out
 * at the deadline (or a deadline already passed) stops as "capped" (a live read someone waits for).
 */
export async function graphPages<T>(
  token: string,
  url: string,
  params: Record<string, string>,
  onPage: (data: T[]) => void,
  opts: { deadline?: number; requireData?: boolean; limit?: number; graph?: { retries: number; timeoutMs: number } } = {},
): Promise<{ busy: boolean }> {
  let after: string | undefined;
  for (;;) {
    const q = new URLSearchParams({ ...params, limit: String(opts.limit ?? PAGE_LIMIT), ...(after ? { after } : {}) });
    let a: Answer;
    if (opts.graph && opts.deadline !== undefined) {
      const deadline = opts.deadline;
      if (Date.now() >= deadline) throw new Stop("capped");
      try {
        a = await graph(token, `${url}?${q}`, { retries: opts.graph.retries, timeoutMs: Math.min(opts.graph.timeoutMs, deadline - Date.now()) });
      } catch (e) {
        // A timeout cut by the deadline: the read ran out of time, not Meta failing (a small margin for timer jitter).
        if (e instanceof Stop && e.reason === "failed" && Date.now() >= deadline - 20) throw new Stop("capped");
        throw e;
      }
    } else a = await graph(token, `${url}?${q}`, opts.graph);
    const data = a.body?.data;
    if (!Array.isArray(data) && opts.requireData) throw new Stop("failed");
    onPage((Array.isArray(data) ? data : []) as T[]);
    const paging = a.body?.paging as { next?: string; cursors?: { after?: string } } | undefined;
    // A "next" link without an after cursor: we can't walk on, and a list whose completeness marks rows removed must
    // not read it as the last page.
    if (opts.requireData && paging?.next && !paging.cursors?.after) throw new Stop("failed");
    const more = Boolean(paging?.next && paging.cursors?.after);
    const busy = usagePct(a.headers) >= USAGE_STOP_PCT;
    if (busy && more) throw new Stop("rate_limited"); // this list is unfinished: the caller drops it
    if (!more) return { busy };
    if (opts.deadline !== undefined && Date.now() > opts.deadline) throw new Stop("capped");
    after = paging!.cursors!.after;
  }
}

/** Every page of one chunk, buffered. Returns the rows and whether usage asked us to stop after it. */
async function readChunk(token: string, accountId: string, since: string, until: string, currency: string): Promise<{ rows: Row[]; busy: boolean }> {
  const rows: Row[] = [];
  const { busy } = await graphPages<Row>(token, `${accountPath(accountId)}/insights`, {
    level: "campaign",
    time_increment: "1",
    time_range: JSON.stringify({ since, until }),
    fields: FIELDS,
    [PURCHASE_ATTRIBUTION.param]: "true",
  }, (page) => {
    for (const r of page) if (r.account_currency !== currency) throw new Stop("failed");
    rows.push(...page);
  });
  return { rows, busy };
}

/**
 * Spend, impressions, clicks, purchases and purchase value per campaign for each ad-account day in [from, to], all
 * buffered before returning. See the module comment for chunking, stops and halving.
 */
export async function fetchAdWindow(token: string, accountId: string, from: string, to: string): Promise<AdWindow> {
  const all = daysBetween(from, to);
  const out: AdWindow = { days: [], currency: null, timeZone: null };
  const started = Date.now();
  try {
    const acct = (await graph(token, `${accountPath(accountId)}?fields=currency,timezone_name,account_status`)).body!;
    if (typeof acct.currency !== "string" || typeof acct.timezone_name !== "string") throw new Stop("failed");
    out.currency = acct.currency;
    out.timeZone = acct.timezone_name;
    if (!readableAdAccount(acct.account_status)) throw new Stop("disabled");

    let size = CHUNK_DAYS;
    for (let i = 0; i < all.length; ) {
      if (i > 0 && Date.now() - started > MAX_MS) throw new Stop("capped");
      const chunk = all.slice(i, i + size);
      let read: { rows: Row[]; busy: boolean };
      try {
        read = await readChunk(token, accountId, chunk[0], chunk[chunk.length - 1], out.currency);
      } catch (e) {
        if (e instanceof Stop && e.reason === "reduce") {
          if (size === 1) throw new Stop("failed");
          size = Math.ceil(chunk.length / 2);
          continue; // retry the same start, smaller
        }
        throw e;
      }
      const byDay = new Map(chunk.map((day) => [day, [] as CampaignDay[]]));
      for (const r of read.rows) {
        const list = byDay.get(r.date_start ?? "");
        if (!list || !r.campaign_id) throw new Stop("failed");
        list.push({
          campaignId: r.campaign_id,
          name: r.campaign_name ?? "",
          spend: decimal(r.spend),
          impressions: count(r.impressions),
          clicks: count(r.clicks),
          purchases: String(count(purchaseOf(r.actions))),
          purchaseValue: decimal(purchaseOf(r.action_values)),
        });
      }
      out.days.push(...[...byDay].map(([day, campaigns]) => ({ day, campaigns })));
      i += chunk.length;
      if (read.busy && i < all.length) throw new Stop("rate_limited");
      if (read.busy) out.busy = true;
    }
    return out;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    if (e.reason === "disabled") return { ...out, stoppedReason: "permission", disabled: true };
    return { ...out, stoppedReason: e.reason === "reduce" ? "failed" : e.reason };
  }
}

// ---- where the results came from (the Meta report's live sections) -------------------------------------------------

/** Someone waits for this read and their browser stops at 30 s: one longer try, not the sync's three. */
const LIVE = { retries: 0, timeoutMs: 25_000 };

/** A live read that couldn't finish; the reason is ours, never Meta's text. */
export class MetaReadError extends Error {
  constructor(readonly reason: StopReason) {
    super(`Meta Ads ${reason}`);
  }
}

/** Each step's action types, the first one present wins: "omni" counts website, app and shop together, as purchases do. */
const STEP_TYPES: Record<Exclude<AdsStep, "link_click" | "purchase">, readonly string[]> = {
  landing_page_view: ["omni_landing_page_view", "landing_page_view"],
  add_to_cart: ["omni_add_to_cart", "offsite_conversion.fb_pixel_add_to_cart"],
  initiate_checkout: ["omni_initiated_checkout", "offsite_conversion.fb_pixel_initiate_checkout"],
};
type SliceRow = Row & { reach?: string; frequency?: string; inline_link_clicks?: string; publisher_platform?: string; platform_position?: string; age?: string; gender?: string; country?: string };

/**
 * The account's results over a range by placement, age and gender, and country, with the steps to a purchase and how
 * many people it reached: four insights calls, whole or an error. Meta gives purchases with these three breakdowns,
 * not with region or hour. At most PAGE_LIMIT rows each, highest spend first (countries are the longest, about 250).
 */
export async function fetchAdBreakdown(token: string, accountId: string, range: DateRange, now = new Date()): Promise<AdsBreakdown> {
  const read = async (breakdowns?: string) => {
    const q = new URLSearchParams({
      level: "account",
      time_range: JSON.stringify({ since: range.from, until: range.to }),
      fields: `spend,impressions,inline_link_clicks,actions,action_values,account_currency${breakdowns ? "" : ",reach,frequency"}`,
      [PURCHASE_ATTRIBUTION.param]: "true",
      limit: String(PAGE_LIMIT),
      ...(breakdowns ? { breakdowns, sort: "spend_descending" } : {}),
    });
    const a = await graph(token, `${accountPath(accountId)}/insights?${q}`, LIVE);
    if (!Array.isArray(a.body?.data)) throw new Stop("failed");
    return a.body.data as SliceRow[];
  };
  const slice = (r: SliceRow): AdsSlice => ({
    spend: decimal(r.spend), impressions: count(r.impressions), linkClicks: count(r.inline_link_clicks),
    purchases: count(purchaseOf(r.actions)), purchaseValue: decimal(purchaseOf(r.action_values)),
  });
  try {
    const [[all], placements, people, countries] = await Promise.all([read(), read("publisher_platform,platform_position"), read("age,gender"), read("country")]);
    const step = (s: keyof typeof STEP_TYPES) => {
      const type = STEP_TYPES[s].find((t) => all?.actions?.some((x) => x.action_type === t));
      return { step: s, count: count(all?.actions?.find((x) => x.action_type === type)?.value) };
    };
    return {
      currency: all?.account_currency ?? null,
      range,
      reach: all?.reach === undefined ? null : count(all.reach),
      frequency: all?.frequency === undefined ? null : Number(decimal(all.frequency)),
      steps: [
        { step: "link_click", count: count(all?.inline_link_clicks) },
        step("landing_page_view"), step("add_to_cart"), step("initiate_checkout"),
        { step: "purchase", count: count(purchaseOf(all?.actions)) },
      ],
      placements: placements.map((r) => ({ platform: r.publisher_platform ?? "unknown", position: r.platform_position ?? "unknown", ...slice(r) })),
      people: people.map((r) => ({ age: r.age ?? "Unknown", gender: r.gender ?? "unknown", ...slice(r) })),
      countries: countries.map((r) => ({ country: r.country ?? "unknown", ...slice(r) })),
      readAt: now.toISOString(),
    };
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    throw new MetaReadError(e.reason === "reduce" || e.reason === "disabled" ? "failed" : e.reason);
  }
}

/**
 * Campaign list: `act_<id>/campaigns`. With no `effective_status` filter Meta leaves out ARCHIVED and DELETED
 * campaigns ("A request with no filters returns only campaigns that were not archived or deleted"), so an old account
 * doesn't page through its dead ones; a campaign archived since the last read drops out of the answer and is marked
 * REMOVED by the writer. Calls: 1 per 500 campaigns, at most CAMPAIGN_MAX_MS.
 * Ceiling: a few thousand live campaigns per account (CAMPAIGN_MAX_MS of 500-row pages); past it the read stops as
 * "capped" and the old rows stay. Upgrade path: keep the cursor between runs.
 */
const CAMPAIGN_FIELDS = "id,name,effective_status,objective,daily_budget,lifetime_budget,start_time,stop_time";
const CAMPAIGN_MAX_MS = 60_000;
/**
 * Budgets come "at ad account currencies minimum denomination level, such as cents for USD" (Meta's Marketing API
 * "Budgets" page, 2026-12-08). These are the currencies whose offset is 1 on the "Currencies" page; every other
 * currency's is 100. That page states the offset for bids; that it holds for budgets too is inferred, not stated
 * (check against Ads Manager on the first JPY/KRW/HUF… account).
 */
const OFFSET_ONE = new Set(["CLP", "COP", "CRC", "HUF", "ISK", "IDR", "JPY", "KRW", "PYG", "TWD", "VND"]);

type CampaignRow = {
  id?: string;
  name?: string;
  effective_status?: string;
  objective?: string;
  daily_budget?: string;
  lifetime_budget?: string;
  start_time?: string;
  stop_time?: string;
};

/** Meta's budget string (minor units of `currency`, by its offset) → major units; "0" or absent → null. */
function budgetOf(v: string | undefined, currency: string): string | null {
  if (v === undefined || v === "") return null;
  if (!/^\d+$/.test(v)) throw new Stop("failed");
  const d = new Prisma.Decimal(v);
  if (d.isZero()) return null;
  return (OFFSET_ONE.has(currency) ? d : d.dividedBy(100)).toFixed(2);
}

/** "2026-12-01T10:00:00+0100" (Meta's offset has no colon) → Date; absent → null; unreadable → "failed". */
function timeOf(v: string | undefined): Date | null {
  if (!v) return null;
  const d = new Date(v.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  if (Number.isNaN(d.getTime())) throw new Stop("failed");
  return d;
}

/**
 * Meta's effective_status values that mean switched on (campaigns here, ad sets in the targeting read). statusOf fails
 * the campaign read on an unknown value, so a new one never marks live campaigns removed; the targeting reducer reads
 * an unknown ad set status as paused-or-not only, which can't remove anything, so it never fails on one.
 */
export const META_RUNNING: ReadonlySet<string> = new Set(["ACTIVE", "IN_PROCESS", "WITH_ISSUES"]);

/**
 * Meta effective_status → our status. IN_PROCESS and WITH_ISSUES are switched on (META_RUNNING). ARCHIVED and DELETED don't come
 * back without a filter, but map to REMOVED if they do. Anything else is unknown: "failed", so a new value Meta adds
 * never marks live campaigns removed.
 */
function statusOf(v: string | undefined): CampaignRead["status"] {
  if (v !== undefined && META_RUNNING.has(v)) return "ACTIVE";
  switch (v) {
    case "PAUSED":
      return "PAUSED";
    case "ARCHIVED":
    case "DELETED":
      return "REMOVED";
    default:
      throw new Stop("failed");
  }
}

/**
 * Every campaign of the ad account, all pages buffered; `campaigns` is null on any stop (see CampaignsRead).
 * `currency` is the account's (source settings), used for the budget's units. Same call stack and stops as the
 * insights read: graph() + classify(), usage over USAGE_STOP_PCT, the after-cursor pager.
 */
export async function fetchMetaCampaigns(token: string, accountId: string, currency: string): Promise<CampaignsRead> {
  const out: CampaignRead[] = [];
  try {
    await graphPages<CampaignRow>(token, `${accountPath(accountId)}/campaigns`, { fields: CAMPAIGN_FIELDS }, (page) => {
      for (const r of page) {
        if (!r.id || typeof r.effective_status !== "string") throw new Stop("failed");
        const daily = budgetOf(r.daily_budget, currency);
        const lifetime = budgetOf(r.lifetime_budget, currency);
        out.push({
          campaignId: r.id,
          name: r.name ?? "",
          status: statusOf(r.effective_status),
          platformStatus: r.effective_status,
          deliveryStatus: null,
          objective: r.objective ?? null,
          budget: daily ?? lifetime,
          budgetPeriod: daily ? "DAILY" : lifetime ? "LIFETIME" : null,
          budgetShared: false,
          startAt: timeOf(r.start_time),
          endAt: timeOf(r.stop_time),
        });
      }
    }, { deadline: Date.now() + CAMPAIGN_MAX_MS, requireData: true });
    return { campaigns: out };
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    return { campaigns: null, stoppedReason: e.reason === "reduce" || e.reason === "disabled" ? "failed" : e.reason };
  }
}

// ---- who each campaign is shown to (the Ads tab's campaign panel) ---------------------------------------------------

/**
 * Field expansion, so only the targeting parts shown are read (accepted by the live probe, 2026-12-14).
 */
const TARGETING_FIELDS = "id,name,campaign_id,effective_status,targeting{geo_locations,excluded_geo_locations,age_min,age_max,age_range,genders,targeting_automation}";
/**
 * Every ad set status but ARCHIVED and DELETED (owner Q2), passed explicitly: Meta leaves those two out by default
 * anyway, but an explicit list keeps the answer the same if that default changes. The live probe (2026-12-14)
 * confirmed Meta accepts this list, ADSET_PAUSED included.
 */
const ADSET_STATUSES = ["ACTIVE", "PAUSED", "CAMPAIGN_PAUSED", "ADSET_PAUSED", "IN_PROCESS", "WITH_ISSUES", "PENDING_REVIEW", "DISAPPROVED", "PREAPPROVED", "PENDING_BILLING_INFO"];
const TARGETING_PAGE = 100;
/** Each page: no retry (someone waits), at most 15 s, and never past the read's deadline. */
const TARGETING_GRAPH = { retries: 0, timeoutMs: 15_000 };
/** Geo keys whose entries are objects with a `name` (and often a `country`). */
const NAMED_GEO = ["regions", "cities", "zips", "geo_markets", "electoral_districts", "places", "neighborhoods", "subcities", "metro_areas", "large_geo_areas", "medium_geo_areas", "small_geo_areas"];
/** Read and never shown: Meta has meant "living in or recently in" since v18 (owner N1). */
const IGNORED_GEO = new Set(["location_types"]);

type GeoBlock = Record<string, unknown>;
type AdsetRow = {
  name?: string;
  campaign_id?: string;
  effective_status?: string;
  targeting?: {
    geo_locations?: GeoBlock;
    excluded_geo_locations?: GeoBlock;
    age_min?: number;
    age_max?: number;
    age_range?: number[];
    genders?: number[];
    /**
     * The live probe (2026-12-14) found `advantage_audience` on every ad set and `individual_setting.{age, gender, geo}`
     * on some. Meta's docs define neither 0 nor 1 for individual_setting; age and gender at 1 are read as suggestions.
     * `geo` is not read: the Advantage+ audience docs say location constraints are never expanded. Whether
     * individual_setting.age/gender = 0 keeps a limit under advantage_audience 1 is open (the probe can count the values).
     */
    targeting_automation?: { advantage_audience?: number; individual_setting?: { age?: number; gender?: number; geo?: number } };
  };
};

const entries = (v: unknown): unknown[] => (Array.isArray(v) ? v : v ? [v] : []);

/** Meta's places: every documented key named, anything else counted in `other` (never read as "Everywhere"). */
function metaPlaces(geo: GeoBlock | undefined) {
  const list: AdsPlace[] = [];
  let other = 0;
  for (const c of entries(geo?.countries)) {
    if (typeof c === "string" && /^[A-Za-z]{2}$/.test(c)) list.push({ kind: "country", code: c.toUpperCase() });
    else other++;
  }
  for (const key of NAMED_GEO) {
    for (const e of entries(geo?.[key]) as { name?: unknown; country?: unknown; radius?: unknown; distance_unit?: unknown }[]) {
      const name = platformText(e?.name);
      const country = platformText(e?.country);
      const radius = Number(e?.radius);
      // Cities and places carry Meta's reach around them ("Paris +40 km").
      const around = Number.isFinite(radius) && radius > 0 ? { radius: { value: radius, unit: e?.distance_unit === "mile" ? ("mi" as const) : ("km" as const) } } : {};
      if (name) list.push({ kind: "named", name, country: /^[A-Z]{2}$/.test(country) ? country : null, ...around });
      else other++;
    }
  }
  for (const e of entries(geo?.custom_locations) as { radius?: unknown; distance_unit?: unknown; name?: unknown }[]) {
    // The name only: `address_string` can be a street address, so it is never kept.
    const radius = Number(e?.radius);
    if (Number.isFinite(radius) && radius > 0) list.push({ kind: "radius", name: platformText(e?.name) || null, radius, unit: e?.distance_unit === "mile" ? "mi" : "km" });
    else other++;
  }
  for (const g of entries(geo?.country_groups)) {
    if (g === "worldwide") list.push({ kind: "worldwide" });
    else other++; // a region group ("europe"): no name of ours for it
  }
  for (const [key, v] of Object.entries(geo ?? {})) {
    if (key === "countries" || key === "custom_locations" || key === "country_groups" || NAMED_GEO.includes(key) || IGNORED_GEO.has(key)) continue;
    other += entries(v).length;
  }
  return placesOf(list, other);
}

/** Meta's 65 means "65 and over". */
const metaAge = (min: number, max: number | undefined): AgeSpan => [min, max === undefined || max >= 65 ? null : max];
const isAge = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 13 && v <= 65;

/** One ad set as a group: hard limits, and with Advantage+ which of age and gender are only suggestions. */
function adsetGroup(r: AdsetRow): AdsTargetingGroup {
  const t = r.targeting ?? {};
  const auto = t.targeting_automation;
  const range = Array.isArray(t.age_range) && isAge(t.age_range[0]) && isAge(t.age_range[1]) ? metaAge(t.age_range[0], t.age_range[1]) : null;
  let suggested: AdsTargetingGroup["suggested"] = null;
  if (auto) {
    const all = auto.advantage_audience === 1;
    const s = { ages: all || auto.individual_setting?.age === 1, genders: all || auto.individual_setting?.gender === 1 };
    if (s.ages || s.genders) suggested = s;
  } else if (t.age_max === 65 && range) {
    // An answer without targeting_automation: age_max fixed at 65 with a suggested range is Advantage+. The live
    // probe saw the field on every ad set, so this is a fallback only.
    suggested = { ages: true, genders: true };
  }
  const min = isAge(t.age_min) ? t.age_min : undefined;
  const max = isAge(t.age_max) ? t.age_max : undefined;
  // With suggested ages only the minimum age stays a limit.
  const ages: AgeSpan[] | null = suggested?.ages ? [[min ?? 18, null]] : min !== undefined || max !== undefined ? [metaAge(min ?? 18, max)] : null;
  const g = new Set(entries(t.genders));
  const genders: ("women" | "men")[] | null = g.has(1) && !g.has(2) ? ["men"] : g.has(2) && !g.has(1) ? ["women"] : null;
  const status = r.effective_status ?? "";
  return openGroup({
    names: [platformText(r.name)],
    paused: !META_RUNNING.has(status) && status !== "CAMPAIGN_PAUSED",
    places: metaPlaces(t.geo_locations),
    excluded: metaPlaces(t.excluded_geo_locations),
    ages,
    genders,
    suggested,
    suggestedAges: suggested?.ages ? (range ? [range] : null) : null,
  });
}

/**
 * Who each campaign of the ad account is shown to: every ad set that isn't archived or deleted, read with GETs only
 * (a pasted system token may carry write scopes, so this code is the read-only boundary), reduced per campaign,
 * merged and capped (ads-targeting.ts). `deadline` (epoch ms) bounds the whole read. MetaReadError("capped"), which
 * the caller treats as "too large", needs evidence of size: Meta asking to reduce the data, or the deadline after at
 * least one full page. A deadline before any page is "failed" (a slow Meta, not a big account), so it isn't marked.
 * Calls: 1 per 100 ad sets, sharing the account's usage with the sync (stops at USAGE_STOP_PCT).
 */
export async function fetchMetaTargeting(token: string, accountId: string, deadline: number): Promise<TargetingByCampaign> {
  const raw = new Map<string, AdsTargetingGroup[]>();
  let pages = 0;
  try {
    await graphPages<AdsetRow>(token, `${accountPath(accountId)}/adsets`, {
      fields: TARGETING_FIELDS,
      effective_status: JSON.stringify(ADSET_STATUSES),
    }, (page) => {
      for (const r of page) {
        if (typeof r.campaign_id !== "string" || !r.campaign_id) throw new Stop("failed");
        const list = raw.get(r.campaign_id) ?? [];
        list.push(adsetGroup(r));
        raw.set(r.campaign_id, list);
      }
      pages++;
    }, { deadline, requireData: true, limit: TARGETING_PAGE, graph: TARGETING_GRAPH });
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    if (e.reason === "capped" && pages === 0) throw new MetaReadError("failed");
    // "disabled" only comes from the account check of the daily read, never on this path; mapped to a lasting answer
    // (409, no "try again") should that change.
    throw new MetaReadError(e.reason === "reduce" ? "capped" : e.reason === "disabled" ? "permission" : e.reason);
  }
  return Object.fromEntries([...raw].map(([id, groups]) => [id, mergeGroups(groups)]));
}
