import { enqueueAdAlerts } from "@/server/ads/alerts";
import type { DataSource } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { accessToken } from "@/server/services/connections";
import { refreshCampaigns } from "./ad-campaigns";
import { adSettingsOf, adSyncRunner } from "./ad-sync";
import { CHUNK_DAYS, fetchAdWindow, fetchMetaCampaigns, META_ATTRIBUTION_DAYS } from "./meta-ads";
import { readMetaHistory } from "./meta-ads-history";
import { registerSync, type SyncOutcome } from "./sources";

/**
 * META_ADS sync: reads an ad account's campaign days with fetchAdWindow; server/data/ad-sync.ts writes them into
 * AdDay (see there for windows, writes and stops). Meta keeps attributing purchases to a day for 7 days after it.
 */
export const ATTRIBUTION_DAYS = META_ATTRIBUTION_DAYS;

/**
 * After a complete daily or manual run: re-reads the account's campaigns (server/data/ad-campaigns.ts; at most every
 * few hours, never throws), then queues the alerts job. A run the insights read stopped (rate limit, permission) is
 * not complete, so it never gets here; one that ended with Meta's usage at USAGE_STOP_PCT or more (`busy`) skips the
 * campaign read.
 */
async function afterRun(source: DataSource, outcome: SyncOutcome, syncedThrough: string | null) {
  const currency = adSettingsOf(source).currency;
  if (currency && source.connectionId && !outcome.busy) {
    await refreshCampaigns(source, "META", async () => {
      const connection = await prisma.integrationConnection.findFirstOrThrow({ where: { id: source.connectionId!, workspaceId: source.workspaceId, brandId: source.brandId } });
      return fetchMetaCampaigns(await accessToken(connection), source.externalId, currency);
    });
  }
  await enqueueAdAlerts(source, outcome, syncedThrough);
}

registerSync(
  "META_ADS",
  adSyncRunner({
    platform: "META",
    attributionDays: ATTRIBUTION_DAYS,
    chunkDays: CHUNK_DAYS,
    label: "Meta",
    read: async (ctx, _settings, window) => {
      const token = await accessToken(ctx.connection!);
      const read = await fetchAdWindow(token, ctx.source.externalId, window.from, window.to);
      return read.stoppedReason === "reconnect" ? { ...read, refusedToken: token } : read;
    },
  }),
  { afterRun, history: (ctx) => readMetaHistory(ctx) },
);
