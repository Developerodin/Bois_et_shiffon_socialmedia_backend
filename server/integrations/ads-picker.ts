import type { IntegrationConnection } from "@prisma/client";
import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { GoogleAdsStop, PROJECT_NOT_APPROVED } from "@/server/data/google-ads";
import { STATUS_PROBLEMS, type MetaReadError } from "@/server/data/meta-ads";
import { GOOGLE_ADS_NOT_SET_UP, ProviderError } from "@/server/integrations/providers";
import { ReconnectNeeded } from "@/server/services/connections";
import { problemOf } from "@/server/services/reconnect-needed";
import { markedCause } from "@/server/services/stored-credentials";
import { ACCOUNT_PROBLEMS, type AccountProblemId } from "@/shared";

/**
 * What the live reads of an ad or analytics account share (the pickers in meta-ads.ts and google-ads.ts, the website
 * report, the Meta breakdown): their error, its problem response, and their rate limits. The platform's own text never reaches an answer.
 */
export class AdsPickerError extends Error {
  /** `problem`: the known cause, sent beside the message (adsProblem). */
  constructor(message: string, readonly status: number, readonly problem?: AccountProblemId) {
    super(message);
  }
}

/**
 * A picker route's error as its problem response. `platform`: the label people read and the error type's slug. `cause`:
 * why, when known; a web that doesn't know the key, or the id, shows `detail`. Nothing is reported or notified here.
 */
export function adsProblem(error: unknown, platform: { label: string; slug: string }) {
  const problem = problemOf(error);
  const cause = problem && { cause: problem };
  if (error instanceof AdsPickerError) {
    return problemResponse({ type: `https://api.brandpilot/errors/${platform.slug}`, title: error.status === 404 ? "Not found" : platform.label, status: error.status, detail: error.message, ...cause });
  }
  if (error instanceof ReconnectNeeded) {
    return problemResponse({ type: "https://api.brandpilot/errors/reconnect", title: "Reconnect needed", status: 409, detail: `${platform.label} access expired. Reconnect it in Connections.`, ...cause });
  }
  // The login's access couldn't be renewed just now (accessToken): our own fixed answer, as for any read that got none.
  if (error instanceof ProviderError) {
    return problemResponse({ type: `https://api.brandpilot/errors/${platform.slug}`, title: platform.label, status: 502, detail: `${platform.label} didn't answer. Try again in a minute.`, ...cause });
  }
  return fromAccessError(error);
}

/** A brand's live report reads an hour, everyone together: they spend the same allowance as its daily sync. */
export async function brandReadLimit(key: string, asked: string, message = `${asked} has been asked for many date ranges. Try again in an hour.`) {
  if (!(await hitRateLimit(key, 60, 3_600_000)).allowed) throw new AdsPickerError(message, 429);
}

/**
 * One allowance per ad account for the live Meta reads (the breakdown: 4 calls, reach: 3, a campaign's ads: 3 and up to 17 more), counted in calls and shared
 * by every brand on that `act_`, so several brands can't spend one account's Meta quota between them (S-M2). A
 * refused read adds nothing. Ceiling: 120 booked calls an hour per account, under Meta's default-tier insights quota
 * (600 + 400 × active ads an hour), though a campaign's ad pictures are up to 24 of Meta's calls booked as one; the daily syncs keep their share. Upgrade path: read Meta's usage headers here.
 */
export async function adsLiveLimit(accountId: string, calls: number) {
  if (!(await hitRateLimit(`ads-live:META:${accountId}`, 120, 3_600_000, calls, undefined, true)).allowed) {
    throw new AdsPickerError("Meta has been asked about this ad account too often. Try again in an hour.", 429);
  }
}

/**
 * For a live read's `catch`: a login refused without a cause gets the one its account was marked with (accessToken has
 * just marked it, or a sync did before), so the page says what Connections says. None: a disconnected account, or one
 * an older version marked.
 */
export const refusedLogin = (conn: Pick<IntegrationConnection, "id" | "workspaceId" | "brandId">) => async (e: unknown): Promise<never> => {
  if (!(e instanceof ReconnectNeeded) || e.problem) throw e;
  throw new ReconnectNeeded(e.message, await markedCause(conn, conn.id).catch(() => undefined));
};

/** Causes that say how the account itself is, which only a sync reads (the account's status). */
const ACCOUNT_STATE = new Set<unknown>([...Object.values(STATUS_PROBLEMS), "google-ads-suspended"]);
/**
 * A live read is refused without the account's status, so an unpaid or disabled account looks like a missing permission.
 * For such a refusal the status its last sync found (`lastResult`, the source's) is the cause.
 */
function refusedAccount(problem: AccountProblemId | undefined, lastResult: unknown): AccountProblemId | undefined {
  const last = lastResult as { reason?: unknown; cause?: AccountProblemId } | null | undefined;
  return (problem === "meta-permission" || problem === "google-ads-inactive") && last?.reason && ACCOUNT_STATE.has(last.cause) ? last.cause : problem;
}

/** A live Meta read's stop as people's answer: fixed text only, never Meta's. `lastResult`: the source's, see refusedAccount. */
export function metaReadError(e: MetaReadError, lastResult?: unknown): never {
  if (e.reason === "reconnect") throw new ReconnectNeeded("Meta's access expired", e.problem);
  if (e.reason === "permission") {
    const problem = refusedAccount(e.problem, lastResult);
    // Reconnecting only helps with a missing permission.
    throw new AdsPickerError(problem && problem !== "meta-permission" ? ACCOUNT_PROBLEMS[problem].text : "This Meta login can't read the ad account any more. Reconnect Meta Ads.", 409, problem);
  }
  if (e.reason === "rate_limited") throw new AdsPickerError("Meta is busy. Try again in a few minutes.", 503, "provider-busy");
  throw new AdsPickerError("Meta didn't answer. Try again in a minute.", 502, e.problem);
}

/** The cause a Google stop names, for people's answers. Not ours: ACTION_NOT_PERMITTED, which sets the same flag. */
export const googleProblem = (e: GoogleAdsStop) => (e.code === PROJECT_NOT_APPROVED ? "ours" : e.reason === "rate_limited" ? "provider-busy" : e.problem);

/**
 * A live Google read's stop as people's answer (the targeting read): fixed text only, never an id, a name or Google's
 * code. The account picker keeps its own pickerError (google-ads.ts), so its answers don't change; it can adopt this
 * in a later change.
 */
export function googleReadError(e: GoogleAdsStop, lastResult?: unknown): never {
  const problem = refusedAccount(googleProblem(e), lastResult);
  if (e.reason === "reconnect") throw new ReconnectNeeded("Google's access expired");
  if (e.flags.disabled) throw new AdsPickerError("This ad account is disabled in Google Ads.", 409, problem);
  if (e.flags.projectNotApproved) throw new AdsPickerError(GOOGLE_ADS_NOT_SET_UP, 503, problem);
  if (e.reason === "permission") throw new AdsPickerError("This Google login can't read the ad account any more.", 409, problem);
  if (e.reason === "rate_limited") throw new AdsPickerError("Google is busy. Try again in a few minutes.", 503, problem);
  throw new AdsPickerError("Google didn't answer. Try again in a minute.", 502, problem);
}

/** `perMin` picker calls a minute per key (brand and person); over it, a 429 naming who is asked too often. */
export async function adsPickerLimit(key: string, perMin: number, asked: string) {
  if (!(await hitRateLimit(key, perMin, 60_000)).allowed) {
    throw new AdsPickerError(`${asked} is being asked too often. Wait a minute and try again.`, 429);
  }
}
