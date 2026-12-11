import { Prisma } from "@prisma/client";
import type { AdWindow, CampaignDay, CampaignRead, CampaignsRead, StopReason } from "./ad-window";
import { DAY_MS, dayStart, WallTimeError, zonedInstant } from "@/server/content/offer-checks";
import { googleAdsApi, GOOGLE_ADS_VERSION } from "@/server/integrations/google-ads-api";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";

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
    return new GoogleAdsStop("permission", flags, name);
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One Google Ads call with the renew-on-401 and retry rules above. Returns the parsed JSON body (the stream's array
 * for searchStream). Throws GoogleAdsStop for every stop, a plain Error for a bug (bad id, bad URL).
 */
export async function googleAdsCall(access: GoogleAccess, req: Request, signal?: AbortSignal): Promise<unknown> {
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
      const timeout = AbortSignal.timeout(TIMEOUT_MS);
      // redirect "error": an answer that redirects elsewhere never gets the token sent on.
      const res = await fetch(url, { ...init, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      status = res.status;
      const text = await res.text();
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined; // not JSON
      }
    } catch {
      if (signal?.aborted) throw new GoogleAdsStop("failed", {}, "deadline");
      status = 0;
    }
    if (status >= 200 && status < 300 && body === undefined) return fail("failed", status, "bad_json");
    const outcome = classify(status, body);
    if (outcome === null) return body;
    if (outcome === "auth") {
      if (renewed) return fail("failed", status, "unauthenticated_after_renew");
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
      if (retries < RETRIES) {
        await sleep(RETRY_WAITS_MS[retries] ?? 0);
        retries++;
        continue;
      }
      return fail("failed", status, errorCode(body) ? `${errorCode(body)!.group}.${errorCode(body)!.name}` : null);
    }
    const delay = errorCode(body)?.retryDelay;
    console.error("[google-ads]", outcome.reason, status, outcome.code, ...(delay ? [`retry ${delay}`] : []));
    throw outcome;
  }
}

function fail(reason: StopReason, status: number, code: string | null): never {
  console.error("[google-ads]", reason, status, code);
  throw new GoogleAdsStop(reason, {}, code);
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
export async function search(access: GoogleAccess, target: Target, query: string, signal?: AbortSignal): Promise<Row[]> {
  const body = await googleAdsCall(access, { ...target, query }, signal);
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

export type GoogleCustomer = { currency: string; timeZone: string; enabled: boolean; testAccount: boolean };

/** The account's currency, zone, status and test flag (one call). */
export async function readCustomer(access: GoogleAccess, target: Target, signal?: AbortSignal): Promise<GoogleCustomer> {
  const [row] = await search(access, target, "SELECT customer.currency_code, customer.time_zone, customer.status, customer.test_account FROM customer LIMIT 1", signal);
  const c = row?.customer;
  if (typeof c?.currencyCode !== "string" || typeof c?.timeZone !== "string") return fail("failed", 200, "no_customer");
  return { currency: c.currencyCode, timeZone: c.timeZone, enabled: c.status === "ENABLED", testAccount: c.testAccount === true };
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
 */
export async function fetchGoogleAdWindow(access: GoogleAccess, target: Target, from: string, to: string, signal?: AbortSignal): Promise<AdWindow> {
  const all = daysBetween(from, to);
  const out: AdWindow = { days: [], currency: null, timeZone: null };
  try {
    const customer = await readCustomer(access, target, signal);
    out.currency = customer.currency;
    out.timeZone = customer.timeZone;
    if (!customer.enabled) return { ...out, stoppedReason: "permission", disabled: true };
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
    return { ...out, days: [], stoppedReason: e.reason, ...(e.flags.disabled ? { disabled: true as const } : {}) };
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
