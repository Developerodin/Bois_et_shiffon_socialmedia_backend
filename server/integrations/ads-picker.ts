import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { hitRateLimit } from "@/server/auth/rate-limit";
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
  return fromAccessError(error);
}

/** A brand's live report reads an hour, everyone together: they spend the same allowance as its daily sync. */
export async function brandReadLimit(key: string, asked: string) {
  if (!(await hitRateLimit(key, 60, 3_600_000)).allowed) throw new AdsPickerError(`${asked} has been asked for many date ranges. Try again in an hour.`, 429);
}

/** `perMin` picker calls a minute per key (brand and person); over it, a 429 naming who is asked too often. */
export async function adsPickerLimit(key: string, perMin: number, asked: string) {
  if (!(await hitRateLimit(key, perMin, 60_000)).allowed) {
    throw new AdsPickerError(`${asked} is being asked too often. Wait a minute and try again.`, 429);
  }
}
