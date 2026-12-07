import type { SyncStop } from "@/server/data/sync-stop";
import { googleAdsApi, GOOGLE_ADS_VERSION } from "@/server/integrations/google-ads-api";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";

/**
 * Google Ads API client (REST, v26). Pure: it takes an access pair and returns rows; it never touches the database.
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
type StopReason = Exclude<SyncStop, "missing_scope">;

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
  if (!/\/customers(:listAccessibleCustomers|\/\d{10}\/googleAds:searchStream)$/.test(url)) throw new Error("google ads: only read calls are allowed");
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
      const res = await fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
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
