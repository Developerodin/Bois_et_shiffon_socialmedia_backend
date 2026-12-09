import { hitRateLimit } from "@/server/auth/rate-limit";

/**
 * The Google Ads API's daily operation allowance, shared by every brand: one count for every Google Ads call this app
 * makes (owner answer 11). Explorer access allows GOOGLE_ADS_OPS_PER_DAY operations a day for the whole project; one
 * Search or SearchStream request is one operation.
 *
 * Who charges it, before calling Google, with the calls it is about to make:
 * - "sync": the daily, manual and backfill windows (3 calls each) and the campaign read after a daily or manual run
 *   (1 call). Allowed up to the whole allowance.
 * - "picker": the account picker (31 for a list read, its worst case; 1 for choosing). Allowed only while the day's
 *   count stays within the allowance less SYNC_RESERVE, so the picker can never use the syncs' share. The picker also
 *   keeps its own cap per brand (server/integrations/google-ads.ts).
 * - Not built yet: the targeting and product views (a third use, refused before the picker; its count is an open
 *   owner question).
 * Refused: nothing is added and the caller makes no call. A sync reports it as Google's own "rate_limited" stop.
 *
 * How it behaves:
 * - Two processes at once (the API and the worker): the count is one Postgres row changed by one atomic statement
 *   (hitRateLimit, `whole`), so concurrent charges all count and none can pass the limit together.
 * - Retries: a job that runs again charges again, as it calls Google again. The client's own retries inside one call
 *   (up to 3 attempts, plus one after a token renew; server/data/google-ads.ts) are NOT charged, so a bad hour can
 *   spend up to about 3 times what is counted. Google counts a request it rejected with an error but not a network
 *   failure. A call charged and then not made (a crash, a list read that needed fewer than 31) stays counted.
 * - Day boundary: the 24 hours run from the first charge after the last window ended, not from a fixed clock time and
 *   not from Google's own reset (Google doesn't document one). So up to twice the allowance can be let through
 *   around Google's boundary; Google then answers 429, which every caller already treats as "rate_limited".
 * - The database failing: hitRateLimit throws and the caller fails as on any database error (a sync job is retried).
 *
 * Ceiling: with 4 calls a day per account (sync 3 + campaigns 1), about 345 accounts use the picker's whole share
 * (the picker is then refused all day) and 720 use the allowance. Before that: Basic access (15,000 a day, needs
 * brand verification), then raise the two numbers here.
 */
export const GOOGLE_ADS_OPS_PER_DAY = 2_880;
export const SYNC_RESERVE = 1_500;
export type GoogleAdsUse = "sync" | "picker";

const KEY = "google-ads:ops-day";
const DAY_MS = 24 * 60 * 60_000;

/** Charges `calls` Google Ads calls to the day's shared count. False: over this use's limit; nothing was added. */
export async function chargeGoogleAds(use: GoogleAdsUse, calls: number): Promise<boolean> {
  const limit = use === "sync" ? GOOGLE_ADS_OPS_PER_DAY : GOOGLE_ADS_OPS_PER_DAY - SYNC_RESERVE;
  const { allowed } = await hitRateLimit(KEY, limit, DAY_MS, calls, undefined, true);
  if (!allowed) console.warn("[google-ads] daily call allowance used up:", use, "refused");
  return allowed;
}
