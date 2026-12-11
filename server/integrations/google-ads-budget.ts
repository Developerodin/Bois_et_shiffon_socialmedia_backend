import { hitRateLimit } from "@/server/auth/rate-limit";
import { prisma } from "@/server/db/prisma";

/**
 * The Google Ads API's daily operation allowance, shared by every brand: one count for every Google Ads call this app
 * makes (owner answer 11). Explorer access allows GOOGLE_ADS_OPS_PER_DAY operations a day for the whole project; one
 * Search or SearchStream request is one operation.
 *
 * Who charges it, before calling Google, with the calls it is about to make:
 * - "sync": the daily, manual and backfill windows (3 calls each), the campaign read after a daily or manual run
 *   (1 call) and the one call of a connect or reconnect. Allowed up to the whole allowance.
 * - "picker": the account picker (31 for a list read, its worst case; 1 for choosing). Allowed only while the day's
 *   count stays within the allowance less SYNC_RESERVE, so the picker can never use the syncs' share.
 * - Not built yet: the targeting and product views (a third use, refused before the picker; its count is an open
 *   owner question).
 * Each use also has a cap per brand (BRAND_LIMITS), so one brand can't use up the count for the others. Connecting
 * has none (`brandId` null): each call needs a person's consent at Google, and a brand at its cap can still reconnect.
 * Refused, by either limit: nothing is added to either count and the caller makes no call. A sync reports it as
 * Google's own "rate_limited" stop.
 *
 * How it behaves:
 * - Two processes at once (the API and the worker): each count is one Postgres row changed by one atomic statement
 *   (hitRateLimit, `whole`), both in one short transaction, the brand's row first. So concurrent charges all count and
 *   none can pass a limit together.
 * - Retries: a job that runs again charges again, as it calls Google again. The client's own retries inside one call
 *   (up to 3 attempts, plus one after a token renew; server/data/google-ads.ts) are NOT charged, so a bad hour can
 *   spend up to about 3 times what is counted. Google counts a request it rejected with an error but not a network
 *   failure. A call charged and then not made (a crash, a list read that needed fewer than 31) stays counted.
 * - Day boundary: each 24 hours run from the first charge after the last window ended, not from a fixed clock time and
 *   not from Google's own reset (Google doesn't document one). So up to twice the allowance can be let through
 *   around Google's boundary; Google then answers 429, which every caller already treats as "rate_limited".
 * - The database failing: the charge throws and the caller fails as on any database error (a sync job is retried).
 *
 * Ceiling (all brands): with 4 calls a day per account (sync 3 + campaigns 1), about 345 accounts use the picker's
 * whole share (the picker is then refused all day) and 720 use the allowance. On a day Google fails every window, the
 * job's 3 runs charge 9 an account: about 153 and 320. Before that: Basic access (15,000 a day, needs brand
 * verification), then raise GOOGLE_ADS_OPS_PER_DAY and SYNC_RESERVE.
 * Ceiling (one brand, owner 2026-12-11): 200 sync calls a day. Connecting an account costs about 22 on its first day
 * (backfill 18, daily 4), so 9 accounts started on one day fit (a brand has one on at a time), or 50 already running.
 * Past it a backfill's window is tried again hourly, 3 times, then by the next daily sweep; a refused daily run's days
 * are read by the next one, which re-reads 30.
 */
export const GOOGLE_ADS_OPS_PER_DAY = 2_880;
export const SYNC_RESERVE = 1_500;
export type GoogleAdsUse = "sync" | "picker";
/** How far the shared count may go for each use. */
const LIMITS: Record<GoogleAdsUse, number> = { sync: GOOGLE_ADS_OPS_PER_DAY, picker: GOOGLE_ADS_OPS_PER_DAY - SYNC_RESERVE };
/** What one brand may use a day (owner: sync 2026-12-11, picker answer 11). */
export const BRAND_LIMITS: Record<GoogleAdsUse, number> = { sync: 200, picker: 300 };

const KEY = "google-ads:ops-day";
const DAY_MS = 24 * 60 * 60_000;

/** What people are told when a count refuses; by the brand's own cap, or by the one all brands share. */
const REFUSED = {
  brand: "Google Ads has been asked too often for this business today. Try again tomorrow.",
  shared: "Google Ads has been asked too often today. Try again tomorrow.",
};
/** Rolls the brand's charge back when the shared count refuses. */
class SharedCountFull extends Error {}

/**
 * Charges `calls` Google Ads calls to the brand's day and to the day's shared count, both or neither. Not ok: one of
 * them is over this use's limit, and `message` says so for people. `brandId` null: the shared count only (connecting).
 */
export async function chargeGoogleAds(use: GoogleAdsUse, calls: number, brandId: string | null): Promise<{ ok: true } | { ok: false; message: string }> {
  const refused = await prisma
    .$transaction(async (tx): Promise<keyof typeof REFUSED | null> => {
      if (brandId && !(await hitRateLimit(`google-ads:${use}-day:${brandId}`, BRAND_LIMITS[use], DAY_MS, calls, tx, true)).allowed) return "brand";
      if (!(await hitRateLimit(KEY, LIMITS[use], DAY_MS, calls, tx, true)).allowed) throw new SharedCountFull();
      return null;
    })
    .catch((e: unknown) => {
      if (e instanceof SharedCountFull) return "shared" as const;
      throw e;
    });
  if (!refused) return { ok: true };
  console.warn("[google-ads] daily call allowance used up:", use, refused, brandId);
  return { ok: false, message: REFUSED[refused] };
}
