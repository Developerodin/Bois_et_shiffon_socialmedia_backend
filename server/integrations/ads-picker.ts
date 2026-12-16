import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { GoogleAdsStop } from "@/server/data/google-ads";
import type { MetaReadError } from "@/server/data/meta-ads";
import { GOOGLE_ADS_NOT_SET_UP, ProviderError } from "@/server/integrations/providers";
import { ReconnectNeeded } from "@/server/services/connections";

/**
 * What the live reads of an ad or analytics account share (the pickers in meta-ads.ts and google-ads.ts, the website
 * report, the Meta breakdown): their error, its problem response, and their rate limits. The platform's own text never reaches an answer.
 */
export class AdsPickerError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** A picker route's error as its problem response. `platform`: the label people read and the error type's slug. */
export function adsProblem(error: unknown, platform: { label: string; slug: string }) {
  if (error instanceof AdsPickerError) {
    return problemResponse({ type: `https://api.brandpilot/errors/${platform.slug}`, title: error.status === 404 ? "Not found" : platform.label, status: error.status, detail: error.message });
  }
  if (error instanceof ReconnectNeeded) {
    return problemResponse({ type: "https://api.brandpilot/errors/reconnect", title: "Reconnect needed", status: 409, detail: `${platform.label} access expired. Reconnect it in Connections.` });
  }
  // The login's access couldn't be renewed just now (accessToken): our own fixed answer, as for any read that got none.
  if (error instanceof ProviderError) {
    return problemResponse({ type: `https://api.brandpilot/errors/${platform.slug}`, title: platform.label, status: 502, detail: `${platform.label} didn't answer. Try again in a minute.` });
  }
  return fromAccessError(error);
}

/** A brand's live report reads an hour, everyone together: they spend the same allowance as its daily sync. */
export async function brandReadLimit(key: string, asked: string, message = `${asked} has been asked for many date ranges. Try again in an hour.`) {
  if (!(await hitRateLimit(key, 60, 3_600_000)).allowed) throw new AdsPickerError(message, 429);
}

/**
 * One allowance per ad account for the live Meta reads (the breakdown: 4 calls, reach: 3), counted in calls and shared
 * by every brand on that `act_`, so several brands can't spend one account's Meta quota between them (S-M2). A
 * refused read adds nothing. Ceiling: 120 calls an hour per account, far under Meta's default-tier insights quota
 * (600 + 400 × active ads an hour); the daily syncs keep their share. Upgrade path: read Meta's usage headers here.
 */
export async function adsLiveLimit(accountId: string, calls: number) {
  if (!(await hitRateLimit(`ads-live:META:${accountId}`, 120, 3_600_000, calls, undefined, true)).allowed) {
    throw new AdsPickerError("Meta has been asked about this ad account too often. Try again in an hour.", 429);
  }
}

/** A live Meta read's stop as people's answer: fixed text only, never Meta's (the breakdown and the targeting read). */
export function metaReadError(e: MetaReadError): never {
  if (e.reason === "reconnect") throw new ReconnectNeeded("Meta's access expired");
  if (e.reason === "permission") throw new AdsPickerError("This Meta login can't read the ad account any more. Reconnect Meta Ads.", 409);
  if (e.reason === "rate_limited") throw new AdsPickerError("Meta is busy. Try again in a few minutes.", 503);
  throw new AdsPickerError("Meta didn't answer. Try again in a minute.", 502);
}

/**
 * A live Google read's stop as people's answer (the targeting read): fixed text only, never an id, a name or Google's
 * code. The account picker keeps its own pickerError (google-ads.ts), so its answers don't change; it can adopt this
 * in a later change.
 */
export function googleReadError(e: GoogleAdsStop): never {
  if (e.reason === "reconnect") throw new ReconnectNeeded("Google's access expired");
  if (e.flags.disabled) throw new AdsPickerError("This ad account is disabled in Google Ads.", 409);
  if (e.flags.projectNotApproved) throw new AdsPickerError(GOOGLE_ADS_NOT_SET_UP, 503);
  if (e.reason === "permission") throw new AdsPickerError("This Google login can't read the ad account any more.", 409);
  if (e.reason === "rate_limited") throw new AdsPickerError("Google is busy. Try again in a few minutes.", 503);
  throw new AdsPickerError("Google didn't answer. Try again in a minute.", 502);
}

/** `perMin` picker calls a minute per key (brand and person); over it, a 429 naming who is asked too often. */
export async function adsPickerLimit(key: string, perMin: number, asked: string) {
  if (!(await hitRateLimit(key, perMin, 60_000)).allowed) {
    throw new AdsPickerError(`${asked} is being asked too often. Wait a minute and try again.`, 429);
  }
}
