import { enqueueAdAlerts } from "@/server/ads/alerts";
import type { DataSource } from "@prisma/client";
import { googleAdsEnabled } from "@/server/integrations/google-ads-api";
import { chargeGoogleAds } from "@/server/integrations/google-ads-budget";
import { googleAccess } from "@/server/integrations/google-ads";
import { refreshCampaigns } from "./ad-campaigns";
import { refreshCampaignProducts } from "./google-ads-products";
import { adSettingsOf, adSyncRunner } from "./ad-sync";
import { fetchGoogleAdWindow, fetchGoogleCampaigns, MAX_WINDOW_DAYS, WINDOW_CALLS } from "./google-ads";
import { registerSync, type SyncOutcome } from "./sources";

/**
 * GOOGLE_ADS sync: reads one window of an account's campaign days with fetchGoogleAdWindow (3 calls); ad-sync.ts writes
 * them into AdDay (see there for windows, writes and stops). Daily and Sync now re-read the last 30 days; the backfill
 * is six 30-day windows. A complete daily or manual run then re-reads the account's campaigns (afterRun, 1 call), then
 * the products each campaign advertised (google-ads-products.ts, 2 or 4 calls at most every 20 hours).
 *
 * Ceiling (quota): every call here is charged before it is made to the brand's day, its workspace's and the count
 * everyone shares (server/integrations/google-ads-budget.ts: the limits, how many accounts fit, two processes, the day
 * boundary). A window refused there ends as "rate_limited" without a call to Google, like Google's own refusal. A refused campaign
 * read is not queued again: the next complete run at least READ_EVERY_MS later reads it (usually the next day's).
 * An account costs 8 a day at most (3 for the window, 1 for its campaigns, up to 4 for its products) and 18 once for
 * its backfill.
 * Worst case: a run that fails is tried again by its job, 3 runs in all, each charged again; and the client tries each
 * call up to 3 times, charged once. So a daily or Sync now window is at most 9 charged and 27 requests, a backfill
 * whose six windows each use all three runs 54 and 162. A backfill window stopped by a rate
 * limit is also tried again hourly, 3 times; a refused daily or Sync now run waits for the next one. The caps per brand
 * and workspace bound all of that, Sync now included (3 presses an hour per person, none within 5 minutes of a good
 * sync).
 * Ceiling (writes): the daily 30-day re-read rewrites every campaign day of those 30 days (delete then insert):
 * ~100 campaigns is ~3,000 AdDay rows a day per account, ~2.2M at 720 accounts. Upgrade: rewrite only days whose
 * figures changed, or re-read fewer days once the conversion window has closed for them.
 * Ceiling (conversion window): corrections older than GOOGLE_ATTRIBUTION_DAYS are never read. Upgrade: read the
 * account's longest window from conversion_action and re-read that many days, at the same call count.
 * Ceiling (run time): worst case about 3 calls × (15 s × 3 attempts + 5 s backoff) ≈ 150 s, inside the 240 s deadline,
 * then the campaign read, at most about CAMPAIGN_MAX_MS (30 s), then the products read, at most PRODUCTS_MAX_MS (180 s):
 * about 360 s per account in the worst case, on DATA_RUNNING_MAX = 2 slots, so about 40 accounts fit the two-hour
 * spread when every call is slow; a normal night fits many more. Upgrade: a separate products job.
 * If backfill windows hit it in practice, the upgrade is halveOnCap with a "capped" stop.
 *
 * GOOGLE_ADS_ENABLED off: a job already queued ends with stopChain and no Google call (status, okAt and reason stay);
 * the sweep and Sync now don't queue new ones (sources.ts).
 */
export const GOOGLE_ATTRIBUTION_DAYS = 30;
/** The campaign read runs after the sync's own deadline signal: its own, so a slow Google doesn't hold the job. */
const CAMPAIGN_MAX_MS = 30_000;

const run = adSyncRunner({
  platform: "GOOGLE",
  attributionDays: GOOGLE_ATTRIBUTION_DAYS,
  chunkDays: MAX_WINDOW_DAYS,
  label: "Google Ads",
  read: async (ctx, settings, window) => {
    const access = googleAccess(ctx.connection!);
    await access.current(); // a login that needs reconnecting throws here, before anything is charged
    return (await chargeGoogleAds("sync", WINDOW_CALLS, ctx.source)).ok
      ? fetchGoogleAdWindow(access, { customerId: ctx.source.externalId, loginCustomerId: settings.loginCustomerId ?? null }, window.from, window.to, ctx.signal)
      : { days: [], currency: null, timeZone: null, stoppedReason: "rate_limited", problem: "google-ads-allowance" };
  },
});

/**
 * After a complete daily or manual run: re-reads the account's campaigns (server/data/ad-campaigns.ts; at most every
 * few hours, never throws), then the products they advertised (google-ads-products.ts; at most every 20 hours, never
 * throws, charged under "products"), then queues the alerts job, always last. One call, charged to the daily counts only when the read is
 * due; refused there, it is a stopped read (nothing written). Google sends no usage figure, so unlike Meta's hook
 * there is no "busy" to wait for: the daily counts are the only brake. Without the account's zone (its end times are
 * wall times in it) or with the switch off, no read.
 */
async function afterRun(source: DataSource, outcome: SyncOutcome, syncedThrough: string | null) {
  const { reportsIn, loginCustomerId } = adSettingsOf(source);
  if (googleAdsEnabled() && reportsIn && source.connectionId) {
    await refreshCampaigns(source, "GOOGLE", async () =>
      (await chargeGoogleAds("sync", 1, source)).ok
        ? fetchGoogleCampaigns(
            googleAccess({ id: source.connectionId!, workspaceId: source.workspaceId, brandId: source.brandId }),
            { customerId: source.externalId, loginCustomerId: loginCustomerId ?? null },
            reportsIn,
            AbortSignal.timeout(CAMPAIGN_MAX_MS),
          )
        : { campaigns: null, stoppedReason: "rate_limited" },
    );
    await refreshCampaignProducts(source);
  }
  await enqueueAdAlerts(source, outcome, syncedThrough);
}

registerSync("GOOGLE_ADS", async (ctx) => (googleAdsEnabled() ? run(ctx) : { count: 0, stopChain: true }), { afterRun });
