import { Prisma } from "@prisma/client";
import type { AdWindow, CampaignDay, CampaignRead, CampaignsRead, StopReason } from "./ad-window";
import { MAX_AUDIENCES, MAX_THEMES, mergeGroups, mergeKey, openGroup, placesOf, platformText, type TargetingByCampaign } from "./ads-targeting";
import type { AccountProblemId, AdsPlace, AdsSignals, AdsTargetingGroup, AgeSpan } from "@/shared";
import { DAY_MS, dayStart, WallTimeError, zonedInstant } from "@/server/content/offer-checks";
import { googleAdsApi, GOOGLE_ADS_VERSION } from "@/server/integrations/google-ads-api";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";
import { cleanText } from "@/server/text";
import { handleOf } from "@/shared";

/**
 * Google Ads API client (REST, v26). Pure: it takes an access pair and returns rows; it never touches the database
 * (no prisma client import).
 *
 * Rules:
 * - Read-only. Only two URL shapes are ever built: `…/customers/<id>/googleAds:searchStream` and
 *   `…/customers:listAccessibleCustomers`. Anything else is a bug and throws, so a `:mutate` can't be called by mistake.
 * - Customer ids (10 digits) and days are checked before they reach a URL, a header or GAQL.
 * - The token rides in `Authorization`; `login-customer-id` (a manager's id) only when set. No `developer-token`:
 *   Google ignores it since 2026-09-09 and a future version will refuse it.
 * - Logs hold only our reason, the HTTP status and Google's error code name: never a URL, a token or Google's text.
 *
 * Failure modes (thrown as GoogleAdsStop, whose `reason` is a SyncStop):
 * - 401 or an authenticationError: the token is renewed once (`access.renew()`, a forced refresh) and the call
 *   retried. A renew that throws ReconnectNeeded → "reconnect" (accessToken has marked the connection). A second 401
 *   after a renew → "failed", not reconnect: accessToken hands back the old token on a network blip, so the job retries.
 * - 403 or an authorizationError → "permission". CUSTOMER_NOT_ENABLED also sets `disabled`;
 *   CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION (ACTION_NOT_PERMITTED before v25) sets `projectNotApproved`.
 * - 429 or a quotaError → "rate_limited". Google's retry delay is logged, never waited for.
 * - Network, timeout, 5xx, INTERNAL_ERROR and TRANSIENT_ERROR are retried RETRIES times (1 s, then 4 s), then "failed".
 * - A stream element carrying `error`, JSON that won't parse, a 400 (our query) or anything unknown → "failed".
 */

export type GoogleAccess = { current(): Promise<string>; renew(): Promise<string> };

export class GoogleAdsStop extends Error {
  constructor(
    readonly reason: StopReason,
    readonly flags: { disabled?: true; projectNotApproved?: true } = {},
    readonly code: string | null = null,
    /** The known cause (PROBLEMS), for the sync. */
    readonly problem?: AccountProblemId,
  ) {
    super(`google ads ${reason}`);
  }
}

const TIMEOUT_MS = 15_000;
const RETRIES = 2;
/** Waits before each retry. Tests set them to 0. */
export const RETRY_WAITS_MS = [1_000, 4_000];

export const CUSTOMER_ID = /^\d{10}$/;
export const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Google's error code as "<group>.<NAME>" (authorizationError.USER_PERMISSION_DENIED), or null. */
function errorCode(body: unknown): { group: string; name: string; retryDelay: string | null } | null {
  const err = (body as { error?: { details?: unknown } } | null)?.error;
  const details = Array.isArray(err?.details) ? err.details : [];
  for (const d of details as { errors?: unknown }[]) {
    for (const e of (Array.isArray(d?.errors) ? d.errors : []) as { errorCode?: Record<string, unknown>; details?: { quotaErrorDetails?: { retryDelay?: unknown } } }[]) {
      const [entry] = Object.entries(e?.errorCode ?? {});
      if (entry && typeof entry[1] === "string") {
        const delay = e.details?.quotaErrorDetails?.retryDelay;
        return { group: entry[0], name: entry[1], retryDelay: typeof delay === "string" ? delay : null };
      }
    }
  }
  return null;
}

/**
 * The cause Google's code names. From its reference (AuthenticationError, AuthorizationError; v21), not yet met on a real
 * sync. CUSTOMER_NOT_ENABLED covers an account not signed up fully or switched off, so it can't say suspended.
 */
const PROBLEMS: Record<string, AccountProblemId> = {
  "authenticationError.CUSTOMER_NOT_FOUND": "google-ads-access",
  "authenticationError.NOT_ADS_USER": "google-ads-access",
  "authenticationError.TWO_STEP_VERIFICATION_NOT_ENROLLED": "google-two-step",
  "authorizationError.CUSTOMER_NOT_ENABLED": "google-ads-inactive",
  "authorizationError.USER_PERMISSION_DENIED": "google-ads-access",
};
/** The login was allowed without the Google Ads box ticked (Google's ErrorInfo, from its docs; check live). */
const scopeMissing = (body: unknown) => {
  const details = (body as { error?: { details?: unknown } } | null)?.error?.details;
  return Array.isArray(details) && details.some((d: { reason?: unknown } | null) => d?.reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT");
};
/** What an account status other than ENABLED means; UNKNOWN and UNSPECIFIED keep the general sentence. */
const STATUS_PROBLEMS: Record<string, AccountProblemId> = { CANCELED: "google-ads-inactive", CLOSED: "google-ads-inactive", SUSPENDED: "google-ads-suspended" };

/** Google hasn't approved our Cloud project for live accounts. */
export const PROJECT_NOT_APPROVED = "authorizationError.CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION";

/** An HTTP answer as one of our outcomes: null (fine), "auth" (renew and retry), "retry", or a stop. */
export function classify(status: number, body: unknown): null | "auth" | "retry" | GoogleAdsStop {
  if (status >= 200 && status < 300) return null;
  const code = errorCode(body);
  const name = code ? `${code.group}.${code.name}` : null;
  if (status === 401 || code?.group === "authenticationError") return "auth";
  if (status === 429 || code?.group === "quotaError") return new GoogleAdsStop("rate_limited", {}, name);
  if (status === 403 || code?.group === "authorizationError") {
    const flags = code?.name === "CUSTOMER_NOT_ENABLED"
      ? { disabled: true as const }
      : code?.name === "CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION" || code?.name === "ACTION_NOT_PERMITTED"
        ? { projectNotApproved: true as const }
        : {};
    return new GoogleAdsStop("permission", flags, name, scopeMissing(body) ? "google-scope-missing" : name ? PROBLEMS[name] : undefined);
  }
  if (status === 0 || status >= 500 || code?.group === "internalError") return "retry";
  return new GoogleAdsStop("failed", {}, name);
}

type Request = { list: true } | { customerId: string; loginCustomerId?: string | null; query: string };

/** The only two URLs this client builds (read-only API). */
function urlOf(req: Request): string {
  const base = `${googleAdsApi()}/${GOOGLE_ADS_VERSION}`;
  if ("list" in req) return `${base}/customers:listAccessibleCustomers`;
  return `${base}/customers/${req.customerId}/googleAds:searchStream`;
}

/** Throws unless `url` is exactly one of the two read calls: the path as a whole, and nothing after it. */
export function assertReadUrl(url: string) {
  const { pathname, search: query } = new URL(url);
  if (query || !/^\/v\d+\/customers(:listAccessibleCustomers|\/\d{10}\/googleAds:searchStream)$/.test(pathname)) throw new Error("google ads: only read calls are allowed");
}

/** Waits `ms`, or less if `signal` aborts first (a live read's deadline must not wait out a retry pause). */
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((r) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      r();
    }
    signal?.addEventListener("abort", done, { once: true });
  });

/**
 * Per-call options, all optional; the defaults are TIMEOUT_MS, RETRIES and no byte cap, so callers that pass none are
 * unchanged. `maxBytes`: an answer whose text is longer stops as "capped" (checked after reading; logged with its
 * length only).
 */
export type CallOptions = { timeoutMs?: number; retries?: number; maxBytes?: number };

/**
 * One Google Ads call with the renew-on-401 and retry rules above. Returns the parsed JSON body (the stream's array
 * for searchStream). Throws GoogleAdsStop for every stop, a plain Error for a bug (bad id, bad URL).
 */
export async function googleAdsCall(access: GoogleAccess, req: Request, signal?: AbortSignal, opts: CallOptions = {}): Promise<unknown> {
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const maxRetries = opts.retries ?? RETRIES;
  if (!("list" in req)) {
    if (!CUSTOMER_ID.test(req.customerId)) throw new Error("customerId must be 10 digits");
    if (req.loginCustomerId != null && !CUSTOMER_ID.test(req.loginCustomerId)) throw new Error("loginCustomerId must be 10 digits");
  }
  const url = urlOf(req);
  assertReadUrl(url);
  let token: string;
  try {
    token = await access.current();
  } catch (e) {
    if (e instanceof ReconnectNeeded) throw new GoogleAdsStop("reconnect");
    throw e;
  }
  let renewed = false;
  let retries = 0;
  for (;;) {
    let status = 0;
    let body: unknown = null;
    try {
      const headers: Record<string, string> = { authorization: `Bearer ${token}` };
      let init: RequestInit;
      if ("list" in req) init = { method: "GET", headers };
      else {
        headers["content-type"] = "application/json";
        if (req.loginCustomerId) headers["login-customer-id"] = req.loginCustomerId;
        init = { method: "POST", headers, body: JSON.stringify({ query: req.query }) };
      }
      const timeout = AbortSignal.timeout(timeoutMs);
      // redirect "error": an answer that redirects elsewhere never gets the token sent on.
      const res = await fetch(url, { ...init, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      status = res.status;
      const text = await res.text();
      if (opts.maxBytes !== undefined && text.length > opts.maxBytes) {
        console.error("[google-ads] capped", status, text.length);
        throw new GoogleAdsStop("capped", {}, "too_many_bytes");
      }
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined; // not JSON
      }
    } catch (e) {
      if (e instanceof GoogleAdsStop) throw e;
      if (signal?.aborted) throw new GoogleAdsStop("failed", {}, "deadline");
      status = 0;
    }
    if (status >= 200 && status < 300 && body === undefined) return fail("failed", status, "bad_json");
    const outcome = classify(status, body);
    if (outcome === null) return body;
    if (outcome === "auth") {
      if (renewed) {
        const code = errorCode(body);
        return fail("failed", status, "unauthenticated_after_renew", code ? PROBLEMS[`${code.group}.${code.name}`] : undefined);
      }
      renewed = true;
      try {
        token = await access.renew();
      } catch (e) {
        if (e instanceof ReconnectNeeded) return fail("reconnect", status, "renew_refused");
        throw e;
      }
      continue;
    }
    if (outcome === "retry") {
      if (retries < maxRetries) {
        await sleep(RETRY_WAITS_MS[retries] ?? 0, signal);
        if (signal?.aborted) throw new GoogleAdsStop("failed", {}, "deadline");
        retries++;
        continue;
      }
      return fail("failed", status, errorCode(body) ? `${errorCode(body)!.group}.${errorCode(body)!.name}` : null, "provider-down");
    }
    const delay = errorCode(body)?.retryDelay;
    console.error("[google-ads]", outcome.reason, status, outcome.code, ...(delay ? [`retry ${delay}`] : []));
    throw outcome;
  }
}

function fail(reason: StopReason, status: number, code: string | null, problem?: AccountProblemId): never {
  console.error("[google-ads]", reason, status, code);
  throw new GoogleAdsStop(reason, {}, code, problem);
}

/** The accounts this login reaches directly, as 10-digit ids. */
export async function listAccessibleCustomers(access: GoogleAccess, signal?: AbortSignal): Promise<string[]> {
  const body = (await googleAdsCall(access, { list: true }, signal)) as { resourceNames?: unknown } | null;
  const names = Array.isArray(body?.resourceNames) ? body.resourceNames : [];
  return names.map((n) => (typeof n === "string" ? n.replace(/^customers\//, "") : "")).filter((id) => CUSTOMER_ID.test(id));
}

// ---- reads ---------------------------------------------------------------------------------------------------------

export type Target = { customerId: string; loginCustomerId?: string | null };
export type Row = Record<string, Record<string, unknown> | undefined>;

/**
 * One GAQL query's rows. A stream element carrying `error`, or a body that isn't the stream's array, is "failed".
 * The one way to run a query: every caller charges the shared daily count first (server/integrations/google-ads-budget.ts).
 */
export async function search(access: GoogleAccess, target: Target, query: string, signal?: AbortSignal, opts?: CallOptions): Promise<Row[]> {
  const body = await googleAdsCall(access, { ...target, query }, signal, opts);
  if (!Array.isArray(body)) return fail("failed", 200, "not_a_stream");
  const rows: Row[] = [];
  for (const el of body as { results?: unknown; error?: unknown }[]) {
    if (el?.error) {
      const code = errorCode(el);
      return fail("failed", 200, code ? `${code.group}.${code.name}` : "stream_error");
    }
    if (Array.isArray(el?.results)) rows.push(...(el.results as Row[]));
  }
  return rows;
}

/** A field Google sends as an int64 string or a number; anything else stops the read as "failed". */
function decimal(v: unknown): Prisma.Decimal {
  if (v === undefined || v === null) return new Prisma.Decimal(0);
  if (typeof v !== "string" && typeof v !== "number") return fail("failed", 200, "bad_number");
  let d: Prisma.Decimal;
  try {
    d = new Prisma.Decimal(String(v));
  } catch {
    return fail("failed", 200, "bad_number");
  }
  if (!d.isFinite()) return fail("failed", 200, "bad_number");
  return d;
}
const twoPlaces = (d: Prisma.Decimal) => d.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_EVEN).toFixed(2);
const whole = (v: unknown) => decimal(v).toDecimalPlaces(0).toNumber();

export type GoogleCustomer = { currency: string; timeZone: string; enabled: boolean; testAccount: boolean; problem?: AccountProblemId };

/** The account's currency, zone, status and test flag (one call). `problem`: what a status other than ENABLED means, when we know. */
export async function readCustomer(access: GoogleAccess, target: Target, signal?: AbortSignal): Promise<GoogleCustomer> {
  const [row] = await search(access, target, "SELECT customer.currency_code, customer.time_zone, customer.status, customer.test_account FROM customer LIMIT 1", signal);
  const c = row?.customer;
  if (typeof c?.currencyCode !== "string" || typeof c?.timeZone !== "string") return fail("failed", 200, "no_customer");
  const problem = STATUS_PROBLEMS[String(c.status)];
  return { currency: c.currencyCode, timeZone: c.timeZone, enabled: c.status === "ENABLED", testAccount: c.testAccount === true, ...(problem && { problem }) };
}

/** The longest window one call reads (Decision 6): a searchStream returns whole or fails, so no inner chunks. */
export const MAX_WINDOW_DAYS = 30;
/** The calls fetchGoogleAdWindow makes for one window (what a sync charges to the shared daily count). */
export const WINDOW_CALLS = 3;

function daysBetween(from: string, to: string): string[] {
  if (!DAY.test(from) || !DAY.test(to) || from > to) throw new Error("from/to must be YYYY-MM-DD with from <= to");
  const out: string[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
  if (out.length > MAX_WINDOW_DAYS) throw new Error(`a Google Ads window is at most ${MAX_WINDOW_DAYS} days`);
  return out;
}

/**
 * Spend, impressions, clicks, purchases and purchase value per campaign for each account day in [from, to] (at most
 * MAX_WINDOW_DAYS), in exactly three calls: the customer (currency, zone, status), spend, and purchases.
 * - Purchases are Purchase-category conversions only (owner question 1): `conversion_action_category` can't be
 *   selected with cost, so spend and purchases are two queries, merged on (campaign, day). A purchases-only row
 *   gets spend 0.
 * - Money: cost_micros ÷ 1e6, 2 places half-even. Conversions and value: 2 places half-even, fractional, and stored
 *   as Google reports them even when negative (adjustments), so sums match Google's. Impressions, clicks: integers.
 * - `days` lists every day of the window (a day without rows has no campaigns); nothing is returned on a stop.
 * - An account not ENABLED → "permission" + disabled.
 * - Google not having approved our project → `fault`: ours, not the account's. ACTION_NOT_PERMITTED stays a plain
 *   "permission": since v25 Google may send it for what the login itself isn't allowed to do.
 */
export async function fetchGoogleAdWindow(access: GoogleAccess, target: Target, from: string, to: string, signal?: AbortSignal): Promise<AdWindow> {
  const all = daysBetween(from, to);
  const out: AdWindow = { days: [], currency: null, timeZone: null };
  try {
    const customer = await readCustomer(access, target, signal);
    out.currency = customer.currency;
    out.timeZone = customer.timeZone;
    if (!customer.enabled) return { ...out, stoppedReason: "permission", disabled: true, ...(customer.problem && { problem: customer.problem }) };
    const between = `segments.date BETWEEN '${from}' AND '${to}'`;
    const spend = await search(access, target, `SELECT campaign.id, campaign.name, segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks FROM campaign WHERE ${between}`, signal);
    const bought = await search(
      access, target,
      `SELECT campaign.id, campaign.name, segments.date, segments.conversion_action_category, metrics.conversions, metrics.conversions_value FROM campaign WHERE ${between} AND segments.conversion_action_category = 'PURCHASE'`,
      signal,
    );
    const byDay = new Map(all.map((day) => [day, new Map<string, CampaignDay>()]));
    const entry = (r: Row) => {
      const id = r.campaign?.id;
      const list = byDay.get(String(r.segments?.date ?? ""));
      if ((typeof id !== "string" && typeof id !== "number") || !list) return fail("failed", 200, "bad_row");
      const key = String(id);
      const name = typeof r.campaign?.name === "string" ? r.campaign.name : "";
      const c = list.get(key) ?? { campaignId: key, name, spend: "0.00", impressions: 0, clicks: 0, purchases: "0.00", purchaseValue: "0.00" };
      if (name) c.name = name;
      list.set(key, c);
      return c;
    };
    for (const r of spend) {
      const c = entry(r);
      c.spend = twoPlaces(decimal(r.metrics?.costMicros).div(1_000_000));
      c.impressions = whole(r.metrics?.impressions);
      c.clicks = whole(r.metrics?.clicks);
    }
    for (const r of bought) {
      const c = entry(r);
      // One row per (campaign, day, category); the filter leaves Purchase only, but sum in case Google splits it.
      c.purchases = twoPlaces(decimal(c.purchases).plus(decimal(r.metrics?.conversions)));
      c.purchaseValue = twoPlaces(decimal(c.purchaseValue).plus(decimal(r.metrics?.conversionsValue)));
    }
    out.days = [...byDay].map(([day, campaigns]) => ({ day, campaigns: [...campaigns.values()] }));
    return out;
  } catch (e) {
    if (!(e instanceof GoogleAdsStop)) throw e;
    if (e.flags.projectNotApproved) console.error("[google-ads] project_not_approved");
    return { ...out, days: [], stoppedReason: e.reason, ...(e.problem && { problem: e.problem }), ...(e.flags.disabled ? { disabled: true as const } : {}), ...(e.code === PROJECT_NOT_APPROVED ? { fault: "google-ads-project" as const } : {}) };
  }
}

// Before GOOGLE_ADS_ENABLED goes on, check on a live account that this returns no drafts (campaign.experiment_type
// DRAFT: a copy that never serves); Google's docs don't say. If it does, add `AND campaign.experiment_type != 'DRAFT'`.
const CAMPAIGNS_QUERY =
  "SELECT campaign.id, campaign.name, campaign.status, campaign.primary_status, campaign.advertising_channel_type, campaign.start_date_time, campaign.end_date_time, campaign_budget.amount_micros, campaign_budget.total_amount_micros, campaign_budget.period, campaign_budget.explicitly_shared FROM campaign WHERE campaign.status != 'REMOVED'";

/** One of Google's enum names as text, or null: never free text. */
const enumName = (v: unknown) => (typeof v === "string" && /^[A-Z_]{1,40}$/.test(v) ? v : null);

/**
 * Google campaign.status → our status. Anything else (UNKNOWN, UNSPECIFIED, a value added later) is "failed", so it
 * never marks live campaigns removed: the same rule as Meta's (meta-ads.ts statusOf).
 */
function campaignStatus(v: unknown): CampaignRead["status"] {
  switch (v) {
    case "ENABLED":
      return "ACTIVE";
    case "PAUSED":
      return "PAUSED";
    case "REMOVED":
      return "REMOVED";
    default:
      return fail("failed", 200, "bad_status");
  }
}

/**
 * Google's campaign time ("yyyy-MM-dd HH:mm:ss", wall time in the account's zone) → the instant; absent → null;
 * unreadable → "failed". A campaign that runs whole days ends at 23:59:59, so its end is stored as the end of that
 * day in the account's zone, and "ended" (ads-read.ts, endAt <= now) turns when the account's day does, not UTC's.
 * Where clocks go back at midnight, 23:59:59 comes twice that night: the `end` is the second one, the day's real end.
 * Where they go forward at 23:00 (Greenland), 23:59:59 doesn't exist: the `end` is the last second there is.
 * A midnight the zone skips (clocks go forward at 00:00) is that day's first real instant.
 */
function campaignTime(v: unknown, timeZone: string, end = false): Date | null {
  if (v === undefined || v === null || v === "") return null;
  const m = typeof v === "string" ? /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}):(\d{2})$/.exec(v) : null;
  if (!m) return fail("failed", 200, "bad_time");
  try {
    if (end && `${m[2]}:${m[3]}` === "23:59:59") {
      const next = new Date(Date.parse(`${m[1]}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
      return new Date(dayStart(next, timeZone).getTime() - 1000);
    }
    return new Date(zonedInstant(`${m[1]}T${m[2]}`, timeZone).getTime() + Number(m[3]) * 1000);
  } catch (e) {
    if (!(e instanceof WallTimeError)) throw e;
    if (m[2]!.startsWith("00:")) return dayStart(m[1]!, timeZone);
    return fail("failed", 200, "bad_time");
  }
}

/**
 * Every campaign of the account that isn't removed, in one call; `campaigns` is null on any stop (see CampaignsRead).
 * `timeZone` is the account's (source settings), for the start and end. A campaign missing here is marked REMOVED by
 * the writer (ad-campaigns.ts), which is why the query may leave removed ones out.
 * - Budget: amount_micros a day (period DAILY) or total_amount_micros for the whole run (CUSTOM_PERIOD), ÷ 1e6; a
 *   budget several campaigns share (`explicitly_shared`) comes back on each of them: never add budgets up.
 * - `objective` holds the channel type (SEARCH, SHOPPING, PERFORMANCE_MAX …); `deliveryStatus` Google's primary_status.
 * Ceiling: one stream, buffered. Google allows 10,000 campaigns an account; the 15 s call timeout is the limit.
 */
export async function fetchGoogleCampaigns(access: GoogleAccess, target: Target, timeZone: string, signal?: AbortSignal): Promise<CampaignsRead> {
  try {
    const rows = await search(access, target, CAMPAIGNS_QUERY, signal);
    return {
      campaigns: rows.map((r): CampaignRead => {
        const c = r.campaign;
        const id = c?.id;
        if (typeof id !== "string" && typeof id !== "number") return fail("failed", 200, "bad_row");
        const b = r.campaignBudget;
        const period = b?.period === "DAILY" ? ("DAILY" as const) : b?.period === "CUSTOM_PERIOD" ? ("LIFETIME" as const) : null;
        const amount = decimal(period === "DAILY" ? b?.amountMicros : period === "LIFETIME" ? b?.totalAmountMicros : 0).div(1_000_000);
        const budget = amount.isZero() ? null : twoPlaces(amount);
        return {
          campaignId: String(id),
          name: typeof c?.name === "string" ? c.name : "",
          status: campaignStatus(c?.status),
          platformStatus: String(c?.status),
          deliveryStatus: enumName(c?.primaryStatus),
          objective: enumName(c?.advertisingChannelType),
          budget,
          budgetPeriod: budget ? period : null,
          budgetShared: budget !== null && b?.explicitlyShared === true,
          startAt: campaignTime(c?.startDateTime, timeZone),
          endAt: campaignTime(c?.endDateTime, timeZone, true),
        };
      }),
    };
  } catch (e) {
    if (!(e instanceof GoogleAdsStop)) throw e;
    return { campaigns: null, stoppedReason: e.reason };
  }
}

/** A Google Ads account the picker can offer. `viaManager`: the manager to send as login-customer-id, or null. */
export type GoogleAdAccount = { id: string; name: string; currency: string; timeZone: string; viaManager: string | null; testAccount: boolean };

/** Picker ceilings: seeds listed, sub-managers followed, accounts offered, and the whole list's time. */
export const MAX_SEEDS = 20;
export const MAX_SUB_MANAGERS = 10;
export const MAX_GOOGLE_AD_ACCOUNTS = 50;
const LIST_DEADLINE_MS = 30_000;

/**
 * More accounts than MAX_GOOGLE_AD_ACCOUNTS: refused like Meta's (owner question 3). Also more seeds than MAX_SEEDS or
 * sub-managers than MAX_SUB_MANAGERS: the list would leave accounts out, so it is refused rather than shown short
 * (`partial`: `count` is then only what was seen before stopping).
 */
export class TooManyGoogleAdAccounts extends Error {
  constructor(readonly count: number, partial = false) {
    super(partial
      ? `This Google login reaches more ad accounts than can be listed here (at most ${MAX_GOOGLE_AD_ACCOUNTS}). Use a login with only this business's accounts.`
      : `This Google login can reach ${count} ad accounts; at most ${MAX_GOOGLE_AD_ACCOUNTS} can be listed. Use a login with only this business's accounts.`);
  }
}

const CLIENTS_QUERY =
  "SELECT customer_client.id, customer_client.descriptive_name, customer_client.currency_code, customer_client.time_zone, customer_client.manager, customer_client.status, customer_client.level, customer_client.test_account FROM customer_client WHERE customer_client.level <= 1";

/**
 * The enabled, non-manager accounts this login can read: the ones it reaches directly (listAccessibleCustomers, at
 * most MAX_SEEDS) and, under each manager, its clients one level down, then one level further under at most
 * MAX_SUB_MANAGERS sub-managers. An account reached directly wins over the same one via a manager (no header needed).
 * Calls: 1 + one per seed + one per sub-manager, within LIST_DEADLINE_MS.
 * A seed Google refuses (account not enabled, no permission) is skipped; not-approved, reconnect, quota, failures and
 * the deadline stop the whole list (GoogleAdsStop). More than MAX_GOOGLE_AD_ACCOUNTS, more than MAX_SEEDS reached
 * directly (checked after the first call, so such a login costs one) or more than MAX_SUB_MANAGERS → TooManyGoogleAdAccounts.
 * Calls: at most 1 + MAX_SEEDS + MAX_SUB_MANAGERS = 31.
 */
export async function listGoogleAdAccounts(access: GoogleAccess, signal?: AbortSignal): Promise<GoogleAdAccount[]> {
  const deadline = AbortSignal.timeout(LIST_DEADLINE_MS);
  const sig = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const seeds = await listAccessibleCustomers(access, sig);
  if (seeds.length > MAX_SEEDS) throw new TooManyGoogleAdAccounts(seeds.length, true);
  const found = new Map<string, GoogleAdAccount>();
  const add = (a: GoogleAdAccount) => {
    const held = found.get(a.id);
    if (!held || (held.viaManager !== null && a.viaManager === null)) found.set(a.id, a);
  };
  const clients = async (customerId: string, login: string) => {
    try {
      return (await search(access, { customerId, loginCustomerId: login }, CLIENTS_QUERY, sig)).map((r) => r.customerClient ?? {});
    } catch (e) {
      if (e instanceof GoogleAdsStop && e.reason === "permission" && !e.flags.projectNotApproved) return null; // this seed only
      throw e;
    }
  };
  const account = (c: Record<string, unknown>, viaManager: string | null): GoogleAdAccount | null => {
    const id = String(c.id ?? "");
    if (!CUSTOMER_ID.test(id) || c.manager === true || c.status !== "ENABLED" || typeof c.currencyCode !== "string" || typeof c.timeZone !== "string") return null;
    return { id, name: typeof c.descriptiveName === "string" && c.descriptiveName ? c.descriptiveName : id, currency: c.currencyCode, timeZone: c.timeZone, viaManager, testAccount: c.testAccount === true };
  };
  const subs: { id: string; root: string }[] = [];
  for (const seed of seeds) {
    const rows = await clients(seed, seed);
    if (!rows) continue;
    for (const c of rows) {
      const level = String(c.level ?? "");
      if (level === "0") {
        const a = account(c, null);
        if (a) add(a);
      } else if (level === "1") {
        const id = String(c.id ?? "");
        if (c.manager === true) {
          if (CUSTOMER_ID.test(id) && !seeds.includes(id) && !subs.some((s) => s.id === id)) subs.push({ id, root: seed });
        } else {
          const a = account(c, seed);
          if (a) add(a);
        }
      }
    }
  }
  if (subs.length > MAX_SUB_MANAGERS) throw new TooManyGoogleAdAccounts(found.size, true);
  for (const sub of subs) {
    const rows = await clients(sub.id, sub.root);
    for (const c of rows ?? []) {
      if (String(c.level ?? "") !== "1") continue;
      const a = account(c, sub.root);
      if (a) add(a);
    }
  }
  if (found.size > MAX_GOOGLE_AD_ACCOUNTS) throw new TooManyGoogleAdAccounts(found.size);
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

// ---- who each campaign is shown to (the Ads tab's campaign panel) ---------------------------------------------------

/** A geo target's public name, country and type (query 3); cached for every brand by the caller. */
export type GeoName = { name: string; country: string | null; type: string | null };
/** Round 1 of the targeting read was refused by the daily count: nothing was sent. */
export class GoogleTargetingRefused extends Error {
  constructor() {
    super("google ads targeting refused by the daily count");
  }
}
export type GoogleTargetingHooks = {
  /** Has the account a Performance Max campaign (from the stored campaigns)? Then the signals are read too. */
  pmax: boolean;
  /** The names already cached, of these geo ids. A failure reads them from Google instead. */
  names: (ids: string[]) => Promise<Map<string, GeoName>>;
  /** The names read from Google this time, to be cached. */
  remember: (names: Map<string, GeoName>) => Promise<void>;
  /** Charges `calls` to the daily counts (google-ads-budget.ts "targeting"); false: refused, nothing added. */
  charge: (calls: number) => Promise<boolean>;
};

/** One query 3 or query 5 at most a read: the first IN_MAX ids; the rest show as places Google didn't name. */
const IN_MAX = 500;
const CRITERION_TYPES = new Set(["LOCATION", "PROXIMITY", "LOCATION_GROUP", "AGE_RANGE", "GENDER"]);
/** Google's age ranges; UNDETERMINED is dropped ("unknown age" is never shown). Any other value fails the read. */
const AGE_RANGES: Record<string, AgeSpan | null> = {
  AGE_RANGE_18_24: [18, 24], AGE_RANGE_25_34: [25, 34], AGE_RANGE_35_44: [35, 44], AGE_RANGE_45_54: [45, 54], AGE_RANGE_55_64: [55, 64], AGE_RANGE_65_UP: [65, null],
  AGE_RANGE_UNDETERMINED: null,
};
const ALL_AGES = Object.keys(AGE_RANGES).filter((k) => AGE_RANGES[k]);
const GENDERS: Record<string, "women" | "men" | null> = { FEMALE: "women", MALE: "men", UNDETERMINED: null };
const ALL_GENDERS = ["women", "men"] as const;
const MEANINGS: Record<string, AdsTargetingGroup["locationMeaning"]> = { PRESENCE: "in", PRESENCE_OR_INTEREST: "in_or_interested", SEARCH_INTEREST: "searching" };
const AUDIENCE = /^customers\/(\d{10})\/audiences\/\d+$/;
/** AgeSegment bounds Google allows; anything else fails the read. */
const SEGMENT_MIN = new Set([18, 25, 35, 45, 55, 65]);
const SEGMENT_MAX = new Set([24, 34, 44, 54, 64]);

const ageOf = (v: unknown) => {
  const name = typeof v === "string" ? v : "";
  if (!(name in AGE_RANGES)) return fail("failed", 200, "bad_age_range");
  return name;
};
const genderOf = (v: unknown) => {
  const name = typeof v === "string" ? v : "";
  if (!(name in GENDERS)) return fail("failed", 200, "bad_gender");
  return GENDERS[name];
};
const geoId = (v: unknown) => (typeof v === "string" ? /^geoTargetConstants\/(\d{1,19})$/.exec(v)?.[1] ?? null : null);

/** Criteria of one level (a campaign or an ad group), as read. */
type Criteria = {
  agesIn: Set<string>; agesOut: Set<string>; gendersIn: Set<string>; gendersOut: Set<string>;
  places: (string | AdsPlace)[]; excluded: (string | AdsPlace)[]; other: number;
};
const noCriteria = (): Criteria => ({ agesIn: new Set(), agesOut: new Set(), gendersIn: new Set(), gendersOut: new Set(), places: [], excluded: [], other: 0 });

/** One criterion row into its level's criteria. Geo ids stay ids until the names are known. */
function addCriterion(c: Criteria, k: Record<string, unknown> | undefined) {
  const type = String(k?.type ?? "");
  if (!CRITERION_TYPES.has(type)) return fail("failed", 200, "bad_criterion_type");
  const negative = k?.negative === true;
  if (type === "AGE_RANGE") {
    const a = ageOf((k?.ageRange as { type?: unknown } | undefined)?.type);
    if (AGE_RANGES[a]) (negative ? c.agesOut : c.agesIn).add(a);
  } else if (type === "GENDER") {
    const g = genderOf((k?.gender as { type?: unknown } | undefined)?.type);
    if (g) (negative ? c.gendersOut : c.gendersIn).add(g);
  } else if (type === "LOCATION") {
    const id = geoId((k?.location as { geoTargetConstant?: unknown } | undefined)?.geoTargetConstant);
    if (id) (negative ? c.excluded : c.places).push(id);
    else c.other++;
  } else if (type === "PROXIMITY") {
    const p = k?.proximity as { radius?: unknown; radiusUnits?: unknown; address?: { cityName?: unknown } } | undefined;
    const radius = Number(p?.radius);
    if (Number.isFinite(radius) && radius > 0) c.places.push({ kind: "radius", name: platformText(p?.address?.cityName) || null, radius, unit: p?.radiusUnits === "MILES" ? "mi" : "km" });
    else c.other++;
  } else c.other++; // LOCATION_GROUP: "near your business locations"; its geo targets can't be selected on v26
}

/** Remaining after negatives, from the positives if there are any (`base` the level above's remaining). */
function remaining(base: readonly string[], ins: Set<string>, outs: Set<string>) {
  return (ins.size ? base.filter((x) => ins.has(x)) : base).filter((x) => !outs.has(x));
}

/** Ages and genders of a level: `null` when nothing is left out; Google's "All ages except" when only negatives were set. */
function demographics(ages: string[], usedPositives: boolean, genders: string[]) {
  const all = ages.length === ALL_AGES.length;
  return {
    ages: all ? null : ages.map((a) => AGE_RANGES[a]!),
    agesExcluded: all || usedPositives ? [] : ALL_AGES.filter((a) => !ages.includes(a)).map((a) => AGE_RANGES[a]!),
    genders: genders.length === ALL_GENDERS.length ? null : (genders as ("women" | "men")[]),
  };
}

/**
 * Who each campaign of the account is shown to, in 2 to 5 calls charged per round as each round runs (hooks.charge):
 * - Round 1 (together; 2, or 3 with Performance Max): campaign criteria, ad group criteria, and asset group signals.
 *   Refused: GoogleTargetingRefused, nothing sent.
 * - Round 2 (together; 1 if geo names are missing, plus 1 if audiences came back): names of the first 500 missing geo
 *   targets, and the first 500 audiences. Refused: places show as unnamed and signals as "audiences set".
 * Groups: one campaign group per campaign (places, meaning, ages and genders after its negatives); a named group per
 * ad group with criteria of its own, kept only when it reads differently, which labels the campaign group "Other ad
 * groups"; for Performance Max one group per asset group with signals, carrying only the signals (hints, not limits).
 * `signal` is the read's deadline. Aborted in round 1 (nothing read yet), the read stops with GoogleAdsStop("failed",
 * {}, "deadline"): a slow Google, not evidence of a big account. Aborted after round 1 returned its rows, it stops with
 * code "deadline_after_rows", which the caller treats as too large. Round 2 isn't charged once the time is up.
 * Ceiling: each query is one buffered stream inside the deadline; query 2 is the largest (a row per ad group
 * criterion). Task 9 measures it on the largest account.
 */
export async function fetchGoogleTargeting(access: GoogleAccess, target: Target, hooks: GoogleTargetingHooks, signal?: AbortSignal): Promise<TargetingByCampaign> {
  if (!(await hooks.charge(hooks.pmax ? 3 : 2))) throw new GoogleTargetingRefused();
  const [campaignRows, adGroupRows, signalRows] = await Promise.all([
    search(access, target, CAMPAIGN_CRITERIA_QUERY, signal),
    search(access, target, AD_GROUP_CRITERIA_QUERY, signal),
    hooks.pmax ? search(access, target, SIGNALS_QUERY, signal) : Promise.resolve([] as Row[]),
  ]);

  const campaigns = new Map<string, { criteria: Criteria; meaning: AdsTargetingGroup["locationMeaning"] }>();
  const campaignOf = (r: Row) => {
    const id = r.campaign?.id;
    if (typeof id !== "string" && typeof id !== "number") return fail("failed", 200, "bad_row");
    let c = campaigns.get(String(id));
    if (!c) {
      const raw = (r.campaign?.geoTargetTypeSetting as { positiveGeoTargetType?: unknown } | undefined)?.positiveGeoTargetType;
      const meaning = typeof raw === "string" ? MEANINGS[raw] ?? null : null;
      if (raw !== undefined && !meaning) console.warn("[google-ads] targeting location meaning", enumName(raw));
      c = { criteria: noCriteria(), meaning };
      campaigns.set(String(id), c);
    }
    return c;
  };
  for (const r of campaignRows) addCriterion(campaignOf(r).criteria, r.campaignCriterion);
  const adGroups = new Map<string, { campaignId: string; name: string; paused: boolean; criteria: Criteria }>();
  for (const r of adGroupRows) {
    const id = String(r.adGroup?.id ?? "");
    const campaignId = String(r.campaign?.id ?? "");
    if (!id || !campaignId) return fail("failed", 200, "bad_row");
    let g = adGroups.get(id);
    if (!g) {
      g = { campaignId, name: platformText(r.adGroup?.name), paused: r.adGroup?.status === "PAUSED", criteria: noCriteria() };
      adGroups.set(id, g);
    }
    addCriterion(g.criteria, r.adGroupCriterion);
  }
  const assetGroups = new Map<string, { campaignId: string; name: string; paused: boolean; themes: Set<string>; audiences: string[] }>();
  for (const r of signalRows) {
    const id = String(r.assetGroup?.id ?? "");
    const campaignId = String(r.campaign?.id ?? "");
    if (!id || !campaignId) return fail("failed", 200, "bad_row");
    let g = assetGroups.get(id);
    if (!g) {
      g = { campaignId, name: platformText(r.assetGroup?.name), paused: r.assetGroup?.status === "PAUSED", themes: new Set(), audiences: [] };
      assetGroups.set(id, g);
    }
    const s = r.assetGroupSignal as { approvalStatus?: unknown; audience?: { audience?: unknown }; searchTheme?: { text?: unknown } } | undefined;
    const theme = platformText(s?.searchTheme?.text);
    if (theme && s?.approvalStatus !== "DISAPPROVED") g.themes.add(theme);
    const audience = s?.audience?.audience;
    // Another customer's audience can't be ours: dropped before it reaches a query.
    if (typeof audience === "string" && AUDIENCE.exec(audience)?.[1] === target.customerId && !g.audiences.includes(audience)) g.audiences.push(audience);
  }

  // Round 2: names not cached, and the audiences' details.
  const ids = [...new Set([...campaigns.values(), ...adGroups.values()].flatMap(({ criteria: c }) => [...c.places, ...c.excluded]).filter((p): p is string => typeof p === "string"))];
  const names = ids.length ? await hooks.names(ids).catch(() => new Map<string, GeoName>()) : new Map<string, GeoName>();
  const missing = ids.filter((id) => !names.has(id)).slice(0, IN_MAX);
  const audienceNames = [...new Set([...assetGroups.values()].flatMap((g) => g.audiences))].slice(0, IN_MAX);
  const round2 = (missing.length ? 1 : 0) + (audienceNames.length ? 1 : 0);
  const tooLarge = () => new GoogleAdsStop("failed", {}, "deadline_after_rows");
  if (round2 && signal?.aborted) throw tooLarge();
  let audienceRows: Row[] | null = null;
  if (round2 && (await hooks.charge(round2))) {
    const [geoRows, audRows] = await Promise.all([
      missing.length ? search(access, target, `SELECT geo_target_constant.id, geo_target_constant.name, geo_target_constant.country_code, geo_target_constant.target_type FROM geo_target_constant WHERE geo_target_constant.id IN (${missing.join(", ")})`, signal) : Promise.resolve([] as Row[]),
      audienceNames.length ? search(access, target, `SELECT audience.resource_name, audience.name, audience.status, audience.dimensions FROM audience WHERE audience.resource_name IN (${audienceNames.map((n) => `'${n}'`).join(", ")})`, signal) : Promise.resolve(null),
    ]).catch((e) => {
      throw e instanceof GoogleAdsStop && e.code === "deadline" ? tooLarge() : e;
    });
    const fresh = new Map<string, GeoName>();
    for (const r of geoRows) {
      const g = r.geoTargetConstant;
      const id = String(g?.id ?? "");
      const name = platformText(g?.name);
      if (!missing.includes(id) || !name) continue;
      const country = platformText(g?.countryCode);
      fresh.set(id, { name, country: /^[A-Z]{2}$/.test(country) ? country : null, type: platformText(g?.targetType) || null });
    }
    for (const [id, n] of fresh) names.set(id, n);
    if (fresh.size) await hooks.remember(fresh).catch(() => {});
    audienceRows = audRows;
  }

  const placesFrom = (list: (string | AdsPlace)[], other: number) => {
    const out: AdsPlace[] = [];
    let unnamed = other;
    for (const p of list) {
      if (typeof p !== "string") out.push(p);
      else {
        const n = names.get(p);
        if (!n) unnamed++;
        else if (n.type?.toLowerCase() === "country" && n.country) out.push({ kind: "country", code: n.country });
        else out.push({ kind: "named", name: n.name, country: n.country });
      }
    }
    return placesOf(out, unnamed);
  };

  const signalsByAudience = audienceRows ? audienceSignals(audienceRows, target.customerId) : null;
  const out: TargetingByCampaign = {};
  // Grouped by campaign once, so building the answer is linear in ad groups, not campaigns x ad groups.
  const byCampaign = <T extends { campaignId: string }>(m: Map<string, T>) => {
    const by = new Map<string, T[]>();
    for (const g of m.values()) by.set(g.campaignId, [...(by.get(g.campaignId) ?? []), g]);
    return by;
  };
  const adGroupsOf = byCampaign(adGroups);
  const assetGroupsOf = byCampaign(assetGroups);
  const campaignIds = new Set([...campaigns.keys(), ...adGroupsOf.keys(), ...assetGroupsOf.keys()]);
  for (const campaignId of campaignIds) {
    const c = campaigns.get(campaignId) ?? { criteria: noCriteria(), meaning: null };
    const cc = c.criteria;
    const cAges = remaining(ALL_AGES, cc.agesIn, cc.agesOut);
    const cGenders = remaining(ALL_GENDERS, cc.gendersIn, cc.gendersOut);
    const campaignGroup = openGroup({
      places: placesFrom(cc.places, cc.other),
      excluded: placesFrom(cc.excluded, 0),
      locationMeaning: c.meaning,
      ...demographics(cAges, cc.agesIn.size > 0, cGenders),
    });
    const campaignKey = mergeKey(campaignGroup);
    const named: AdsTargetingGroup[] = [];
    for (const g of adGroupsOf.get(campaignId) ?? []) {
      const own = g.criteria;
      const hasPlaces = own.places.length + own.other > 0;
      const group = openGroup({
        names: [g.name],
        paused: g.paused,
        places: hasPlaces ? placesFrom(own.places, own.other) : campaignGroup.places,
        // The campaign's negatives still apply, so an ad group's own add to them.
        excluded: own.excluded.length ? placesFrom([...new Set([...cc.excluded, ...own.excluded])], 0) : campaignGroup.excluded,
        locationMeaning: c.meaning,
        ...demographics(remaining(cAges, own.agesIn, own.agesOut), cc.agesIn.size > 0 || own.agesIn.size > 0, remaining(cGenders, own.gendersIn, own.gendersOut)),
      });
      if (mergeKey({ ...group, names: [] }) !== campaignKey) named.push(group);
    }
    if (named.length) campaignGroup.otherAdGroups = true;
    for (const g of assetGroupsOf.get(campaignId) ?? []) {
      const signals = assetGroupSignals(g, signalsByAudience);
      if (signals) named.push(openGroup({ names: [g.name], paused: g.paused, signals }));
    }
    out[campaignId] = mergeGroups([campaignGroup, ...named]);
  }
  return out;
}

/** What one audience adds to a signal: its name (customer-scoped audiences only), ages, genders and segments counted. */
type AudienceSignal = { name: string; ages: AgeSpan[]; genders: ("women" | "men")[]; segments: number };

/** Query 5's rows by resource name. REMOVED audiences are skipped; income, parental status and exclusions are ignored. */
function audienceSignals(rows: Row[], customerId: string): Map<string, AudienceSignal> {
  const out = new Map<string, AudienceSignal>();
  for (const r of rows) {
    const a = r.audience as { resourceName?: unknown; name?: unknown; status?: unknown; dimensions?: unknown } | undefined;
    const resource = typeof a?.resourceName === "string" ? a.resourceName : "";
    if (AUDIENCE.exec(resource)?.[1] !== customerId || a?.status === "REMOVED") continue;
    const s: AudienceSignal = { name: platformText(a?.name), ages: [], genders: [], segments: 0 };
    for (const d of (Array.isArray(a?.dimensions) ? a.dimensions : []) as { age?: { ageRanges?: unknown }; gender?: { genders?: unknown }; audienceSegments?: { segments?: unknown } }[]) {
      for (const span of (Array.isArray(d?.age?.ageRanges) ? d.age.ageRanges : []) as { minAge?: unknown; maxAge?: unknown }[]) {
        const min = Number(span?.minAge);
        const max = span?.maxAge === undefined ? null : Number(span.maxAge);
        if (!SEGMENT_MIN.has(min) || (max !== null && (!SEGMENT_MAX.has(max) || max < min))) return fail("failed", 200, "bad_age_segment");
        s.ages.push([min, max]);
      }
      for (const g of Array.isArray(d?.gender?.genders) ? d.gender.genders : []) {
        const name = GENDERS[String(g)];
        if (name === undefined) return fail("failed", 200, "bad_gender");
        if (name && !s.genders.includes(name)) s.genders.push(name);
      }
      if (Array.isArray(d?.audienceSegments?.segments)) s.segments += d.audienceSegments.segments.length;
    }
    out.set(resource, s);
  }
  return out;
}

/** One asset group's signals, or null when it has none. `byAudience` null: the audiences couldn't be read. */
function assetGroupSignals(g: { themes: Set<string>; audiences: string[] }, byAudience: Map<string, AudienceSignal> | null): AdsSignals | null {
  if (!g.themes.size && !g.audiences.length) return null;
  const themes = [...g.themes].sort((a, b) => a.localeCompare(b, "en"));
  const found = byAudience ? g.audiences.map((n) => byAudience.get(n)).filter((a): a is AudienceSignal => Boolean(a)) : [];
  const key = (s: AgeSpan) => `${s[0]}-${s[1]}`;
  const ages = [...new Map(found.flatMap((a) => a.ages).map((s) => [key(s), s] as const)).values()].sort((a, b) => a[0] - b[0]);
  const genders = ALL_GENDERS.filter((x) => found.some((a) => a.genders.includes(x)));
  const audienceNames = [...new Set(found.map((a) => a.name).filter(Boolean))].sort((a, b) => a.localeCompare(b, "en"));
  const segments = found.reduce((n, a) => n + a.segments, 0);
  const unread = g.audiences.length > 0 && !byAudience;
  // Audiences read but none left anything to show (removed, unnamed, only ignored dimensions): no signal line at all.
  if (!themes.length && !ages.length && !genders.length && !audienceNames.length && !segments && !unread) return null;
  return {
    ages: ages.length ? ages : null,
    genders: genders.length ? genders : null,
    audienceNames: audienceNames.slice(0, MAX_AUDIENCES),
    segments,
    searchThemes: themes.slice(0, MAX_THEMES),
    moreThemes: Math.max(0, themes.length - MAX_THEMES),
    ...(unread ? { audiencesUnread: true } : {}),
  };
}

const CAMPAIGN_CRITERIA_QUERY =
  "SELECT campaign.id, campaign.advertising_channel_type, campaign.geo_target_type_setting.positive_geo_target_type, campaign_criterion.type, campaign_criterion.negative, campaign_criterion.location.geo_target_constant, campaign_criterion.proximity.radius, campaign_criterion.proximity.radius_units, campaign_criterion.proximity.address.city_name, campaign_criterion.age_range.type, campaign_criterion.gender.type FROM campaign_criterion WHERE campaign.status != 'REMOVED' AND campaign_criterion.status = 'ENABLED' AND campaign_criterion.type IN ('LOCATION', 'PROXIMITY', 'LOCATION_GROUP', 'AGE_RANGE', 'GENDER')";
const AD_GROUP_CRITERIA_QUERY =
  "SELECT campaign.id, ad_group.id, ad_group.name, ad_group.status, ad_group_criterion.type, ad_group_criterion.negative, ad_group_criterion.age_range.type, ad_group_criterion.gender.type, ad_group_criterion.location.geo_target_constant FROM ad_group_criterion WHERE campaign.status != 'REMOVED' AND ad_group.status != 'REMOVED' AND ad_group_criterion.status = 'ENABLED' AND ad_group_criterion.type IN ('AGE_RANGE', 'GENDER', 'LOCATION')";
const SIGNALS_QUERY =
  "SELECT campaign.id, asset_group.id, asset_group.name, asset_group.status, asset_group_signal.approval_status, asset_group_signal.audience.audience, asset_group_signal.search_theme.text FROM asset_group_signal WHERE campaign.status != 'REMOVED' AND asset_group.status != 'REMOVED' AND campaign.advertising_channel_type = 'PERFORMANCE_MAX'";

// ---- the products each campaign advertised (the campaign panel's Products section) ---------------------------------

/**
 * The products read's per-call options: Google warns these views "can take longer … for accounts with a large number
 * of products", so 60 s a call and 1 retry (a call is charged once, and may make 2 requests), and a 50 MB answer cap.
 */
export const PRODUCT_SEARCH = { timeoutMs: 60_000, retries: 1, maxBytes: 50_000_000 } as const;
/** More rows than this in one query stops the read as "capped" (the count is logged, never values). */
export const MAX_PRODUCT_ROWS = 100_000;
/** The longest item id or handle kept; longer ones are skipped and counted. AdCampaignProduct.itemKey holds ≤200. */
export const MAX_PRODUCT_KEY = 200;
const PRODUCT_METRICS = "metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions, metrics.conversions_value";
// `metrics.clicks > 0` is the documented retail-reporting pattern and the cheapest volume cut: a product with
// impressions but no clicks has no cost, so it would rank last anyway. It is lost only from campaigns with fewer than
// 200 clicked products: accepted. No channel or status filter: the worker keeps campaigns from its stored rows. The
// date filter without selecting the date is Google's documented pattern; both windows end yesterday, in the account's zone.
const SHOPPING_30_QUERY = `SELECT campaign.id, segments.product_item_id, segments.product_title, ${PRODUCT_METRICS} FROM shopping_performance_view WHERE segments.date DURING LAST_30_DAYS AND metrics.clicks > 0`;
const SHOPPING_7_QUERY = `SELECT campaign.id, segments.product_item_id, ${PRODUCT_METRICS} FROM shopping_performance_view WHERE segments.date DURING LAST_7_DAYS AND metrics.clicks > 0`;
const landingQuery = (during: "LAST_30_DAYS" | "LAST_7_DAYS") =>
  `SELECT campaign.id, landing_page_view.unexpanded_final_url, ${PRODUCT_METRICS} FROM landing_page_view WHERE segments.date DURING ${during} AND metrics.clicks > 0`;

/** One window's figures for a product: money and conversions as 2-place strings (rounded once), counts whole. */
export type ProductFigures = { cost: string; clicks: number; impressions: number; conversions: string; conversionValue: string };
/**
 * One product of one campaign. SHOPPING: `key` the item id, trimmed and lowercased; `host` null; `title` Google's (from
 * the 30-day read; raw text through cleanText, ≤150). URL: `key` the product handle and `host` its page's host (no
 * www): never a full URL, nothing here contains "http".
 */
export type GoogleProductRow = { campaignId: string; source: "SHOPPING" | "URL"; key: string; host: string | null; title: string | null; last30: ProductFigures; last7: ProductFigures };

/**
 * A product page's host (without www) and handle (`/products/<handle>`, decoded, lowercased), or null when the URL has
 * no handle or won't parse. The one handle rule for both sides of the match (server/data/ad-products-match.ts): the
 * host equals `new URL(siteLink(url)).host` (server/catalog/sync.ts), written here without importing sync.ts, which
 * would bring the database into this pure client.
 */
export function productPage(url: string | null): { host: string; handle: string } | null {
  const raw = handleOf(url);
  if (!raw || !url) return null;
  let handle = raw;
  try {
    handle = decodeURIComponent(raw).toLowerCase();
  } catch {
    // a broken escape keeps the raw (lowercased) handle
  }
  try {
    return { host: new URL(url).host.toLowerCase().replace(/^www\./, ""), handle };
  } catch {
    return null;
  }
}

type RawFigures = { micros: Prisma.Decimal; clicks: number; impressions: number; conversions: Prisma.Decimal; value: Prisma.Decimal };
const noFigures = (): RawFigures => ({ micros: new Prisma.Decimal(0), clicks: 0, impressions: 0, conversions: new Prisma.Decimal(0), value: new Prisma.Decimal(0) });
const rounded = (f: RawFigures): ProductFigures => ({
  cost: twoPlaces(f.micros.div(1_000_000)), clicks: f.clicks, impressions: f.impressions, conversions: twoPlaces(f.conversions), conversionValue: twoPlaces(f.value),
});

/**
 * What each campaign of the account advertised over the last 30 and 7 days, in 2 or 4 calls one after another:
 * Shopping and Performance Max products (shopping_performance_view, S30 then S7) when `kinds.shopping`, the product
 * pages ads link to (landing_page_view, L30 then L7) when `kinds.links`. The caller charges the calls first.
 * - Sums: raw figures per (campaign, key) (cost_micros, conversions, value), rounded once at the end with twoPlaces,
 *   as fetchGoogleAdWindow does; clicks and impressions are integers. A bad number or campaign id fails the read.
 * - Shopping title: S30 only (selecting it splits rows by title); per key the title of the costliest row, on a tie the
 *   alphabetically first.
 * - URL: rows summed per (campaign, host, handle) through productPage; a URL without a handle or a handle over 200
 *   characters is skipped and counted (numbers only in the log). The URL itself is dropped here.
 * - Midnight between the two windows: S30 and S7 are separate calls, so if the account's midnight falls between them
 *   the windows end on different days; a key only in the 7-day answer then has 30-day figures of 0. Accepted.
 * - Stops: any GoogleAdsStop gives `{ rows: null, stoppedReason }`; nothing partial is returned.
 * Ceiling: each query is one buffered stream; past MAX_PRODUCT_ROWS rows or PRODUCT_SEARCH.maxBytes (50 MB) the read
 * stops as "capped" and the caller keeps its old rows. Task 9's probe measures rows and seconds on the largest account
 * and replaces these figures. Upgrade: one query per campaign.
 */
export async function fetchGoogleProducts(
  access: GoogleAccess, target: Target, kinds: { shopping: boolean; links: boolean }, signal: AbortSignal,
): Promise<{ rows: GoogleProductRow[] } | { rows: null; stoppedReason: StopReason }> {
  const out = new Map<string, { row: Omit<GoogleProductRow, "last30" | "last7">; w30: RawFigures; w7: RawFigures; best: { micros: Prisma.Decimal; title: string } | null }>();
  const skipped = { empty: 0, long: 0, noHandle: 0 };
  const read = async (query: string) => {
    const rows = await search(access, target, query, signal, PRODUCT_SEARCH);
    if (rows.length > MAX_PRODUCT_ROWS) {
      console.error("[google-ads] products capped", rows.length);
      throw new GoogleAdsStop("capped", {}, "too_many_rows");
    }
    return rows;
  };
  const add = (r: Row, source: GoogleProductRow["source"], window: 30 | 7) => {
    const id = r.campaign?.id;
    if (typeof id !== "string" && typeof id !== "number") return fail("failed", 200, "bad_row");
    let key: string;
    let host: string | null = null;
    if (source === "SHOPPING") {
      const item = r.segments?.productItemId;
      key = typeof item === "string" || typeof item === "number" ? String(item).trim().toLowerCase() : "";
      if (!key) return void skipped.empty++;
    } else {
      const page = productPage(typeof r.landingPageView?.unexpandedFinalUrl === "string" ? r.landingPageView.unexpandedFinalUrl : null);
      if (!page) return void skipped.noHandle++;
      key = page.handle;
      host = page.host;
    }
    if (key.length > MAX_PRODUCT_KEY) return void skipped.long++;
    const mapKey = `${id}\u0000${source}\u0000${host ?? ""}\u0000${key}`;
    let e = out.get(mapKey);
    if (!e) {
      e = { row: { campaignId: String(id), source, key, host, title: null }, w30: noFigures(), w7: noFigures(), best: null };
      out.set(mapKey, e);
    }
    const f = window === 30 ? e.w30 : e.w7;
    const micros = decimal(r.metrics?.costMicros);
    f.micros = f.micros.plus(micros);
    f.clicks += whole(r.metrics?.clicks);
    f.impressions += whole(r.metrics?.impressions);
    f.conversions = f.conversions.plus(decimal(r.metrics?.conversions));
    f.value = f.value.plus(decimal(r.metrics?.conversionsValue));
    const raw = r.segments?.productTitle;
    const title = source === "SHOPPING" && window === 30 && typeof raw === "string" ? cleanText(raw, 150) : "";
    if (title && (!e.best || micros.gt(e.best.micros) || (micros.eq(e.best.micros) && title < e.best.title))) e.best = { micros, title };
  };
  try {
    if (kinds.shopping) {
      for (const r of await read(SHOPPING_30_QUERY)) add(r, "SHOPPING", 30);
      for (const r of await read(SHOPPING_7_QUERY)) add(r, "SHOPPING", 7);
    }
    if (kinds.links) {
      for (const r of await read(landingQuery("LAST_30_DAYS"))) add(r, "URL", 30);
      for (const r of await read(landingQuery("LAST_7_DAYS"))) add(r, "URL", 7);
    }
  } catch (e) {
    if (!(e instanceof GoogleAdsStop)) throw e;
    return { rows: null, stoppedReason: e.reason };
  }
  if (skipped.empty || skipped.long || skipped.noHandle) console.warn("[google-ads] products skipped", skipped.empty, skipped.long, skipped.noHandle);
  return { rows: [...out.values()].map((e) => ({ ...e.row, title: e.best?.title ?? null, last30: rounded(e.w30), last7: rounded(e.w7) })) };
}
