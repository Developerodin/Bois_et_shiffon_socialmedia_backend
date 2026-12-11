import { enqueueAdAlerts } from "@/server/ads/alerts";
import { accessToken } from "@/server/services/connections";
import { adSyncRunner } from "./ad-sync";
import { CHUNK_DAYS, fetchAdWindow, graphId } from "./meta-ads";
import { registerSync } from "./sources";

/**
 * META_ADS sync: reads an ad account's campaign days with fetchAdWindow; server/data/ad-sync.ts writes them into
 * AdDay (see there for windows, writes and stops). Meta keeps attributing purchases to a day for 7 days after it.
 */
export const ATTRIBUTION_DAYS = 7;

registerSync(
  "META_ADS",
  adSyncRunner({
    platform: "META",
    attributionDays: ATTRIBUTION_DAYS,
    chunkDays: CHUNK_DAYS,
    label: "Meta",
    read: async (ctx, _settings, window) => fetchAdWindow(await accessToken(ctx.connection!), graphId(ctx.source.externalId), window.from, window.to),
  }),
  { afterRun: enqueueAdAlerts }, // after a complete daily or manual run: the ads.alerts job (server/ads/alerts.ts)
);
