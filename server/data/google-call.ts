import type { StopReason } from "./ad-window";
import type { AccountProblemId } from "@/shared";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";

/**
 * One call to a Google API for a sync: the renew and retry rules Google Ads has, with the meaning of each answer left
 * to the caller's `classify`. Pure: no database. Logs hold only our reason, the HTTP status and a code name: never a
 * URL, a token or Google's text.
 *
 * - The token is read once (`access.current()`); a ReconnectNeeded there is a "reconnect" stop.
 * - "auth" (a 401, say): renewed once (`access.renew()`) and asked again. A renew that throws ReconnectNeeded →
 *   "reconnect"; a second "auth" → "failed" (`unauthenticated_after_renew`), not reconnect: accessToken hands back the
 *   old token on a network blip, so the job retries.
 * - "retry", and network errors and timeouts (status 0): asked again `retries` times after RETRY_WAITS_MS, then
 *   "failed" with the "provider-down" cause.
 * - A 2xx that isn't JSON → "failed" (`bad_json`); an answer longer than `maxBytes` → "capped" (`too_many_bytes`);
 *   the caller's `signal` aborting → "failed" (`deadline`).
 * - Any other stop `classify` returns is logged and thrown as it is.
 * - Redirects are refused, so the token is never sent on.
 */

export type GoogleAccess = { current(): Promise<string>; renew(): Promise<string> };

/** Waits before each retry. Tests set them to 0. */
export const RETRY_WAITS_MS = [1_000, 4_000];
const TIMEOUT_MS = 15_000;
const RETRIES = 2;

/** A stop the caller throws: our reason, and the code name logged with it. */
export type GoogleStop = Error & { readonly reason: StopReason; readonly code: string | null };

export type GoogleFetchRules<S extends GoogleStop> = {
  /** The log prefix, e.g. "[google-ads]". */
  log: string;
  /** An HTTP answer (status 0: none) as null (fine), "auth" (renew and ask again), "retry", or a stop. */
  classify(status: number, body: unknown): null | "auth" | "retry" | S;
  /** Builds the stops googleFetch makes itself. */
  stop(reason: StopReason, code: string | null, problem?: AccountProblemId): S;
  /** Google's code name in an answer, for the log when retries run out. */
  codeOf?(body: unknown): string | null;
  /** The known cause a second "auth" names. */
  authProblem?(body: unknown): AccountProblemId | undefined;
  /** More words for the log of a stop `classify` returned (Google's retry delay, say). */
  logExtra?(body: unknown): string[];
  timeoutMs?: number;
  retries?: number;
  maxBytes?: number;
};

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
 * Asks `url` with `init` (its headers get `authorization` first) and returns the parsed JSON body. Throws the rules'
 * stops, or whatever `access` throws that isn't ReconnectNeeded.
 */
export async function googleFetch<S extends GoogleStop>(
  access: GoogleAccess,
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string },
  signal: AbortSignal | undefined,
  rules: GoogleFetchRules<S>,
): Promise<unknown> {
  const timeoutMs = rules.timeoutMs ?? TIMEOUT_MS;
  const maxRetries = rules.retries ?? RETRIES;
  const fail = (reason: StopReason, status: number, code: string | null, problem?: AccountProblemId): never => {
    console.error(rules.log, reason, status, code);
    throw rules.stop(reason, code, problem);
  };
  let token: string;
  try {
    token = await access.current();
  } catch (e) {
    if (e instanceof ReconnectNeeded) throw rules.stop("reconnect", null);
    throw e;
  }
  let renewed = false;
  let retries = 0;
  for (;;) {
    let status = 0;
    let body: unknown = null;
    let text: string | null = null;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      const res = await fetch(url, {
        ...init,
        headers: { authorization: `Bearer ${token}`, ...init.headers },
        // "error": an answer that redirects elsewhere never gets the token sent on.
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      status = res.status;
      text = await res.text();
    } catch {
      if (signal?.aborted) throw rules.stop("failed", "deadline");
      status = 0;
    }
    if (text !== null) {
      if (rules.maxBytes !== undefined && text.length > rules.maxBytes) {
        console.error(`${rules.log} capped`, status, text.length);
        throw rules.stop("capped", "too_many_bytes");
      }
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined; // not JSON
      }
    }
    if (status >= 200 && status < 300 && body === undefined) return fail("failed", status, "bad_json");
    const outcome = rules.classify(status, body);
    if (outcome === null) return body;
    if (outcome === "auth") {
      if (renewed) return fail("failed", status, "unauthenticated_after_renew", rules.authProblem?.(body));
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
        if (signal?.aborted) throw rules.stop("failed", "deadline");
        retries++;
        continue;
      }
      return fail("failed", status, rules.codeOf?.(body) ?? null, "provider-down");
    }
    console.error(rules.log, outcome.reason, status, outcome.code, ...(rules.logExtra?.(body) ?? []));
    throw outcome;
  }
}
