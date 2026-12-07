import { enqueueAdAlerts } from "@/server/ads/alerts";
import { googleAdsEnabled } from "@/server/integrations/google-ads-api";
import { googleAccess } from "@/server/integrations/google-ads";
import { adSyncRunner } from "./ad-sync";
import { fetchGoogleAdWindow, MAX_WINDOW_DAYS } from "./google-ads";
import { registerSync } from "./sources";

/**
 * GOOGLE_ADS sync: reads one window of an account's campaign days with fetchGoogleAdWindow (3 calls); ad-sync.ts writes
 * them into AdDay (see there for windows, writes and stops). Daily and Sync now re-read the last 30 days; the backfill
 * is six 30-day windows.
 *
 * Ceiling (quota): Explorer access allows 2,880 operations a day across every brand. An account costs 3 a day, 18 once
 * for its backfill, and up to 31 per picker read (cached 10 minutes; at most 500 a day per brand): roughly 900
 * accounts. Worst case, with every call failing into its retries (3 attempts each): 9 a day per account, 18 × 3 = 54
 * per backfill pass, and a window stopped by Google's rate limit is tried again hourly, 3 times, so up to 216 for a
 * backfill; Sync now adds up to 9 per press (3 presses an hour per person, none within 5 minutes of a good sync).
 * Past that, Basic access (needs brand verification) or fewer re-read days.
 * Ceiling (writes): the daily 30-day re-read rewrites every campaign day of those 30 days (delete then insert):
 * ~100 campaigns is ~3,000 AdDay rows a day per account, ~2.7M at 900 accounts. Upgrade: rewrite only days whose
 * figures changed, or re-read fewer days once the conversion window has closed for them.
 * Ceiling (conversion window): corrections older than GOOGLE_ATTRIBUTION_DAYS are never read. Upgrade: read the
 * account's longest window from conversion_action and re-read that many days, at the same call count.
 * Ceiling (run time): worst case about 3 calls × (15 s × 3 attempts + 5 s backoff) ≈ 150 s, inside the 240 s deadline.
 * If backfill windows hit it in practice, the upgrade is halveOnCap with a "capped" stop.
 *
 * GOOGLE_ADS_ENABLED off: a job already queued ends with stopChain and no Google call (status, okAt and reason stay);
 * the sweep and Sync now don't queue new ones (sources.ts).
 */
export const GOOGLE_ATTRIBUTION_DAYS = 30;

const run = adSyncRunner({
  platform: "GOOGLE",
  attributionDays: GOOGLE_ATTRIBUTION_DAYS,
  chunkDays: MAX_WINDOW_DAYS,
  label: "Google Ads",
  read: (ctx, settings, window) =>
    fetchGoogleAdWindow(googleAccess(ctx.connection!), { customerId: ctx.source.externalId, loginCustomerId: settings.loginCustomerId ?? null }, window.from, window.to, ctx.signal),
});

registerSync("GOOGLE_ADS", async (ctx) => (googleAdsEnabled() ? run(ctx) : { count: 0, stopChain: true }), { afterRun: enqueueAdAlerts });
