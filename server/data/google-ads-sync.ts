import { enqueueAdAlerts } from "@/server/ads/alerts";
import type { DataSource } from "@prisma/client";
import { googleAdsEnabled } from "@/server/integrations/google-ads-api";
import { chargeGoogleAds } from "@/server/integrations/google-ads-budget";
import { googleAccess } from "@/server/integrations/google-ads";
import { refreshCampaigns } from "./ad-campaigns";
import { adSettingsOf, adSyncRunner } from "./ad-sync";
import { fetchGoogleAdWindow, fetchGoogleCampaigns, MAX_WINDOW_DAYS, WINDOW_CALLS } from "./google-ads";
import { registerSync, type SyncOutcome } from "./sources";

/**
 * GOOGLE_ADS sync: reads one window of an account's campaign days with fetchGoogleAdWindow (3 calls); ad-sync.ts writes
 * them into AdDay (see there for windows, writes and stops). Daily and Sync now re-read the last 30 days; the backfill
 * is six 30-day windows. A complete daily or manual run then re-reads the account's campaigns (afterRun, 1 call).
 *
 * Ceiling (quota): Explorer access allows 2,880 operations a day across every brand, kept in one shared count that
 * every call here charges before it is made (server/integrations/google-ads-budget.ts: how it counts, two processes,
 * retries, the day boundary). A window refused there ends as "rate_limited" without a call to Google, like Google's
 * own refusal; a refused campaign read is tried again after READ_EVERY_MS. An account costs 4 a day (3 for the
 * window, 1 for its campaigns) and 18 once for its backfill; the picker's reads are counted there too and can't use
 * the 1,500 kept for syncs. Roughly 345 accounts before the picker is left nothing, 720 before windows are refused.
 * Not counted: the client's own retries. Worst case, with every call failing into its retries (3 attempts each): 12
 * a day per account, 18 × 3 = 54 per backfill pass, and a window stopped by a rate limit is tried again hourly, 3
 * times, so up to 216 for a backfill; Sync now adds up to 12 per press (3 presses an hour per person, none within 5
 * minutes of a good sync). Past that, Basic access (needs brand verification) or fewer re-read days.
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
  read: async (ctx, settings, window) =>
    (await chargeGoogleAds("sync", WINDOW_CALLS))
      ? fetchGoogleAdWindow(googleAccess(ctx.connection!), { customerId: ctx.source.externalId, loginCustomerId: settings.loginCustomerId ?? null }, window.from, window.to, ctx.signal)
      : { days: [], currency: null, timeZone: null, stoppedReason: "rate_limited" },
});

/**
 * After a complete daily or manual run: re-reads the account's campaigns (server/data/ad-campaigns.ts; at most every
 * few hours, never throws), then queues the alerts job. One call, charged to the shared count only when the read is
 * due; refused there, it is a stopped read (nothing written). Google sends no usage figure, so unlike Meta's hook
 * there is no "busy" to wait for: the shared count is the only brake. Without the account's zone (its end times are
 * wall times in it) or with the switch off, no read.
 */
async function afterRun(source: DataSource, outcome: SyncOutcome, syncedThrough: string | null) {
  const { reportsIn, loginCustomerId } = adSettingsOf(source);
  if (googleAdsEnabled() && reportsIn && source.connectionId) {
    await refreshCampaigns(source, "GOOGLE", async () =>
      (await chargeGoogleAds("sync", 1))
        ? fetchGoogleCampaigns(
            googleAccess({ id: source.connectionId!, workspaceId: source.workspaceId, brandId: source.brandId }),
            { customerId: source.externalId, loginCustomerId: loginCustomerId ?? null },
            reportsIn,
          )
        : { campaigns: null, stoppedReason: "rate_limited" },
    );
  }
  await enqueueAdAlerts(source, outcome, syncedThrough);
}

registerSync("GOOGLE_ADS", async (ctx) => (googleAdsEnabled() ? run(ctx) : { count: 0, stopChain: true }), { afterRun });
