import { Prisma } from "@prisma/client";
import { form, GRAPH, readableAdAccount } from "@/server/integrations/providers";
import { loginProblem } from "@/server/services/reconnect-needed";
import { META_APP_INACTIVE } from "@/shared/publish-refusal";
import { AD_CREATIVES_SHOWN, type AccountProblemId, type AdCreative } from "@/shared";
import type { AdsBreakdown, AdsPlace, AdsReach, AdsSlice, AdsStep, AdsTargetingGroup, AgeSpan, DateRange } from "@/shared";
import { mergeGroups, openGroup, placesOf, platformText, type TargetingByCampaign } from "./ads-targeting";
import type { AdSetDay, AdWindow, CampaignDay, CampaignRead, CampaignsRead, StopReason } from "./ad-window";
import { zoneToday } from "./sources";

export type { AdDayResult, AdSetDay, AdWindow, CampaignDay, CampaignRead, CampaignsRead, StopReason } from "./ad-window";

/**
 * Meta Marketing API insights client. Pure: it takes an access token and an ad account id and returns buffered
 * campaign-day rows; it never writes to the database. The caller replaces each returned day in full (range delete
 * then insert), so a campaign missing from a returned day is gone from that day.
 *
 * Days are the ad account's days (its `timezone_name`), passed and returned as "YYYY-MM-DD" exactly as Meta reports.
 *
 * Rules:
 * - Campaign and ad set level, daily grain (`time_increment=1`), read in 7-day chunks with `limit=500`: two reads per
 *   chunk through one readChunk, never one summed ad-set read (Meta leaves deleted ad sets out of `level=adset`
 *   without a filter while the campaign level counts all of a campaign's children, so a sum would change campaign
 *   spend). A chunk is kept only when every page of both levels was read; `days` lists every day of every kept chunk
 *   (a day with no spend has no campaigns).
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
 * - Code 1/2 "reduce the amount of data", or 100 with subcode 1487534 (too much data per call) → the chunk is halved
 *   and retried, down to one day; then "failed".
 * - Ad set rows: `adset_id` and `campaign_id` must be Meta's digits and the row's day inside the chunk, or "failed".
 * - Network, timeout or 5xx is retried RETRIES times, then "failed"; so is anything else (bad JSON, malformed numbers).
 * - Beside the stop, `problem` names the cause when Meta's code or the account's status does (problemIn, STATUS_PROBLEMS).
 *   Meta blocking our app is `fault` too: ours, not the account's.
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
/** Meta keeps attributing purchases to a day for this many days after it (the daily run re-reads them). */
export const META_ATTRIBUTION_DAYS = 7;
export const PAGE_LIMIT = 500;
/** Stop when any usage header reports a percentage at or above this. */
export const USAGE_STOP_PCT = 75;
const TIMEOUT_MS = 15_000;
const RETRIES = 2;
const MAX_MS = 4 * 60_000;
const FIELDS = "campaign_id,campaign_name,spend,impressions,clicks,actions,action_values,account_currency";
const ADSET_FIELDS = "campaign_id,adset_id,adset_name,spend,impressions,clicks,actions,action_values,account_currency";
/** Meta's ids are digit strings; anything else in an id we key a map or a row by stops the read (S-L2). */
const META_ID = /^\d{1,30}$/;
/**
 * Every effective_status of each level, ARCHIVED and DELETED included: every insights read asks with these, so the money
 * an archived or deleted campaign spent stays in the totals (Meta leaves them out by default, Ads Manager doesn't).
 */
const ALL_STATUSES = {
  campaign: ["ACTIVE", "PAUSED", "DELETED", "ARCHIVED", "IN_PROCESS", "WITH_ISSUES"],
  adset: ["ACTIVE", "PAUSED", "DELETED", "ARCHIVED", "CAMPAIGN_PAUSED", "IN_PROCESS", "WITH_ISSUES"],
} as const;

/** Shown instead of the permission message when the account itself is switched off (`disabled: true` on the window). */
export const DISABLED_MESSAGE = "This ad account is disabled in Meta";

/** An ad account's path. Accounts are saved as "act_123"; a bare "123" reads the same one. */
const accountPath = (id: string) => `${GRAPH}/act_${encodeURIComponent(id.replace(/^act_/, ""))}`;

type Action = { action_type?: string; value?: string };
type Row = {
  campaign_id?: string;
  adset_id?: string;
  adset_name?: string;
  campaign_name?: string;
  spend?: string;
  impressions?: string;
  clicks?: string;
  actions?: Action[];
  action_values?: Action[];
  account_currency?: string;
  date_start?: string;
};
type GraphError = { code?: number; error_subcode?: number; message?: string };
type Answer = { status: number; body: Record<string, unknown> | null; headers: Headers | null };

/** Internal stop signal; the reason is ours, never Meta's text. */
class Stop extends Error {
  constructor(readonly reason: StopReason | "reduce" | "disabled", readonly problem?: AccountProblemId, readonly refusedDates?: true) {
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
  // Whatever the code, 190 included: our app is paused, not this login's access (problemIn: "ours").
  if (META_APP_INACTIVE.test(String(e?.message ?? ""))) return "failed";
  if (status === 401 || code === 190 || code === 102) return "reconnect";
  if (status === 429 || code === 4 || code === 17 || code === 32 || code === 613 || (code !== undefined && code >= 80000 && code <= 80014)) return "rate_limited";
  if ((code === 1 || code === 2) && /reduce the amount of data/i.test(e?.message ?? "")) return "reduce";
  // "Too much data per call" (100/1487534): the same answer, halve the chunk (else the whole window would fail).
  if (code === 100 && e?.error_subcode === 1487534) return "reduce";
  if (code === 10 || (code !== undefined && code >= 200 && code <= 299) || status === 403) return "permission";
  return "failed";
}

/**
 * Meta refusing our app rather than this account. From Meta's docs (graph-api/guides/error-handling, marketing-api/
 * error-reference), not yet met on a real sync: 200 with subcodes 5258001 to 5258009. "App not active" has been. Not 368:
 * a policy block Meta says to wait out, and it doesn't say it is the app's.
 */
export function metaAppBlocked(body: unknown): boolean {
  const e = (body as { error?: GraphError } | null)?.error;
  return (e?.code === 200 && e.error_subcode !== undefined && e.error_subcode >= 5258001 && e.error_subcode <= 5258009)
    || META_APP_INACTIVE.test(String(e?.message ?? ""));
}

/**
 * The cause a refused call's code names, beside classify's stop (a refused login's is for the connection); undefined for a code we don't know. From Meta's docs, not
 * yet met on a real sync: 100/33, 100/3191001 and 341.
 */
function problemIn(status: number, body: Record<string, unknown> | null, reason: StopReason): AccountProblemId | undefined {
  if (reason === "reconnect") return loginProblem("META_ADS", body?.error);
  if (reason !== "permission" && reason !== "failed") return undefined;
  const e = body?.error as GraphError | undefined;
  if (metaAppBlocked(body)) return "ours";
  if (e?.code === 100 && (e.error_subcode === 33 || e.error_subcode === 3191001)) return "meta-account-access";
  if (e?.code === 341) return "provider-busy";
  if (reason === "permission") return "meta-permission";
  return status === 0 || status >= 500 ? "provider-down" : undefined;
}

/**
 * Meta refusing the days asked for: 3018 (its insights reference: a start beyond 37 months ago), or an invalid
 * parameter (100) whose text names the time range. Not yet met on a real read.
 */
function datesRefused(body: Record<string, unknown> | null): boolean {
  const e = body?.error as GraphError | undefined;
  return e?.code === 3018 || (e?.code === 100 && /time.?range|start date|\bsince\b/i.test(e.message ?? ""));
}

/** What an account_status we don't read means. Names only in Meta's reference; 8 is "pending settlement". */
export const STATUS_PROBLEMS: Record<number, AccountProblemId> = {
  2: "meta-account-disabled", 3: "meta-payment-due", 7: "meta-account-review", 8: "meta-payment-due", 100: "meta-account-closed", 101: "meta-account-closed",
};

/**
 * Highest percentage in the usage headers (business use case: per-type call_count/total_cputime/total_time; ad account:
 * acc_id_util_pct; the insights throttle: app_id_util_pct and acc_id_util_pct, Meta's per-second load).
 */
function usagePct(h: Headers | null): number {
  let max = 0;
  const visit = (v: unknown, key = ""): void => {
    if (typeof v === "number" && /call_count|total_cputime|total_time|util_pct/.test(key)) max = Math.max(max, v);
    else if (Array.isArray(v)) v.forEach((x) => visit(x));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) visit(x, k);
  };
  for (const name of ["x-business-use-case-usage", "x-ad-account-usage", "x-fb-ads-insights-throttle"]) {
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

let versionWarned = false;

/** One GET with the token in the header, or `post` as it is; never throws (network, timeout, bad JSON → status 0). */
async function get(token: string, url: string, timeoutMs = TIMEOUT_MS, post?: RequestInit): Promise<Answer> {
  try {
    const res = await fetch(url, { ...(post ?? { headers: { authorization: `Bearer ${token}` } }), signal: AbortSignal.timeout(timeoutMs) });
    // Meta answered with a newer version than we asked for: ours has expired. Said once per process, without Meta's text.
    if (!versionWarned && res.headers.has("x-ad-api-version-warning")) {
      versionWarned = true;
      console.warn("[meta-ads] version warning: raise META_GRAPH_VERSION");
    }
    return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, unknown> | null, headers: res.headers };
  } catch {
    return { status: 0, body: null, headers: null };
  }
}

async function graph(token: string, url: string, { retries = RETRIES, timeoutMs = TIMEOUT_MS, post }: { retries?: number; timeoutMs?: number; post?: RequestInit } = {}): Promise<Answer> {
  let a = await get(token, url, timeoutMs, post);
  for (let n = 0; n < retries && (a.status === 0 || a.status >= 500) && !(a.body?.error as GraphError | undefined)?.code; n++) a = await get(token, url, timeoutMs, post);
  const reason = classify(a.status, a.body);
  if (reason) {
    // Only our reason and Meta's numeric code: no URL, no provider text.
    if (reason !== "reduce") console.error("[meta-ads]", reason, a.status, (a.body?.error as GraphError | undefined)?.code ?? null);
    throw new Stop(reason, reason === "reduce" ? undefined : problemIn(a.status, a.body, reason), reason === "failed" && datesRefused(a.body) ? true : undefined);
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
 * completeness marks rows removed, or whose days replace the held ones, must not read a malformed answer as "nothing
 * there"). `limit` is the page size (default PAGE_LIMIT). `graph` sets each page's retries and timeout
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

/**
 * Every page of one chunk at one level, buffered. Returns the rows and whether usage asked us to stop after it.
 * Asks for every status of the level, ARCHIVED and DELETED included (ALL_STATUSES). An answer that isn't a whole list is
 * a failed read, never "no ads": the days read are written over the held ones.
 */
async function readChunk(token: string, accountId: string, since: string, until: string, currency: string, level: "campaign" | "adset"): Promise<{ rows: Row[]; busy: boolean }> {
  const rows: Row[] = [];
  const { busy } = await graphPages<Row>(token, `${accountPath(accountId)}/insights`, {
    level,
    time_increment: "1",
    time_range: JSON.stringify({ since, until }),
    fields: level === "campaign" ? FIELDS : ADSET_FIELDS,
    [PURCHASE_ATTRIBUTION.param]: "true",
    filtering: JSON.stringify([{ field: `${level}.effective_status`, operator: "IN", value: ALL_STATUSES[level] }]),
  }, (page) => {
    for (const r of page) if (r.account_currency !== currency) throw new Stop("failed");
    rows.push(...page);
  }, { requireData: true });
  return { rows, busy };
}

/**
 * Spend, impressions, clicks, purchases, purchase value and the funnel (adds to cart, payment info) per campaign, and
 * the same figures per ad set, for each ad-account day in [from, to], all buffered before returning. See the module
 * comment for chunking, stops and halving. `created` (the history read): starts at the day the account
 * was created when that is later, and has no days when it was created after `to`.
 */
export async function fetchAdWindow(token: string, accountId: string, from: string, to: string, opts: { created?: boolean } = {}): Promise<AdWindow> {
  let all = daysBetween(from, to);
  const out: AdWindow = { days: [], currency: null, timeZone: null };
  const started = Date.now();
  let status: unknown;
  try {
    const acct = (await graph(token, `${accountPath(accountId)}?fields=currency,timezone_name,account_status${opts.created ? ",created_time" : ""}`)).body!;
    if (typeof acct.currency !== "string" || typeof acct.timezone_name !== "string") throw new Stop("failed");
    out.currency = acct.currency;
    out.timeZone = acct.timezone_name;
    status = acct.account_status;
    if (!readableAdAccount(status)) throw new Stop("disabled", STATUS_PROBLEMS[Number(status)]);

    const created = opts.created && typeof acct.created_time === "string" ? new Date(acct.created_time) : null;
    if (created && !Number.isNaN(created.getTime())) {
      const first = zoneToday(acct.timezone_name, created);
      all = all.filter((day) => day >= first);
    }

    let size = CHUNK_DAYS;
    for (let i = 0; i < all.length; ) {
      if (i > 0 && Date.now() - started > MAX_MS) throw new Stop("capped");
      const chunk = all.slice(i, i + size);
      let read: { rows: Row[]; busy: boolean };
      let sets: { rows: Row[]; busy: boolean };
      try {
        read = await readChunk(token, accountId, chunk[0], chunk[chunk.length - 1], out.currency, "campaign");
        sets = await readChunk(token, accountId, chunk[0], chunk[chunk.length - 1], out.currency, "adset");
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
          addsToCart: stepCount(r.actions, "add_to_cart"),
          paymentInfo: stepCount(r.actions, "add_payment_info"),
        });
      }
      const setsByDay = new Map(chunk.map((day) => [day, [] as AdSetDay[]]));
      for (const r of sets.rows) {
        const list = setsByDay.get(r.date_start ?? "");
        if (!list || !META_ID.test(r.campaign_id ?? "") || !META_ID.test(r.adset_id ?? "")) throw new Stop("failed");
        list.push({
          campaignId: r.campaign_id!,
          adSetId: r.adset_id!,
          name: r.adset_name ?? "",
          spend: decimal(r.spend),
          impressions: count(r.impressions),
          clicks: count(r.clicks),
          purchases: String(count(purchaseOf(r.actions))),
          purchaseValue: decimal(purchaseOf(r.action_values)),
        });
      }
      out.days.push(...[...byDay].map(([day, campaigns]) => ({ day, campaigns, adSets: setsByDay.get(day)! })));
      i += chunk.length;
      const busy = read.busy || sets.busy;
      if (busy && i < all.length) throw new Stop("rate_limited");
      if (busy) out.busy = true;
    }
    return out;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    if (e.reason === "reconnect") return { ...out, stoppedReason: "reconnect", refusal: e.problem };
    // Read in its grace period (9: a payment is due) and now refused: the payment is why.
    const problem = status === 9 && e.problem === "meta-permission" ? "meta-payment-due" : e.problem;
    const why = { ...(problem && { problem }), ...(problem === "ours" && { fault: "meta-app-paused" as const }), ...(e.refusedDates && { refusedDates: true as const }) };
    if (e.reason === "disabled") return { ...out, stoppedReason: "permission", disabled: true, ...why };
    return { ...out, stoppedReason: e.reason === "reduce" ? "failed" : e.reason, ...why };
  }
}

// ---- where the results came from (the Meta report's live sections) -------------------------------------------------

/** Someone waits for this read and their browser stops at 30 s: one longer try, not the sync's three. */
const LIVE = { retries: 0, timeoutMs: 25_000 };

/** A live read that couldn't finish; the reason is ours, never Meta's text. `problem`: the cause Meta's code names (problemIn). */
export class MetaReadError extends Error {
  constructor(readonly reason: StopReason, readonly problem?: AccountProblemId) {
    super(`Meta Ads ${reason}`);
  }
}

/**
 * Each step's action types, the first one present wins: "omni" counts website, app and shop together, as purchases do.
 * add_payment_info: only `offsite_conversion.fb_pixel_add_payment_info` is in Meta's action-stats reference; the
 * other two are unconfirmed fallbacks that the live probe decides on (unseen ones are removed before R3 merges). So
 * adds to cart may count web, app and shop while payment info counts the web only.
 */
const STEP_TYPES = {
  landing_page_view: ["omni_landing_page_view", "landing_page_view"],
  add_to_cart: ["omni_add_to_cart", "offsite_conversion.fb_pixel_add_to_cart"],
  initiate_checkout: ["omni_initiated_checkout", "offsite_conversion.fb_pixel_initiate_checkout"],
  add_payment_info: ["offsite_conversion.fb_pixel_add_payment_info", "omni_add_payment_info", "add_payment_info"],
} as const satisfies Record<Exclude<AdsStep, "link_click" | "purchase"> | "add_payment_info", readonly string[]>;

/**
 * One step's count from a row's `actions`: the first of its action types present (so nothing is counted twice), 0 when
 * none is. The one copy: the daily read's funnel and the breakdown's steps.
 */
export function stepCount(actions: Action[] | undefined, step: keyof typeof STEP_TYPES): number {
  for (const type of STEP_TYPES[step]) {
    const hit = actions?.find((a) => a.action_type === type);
    if (hit) return count(hit.value);
  }
  return 0;
}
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
    const step = (s: Exclude<AdsStep, "link_click" | "purchase">) => ({ step: s, count: stepCount(all?.actions, s) });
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
    throw new MetaReadError(e.reason === "reduce" || e.reason === "disabled" ? "failed" : e.reason, e.problem);
  }
}

type ReachRow = { campaign_id?: string; adset_id?: string; reach?: string; frequency?: string };

/**
 * Unique people reached and how often over a range, per campaign, per ad set and for the whole account: three
 * insights calls (level=campaign, level=adset, level=account), no breakdowns, every page within `deadline` (epoch ms),
 * whole or a MetaReadError. A reach or frequency Meta leaves out (it can under its reach throttle) is null, never
 * count()'s 0; an account with no row in the range has null `account`. Ids must be Meta's digits, so no key can be
 * `__proto__`. The account's total is read here rather than taken from the breakdown, which may not be cached yet.
 * Ceiling: the probe's measured seconds for 366-day ad-set reach (scripts/probe-ads-targeting.ts report). Upgrade
 * path: an async report run (POST insights, poll `report_run_id`) when a year of ad sets outgrows one wait.
 */
export async function fetchAdReach(token: string, accountId: string, range: DateRange, deadline: number): Promise<{ campaigns: Record<string, AdsReach>; adSets: Record<string, AdsReach>; account: AdsReach | null }> {
  const numberOf = (v: string | undefined, whole: boolean) => (v === undefined ? null : whole ? count(v) : Number(decimal(v)));
  const read = async (level: "campaign" | "adset") => {
    const out: [string, AdsReach][] = [];
    await graphPages<ReachRow>(token, `${accountPath(accountId)}/insights`, {
      level,
      time_range: JSON.stringify({ since: range.from, until: range.to }),
      fields: level === "campaign" ? "campaign_id,reach,frequency" : "campaign_id,adset_id,reach,frequency",
    }, (page) => {
      for (const r of page) {
        const id = level === "campaign" ? r.campaign_id : r.adset_id;
        if (!id || !META_ID.test(id)) throw new Stop("failed");
        out.push([id, { reach: numberOf(r.reach, true), frequency: numberOf(r.frequency, false) }]);
      }
    }, { deadline, requireData: true, graph: LIVE });
    return Object.fromEntries(out) as Record<string, AdsReach>;
  };
  try {
    const campaigns = await read("campaign");
    const adSets = await read("adset");
    let account: AdsReach | null = null;
    await graphPages<ReachRow>(token, `${accountPath(accountId)}/insights`, {
      level: "account",
      time_range: JSON.stringify({ since: range.from, until: range.to }),
      fields: "reach,frequency",
    }, (page) => {
      for (const r of page) account = { reach: numberOf(r.reach, true), frequency: numberOf(r.frequency, false) };
    }, { deadline, requireData: true, graph: LIVE });
    return { campaigns, adSets, account };
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    throw new MetaReadError(e.reason === "reduce" || e.reason === "disabled" ? "failed" : e.reason, e.problem);
  }
}

type AdRow = Row & { ad_id?: string; ad_name?: string };
type Story = { message?: string; name?: string; title?: string; image_url?: string; child_attachments?: unknown[] };
type AdLook = {
  id?: string;
  effective_status?: string;
  preview_shareable_link?: string;
  creative?: {
    id?: string;
    title?: string; body?: string; image_url?: string; thumbnail_url?: string; object_type?: string; video_id?: string; product_set_id?: string;
    object_story_spec?: { link_data?: Story; video_data?: Story; template_data?: Story };
    asset_feed_spec?: { bodies?: { text?: string }[]; titles?: { text?: string }[] };
  };
  /** A catalogue ad's example: one product of its set (readLooks). */
  product?: { name?: string; image_url?: string };
};
/** Every ad status, so ads archived or deleted since come back too (Meta leaves them out by default). */
const AD_STATUSES = ["ACTIVE", "PAUSED", "DELETED", "PENDING_REVIEW", "DISAPPROVED", "PREAPPROVED", "PENDING_BILLING_INFO", "CAMPAIGN_PAUSED", "ARCHIVED", "ADSET_PAUSED", "IN_PROCESS", "WITH_ISSUES"];
const CREATIVE_FIELDS = "title,body,image_url,thumbnail_url,object_type,video_id,product_set_id,object_story_spec,asset_feed_spec";
/** Books this many more calls on the ad account's allowance; false when it has none left. */
type BookCalls = (calls: number) => Promise<boolean>;
/** Creatives read one by one when Meta refuses to read them together. */
const CREATIVES_ONE_BY_ONE = 8;
const httpsUrl = (v: unknown) => (typeof v === "string" && URL.canParse(v) && new URL(v).protocol === "https:" ? v : null);

/** What an ad looks like, from Meta's creative: its parts sit in different places for each kind of ad. */
function lookOf(ad: AdLook | undefined): Pick<AdCreative, "on" | "format" | "picture" | "title" | "text" | "link"> {
  const c = ad?.creative;
  const { link_data: link, video_data: video, template_data: template } = c?.object_story_spec ?? {};
  const feed = c?.asset_feed_spec;
  // A catalogue ad's words hold Meta's codes ("{{product.name}}"): the example product's name fills that one, and words
  // with any other code are left out.
  const fill = (x: string | undefined) => (typeof x === "string" ? x.replace(/\{\{\s*product\.name\s*\}\}/g, () => ad?.product?.name ?? "{{}}") : "");
  const words = (max: number, ...v: (string | undefined)[]) => v.map(fill).find((x) => x.trim() && !x.includes("{{"))?.trim().slice(0, max) ?? null;
  const catalogue = !!(c?.product_set_id || template);
  return {
    on: ad?.effective_status === undefined ? null : META_RUNNING.has(ad.effective_status),
    format: !c ? null
      : catalogue ? "catalogue"
      : (link?.child_attachments?.length ?? 0) > 1 ? "carousel"
      : feed ? "flexible"
      : c.video_id || video || c.object_type === "VIDEO" ? "video"
      : c.image_url || link || c.object_type === "PHOTO" ? "image" : null,
    // A catalogue ad's thumbnail is Meta's grey "no picture" symbol: never shown.
    picture: httpsUrl(c?.image_url) ?? httpsUrl(video?.image_url) ?? httpsUrl(ad?.product?.image_url) ?? (catalogue ? null : httpsUrl(c?.thumbnail_url)),
    title: words(200, c?.title, link?.name, video?.title, template?.name, feed?.titles?.[0]?.text),
    text: words(1000, c?.body, link?.message, video?.message, template?.message, feed?.bodies?.[0]?.text),
    link: httpsUrl(ad?.preview_shareable_link),
  };
}

/**
 * These creatives in one Graph batch, by id; one Meta refuses or times out is left out and counted in the log. None
 * at all stops with the last one's reason.
 * ponytail: booked as one call though Meta counts each (at most AD_CREATIVES_SHOWN), so our 120 an hour can be about
 * 1,000 of Meta's; book each, with a higher limit, if a small account is ever throttled.
 */
async function creativesTogether(token: string, ids: string[], params: Record<string, string>, opts: { retries: number; timeoutMs: number }) {
  const post = form({ access_token: token, include_headers: "false", batch: JSON.stringify(ids.map((id) => ({ method: "GET", relative_url: `${id}?${new URLSearchParams(params)}` }))) });
  const items = (await graph(token, `${GRAPH}/`, { ...opts, post })).body as unknown;
  const kept: Record<string, AdLook["creative"]> = {};
  let last: { reason: StopReason | "reduce"; status: number; code: number | null; body: Record<string, unknown> | null } = { reason: "failed", status: 0, code: null, body: null };
  for (const [i, item] of (Array.isArray(items) ? (items as ({ code?: number; body?: string } | null)[]) : []).entries()) {
    let body: Record<string, unknown> | null = null;
    try { body = JSON.parse(item?.body ?? "null"); } catch { /* unreadable: left out */ }
    const reason = classify(item?.code ?? 0, body);
    if (reason === "reconnect" || reason === "rate_limited") throw new Stop(reason, problemIn(item?.code ?? 0, body, reason));
    if (reason) last = { reason, status: item?.code ?? 0, code: (body?.error as GraphError | undefined)?.code ?? null, body };
    else if (ids[i]) kept[ids[i]] = body as AdLook["creative"];
  }
  const missing = ids.length - Object.keys(kept).length;
  if (missing) console.warn("[meta-ads] creatives left out", missing, last.code);
  if (missing === ids.length) throw new Stop(last.reason, last.reason === "reduce" ? undefined : problemIn(last.status, last.body, last.reason));
  return kept;
}

/**
 * What these ads of one campaign look like, by ad id: the campaign's ads with their creative's id, then the creatives.
 * Two plain reads, as Meta's reference has the thumbnail's size only as parameters of the creative's own read. The
 * creatives are asked together (a batch; `/?ids=` is refused on every version since 2026-10-27); refused, the first
 * CREATIVES_ONE_BY_ONE are read one by one. Archived ads aren't in the list, so they have no look. `more` books the calls past
 * those two reads before they are made (fetchAdCreatives); refused, they aren't made.
 */
async function readLooks(token: string, campaignId: string, adIds: string[], deadline: number, more: BookCalls): Promise<Map<string, AdLook>> {
  const once = () => ({ retries: 0, timeoutMs: Math.max(1, deadline - Date.now()) });
  const wanted = new Set(adIds);
  const looks = new Map<string, AdLook>();
  await graphPages<AdLook>(token, `${GRAPH}/${campaignId}/ads`, { fields: "id,effective_status,preview_shareable_link,creative" }, (page) => {
    for (const ad of page) if (ad.id && wanted.has(ad.id)) looks.set(ad.id, ad);
  }, { deadline, requireData: true, graph: LIVE });
  const creativeIds = [...new Set(adIds.flatMap((id) => looks.get(id)?.creative?.id ?? []))].filter((id) => META_ID.test(id));
  if (!creativeIds.length) return looks;
  const params = { fields: CREATIVE_FIELDS, thumbnail_width: "480", thumbnail_height: "480" };
  let creatives: Record<string, AdLook["creative"]>;
  try {
    creatives = await creativesTogether(token, creativeIds, params, once());
  } catch (e) {
    if (!(e instanceof Stop) || e.reason !== "failed") throw e;
    if (!(await more(Math.min(creativeIds.length, CREATIVES_ONE_BY_ONE)))) throw e;
    const one = async (id: string) => [id, (await graph(token, `${GRAPH}/${id}?${new URLSearchParams(params)}`, once())).body as AdLook["creative"]] as const;
    const read = await Promise.allSettled(creativeIds.slice(0, CREATIVES_ONE_BY_ONE).map(one));
    const kept = read.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    if (!kept.length) throw e;
    creatives = Object.fromEntries(kept);
  }
  for (const look of looks.values()) look.creative = creatives[look.creative?.id ?? ""];
  // A catalogue ad has no picture of its own (Meta picks the products per person): its set's first product stands in as
  // the example. One small read per set, for at most CREATIVES_ONE_BY_ONE sets; a refused one leaves that ad without one.
  const sets = [...new Set([...looks.values()].flatMap((l) => l.creative?.product_set_id ?? []))].filter((id) => META_ID.test(id)).slice(0, CREATIVES_ONE_BY_ONE);
  if (!sets.length || !(await more(sets.length))) return looks;
  await Promise.allSettled(sets.map(async (id) => {
    const { body } = await graph(token, `${GRAPH}/${id}/products?${new URLSearchParams({ fields: "name,image_url", limit: "1" })}`, once());
    const product = (body as { data?: AdLook["product"][] } | null)?.data?.[0];
    for (const look of looks.values()) if (look.creative?.product_set_id === id) look.product = product;
  }));
  return looks;
}

/**
 * One campaign's ads over a range, highest spend first: an insights read (level=ad, asked of the account with the
 * campaign as a filter, so another account's campaign gives nothing), then what the AD_CREATIVES_SHOWN highest spenders
 * look like (readLooks). That failing for a reason of its own (one ad gone, a field refused) keeps the
 * figures with `looks` false; a login or rate problem is an error. Deleted ads are asked for too (AD_STATUSES); if Meta
 * refuses that, without them, so the rows may add up to less than the campaign: `spend` is their sum, unrounded.
 * Three calls as a rule (the caller books them); `more` is asked before any extra one a refusal or a catalogue ad needs
 * (at most 17), and false leaves it out. Not booked: further pages of a campaign with very many ads.
 */
export async function fetchAdCreatives(token: string, accountId: string, campaignId: string, range: DateRange, deadline: number, more: BookCalls = async () => true) {
  if (!META_ID.test(campaignId)) throw new Error("not a Meta campaign id");
  let rows: AdRow[] = [];
  const read = (filters: object[]) => {
    rows = [];
    return graphPages<AdRow>(token, `${accountPath(accountId)}/insights`, {
      level: "ad",
      time_range: JSON.stringify({ since: range.from, until: range.to }),
      fields: "ad_id,ad_name,adset_name,spend,impressions,clicks,actions,action_values,account_currency",
      filtering: JSON.stringify([{ field: "campaign.id", operator: "IN", value: [campaignId] }, ...filters]),
      sort: "spend_descending",
      [PURCHASE_ATTRIBUTION.param]: "true",
    }, (page) => {
      for (const r of page) if (!r.ad_id || !META_ID.test(r.ad_id)) throw new Stop("failed");
      rows.push(...page);
    }, { deadline, requireData: true, graph: LIVE });
  };
  try {
    try {
      await read([{ field: "ad.effective_status", operator: "IN", value: AD_STATUSES }]);
    } catch (e) {
      if (!(e instanceof Stop) || e.reason !== "failed" || !(await more(1))) throw e;
      await read([]);
    }
    const top = rows.slice(0, AD_CREATIVES_SHOWN);
    let found: Map<string, AdLook> | null = new Map();
    if (top.length) {
      try {
        found = await readLooks(token, campaignId, top.map((r) => r.ad_id!), deadline, more);
      } catch (e) {
        if (!(e instanceof Stop) || e.reason === "reconnect" || e.reason === "rate_limited") throw e;
        found = null;
      }
    }
    return {
      currency: rows[0]?.account_currency ?? null,
      spend: rows.reduce((sum, r) => sum.plus(decimal(r.spend)), new Prisma.Decimal(0)).toString(),
      more: rows.length - top.length,
      looks: found !== null,
      ads: top.map((r): AdCreative => ({
        adId: r.ad_id!, name: r.ad_name ?? "", adSet: r.adset_name ?? "", ...lookOf(found?.get(r.ad_id!)),
        spend: decimal(r.spend), impressions: count(r.impressions), clicks: count(r.clicks),
        purchases: count(purchaseOf(r.actions)), purchaseValue: decimal(purchaseOf(r.action_values)),
      })),
    };
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    throw new MetaReadError(e.reason === "reduce" || e.reason === "disabled" ? "failed" : e.reason, e.problem);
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
    throw new MetaReadError(e.reason === "reduce" ? "capped" : e.reason === "disabled" ? "permission" : e.reason, e.problem);
  }
  return Object.fromEntries([...raw].map(([id, groups]) => [id, mergeGroups(groups)]));
}
