import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { ReconnectNeeded } from "@/server/services/connections";

/**
 * What the ad account pickers (Meta Ads: meta-ads.ts, Google Ads: google-ads.ts) share: their error, its problem
 * response, and their per-person rate limit. The platform's own text never reaches an answer.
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

/** `perMin` picker calls a minute per key (brand and person); over it, a 429 naming who is asked too often. */
export async function adsPickerLimit(key: string, perMin: number, asked: string) {
  if (!(await hitRateLimit(key, perMin, 60_000)).allowed) {
    throw new AdsPickerError(`${asked} is being asked too often. Wait a minute and try again.`, 429);
  }
}
