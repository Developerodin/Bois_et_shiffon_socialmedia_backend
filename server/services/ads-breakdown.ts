import { fetchAdBreakdown, graphId, MetaReadError } from "@/server/data/meta-ads";
import { prisma } from "@/server/db/prisma";
import { cachedRead } from "@/server/db/read-cache";
import { AdsPickerError, adsPickerLimit, brandReadLimit } from "@/server/integrations/ads-picker";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";
import type { AdsBreakdownDto, DateRange } from "@/shared";

const TTL_MS = 15 * 60_000;
const READS_PER_MIN = 20;

/**
 * The chosen Meta ad account's results by placement, age and gender, and country, read live and cached 15 minutes per
 * account and range. Nothing is stored, so this needs the Meta login to still work, unlike the daily figures. It
 * stops at the last day those hold, so both count the same days. A refusal is an error the section shows; the rest of the Meta report doesn't depend on it.
 */
export async function adsBreakdown(scope: { workspaceId: string; brandId: string; userId: string }, range: DateRange): Promise<AdsBreakdownDto> {
  // One per brand: choosing an ad account switches the brand's others off (saveAdSource).
  const source = await prisma.dataSource.findFirst({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "META_ADS", status: { not: "OFF" } },
    orderBy: { updatedAt: "desc" },
    select: { externalId: true, connectionId: true, syncedThrough: true },
  });
  const synced = source?.syncedThrough?.toISOString().slice(0, 10);
  if (!source || !synced || synced < range.from) return { breakdown: null };
  const held = { from: range.from, to: synced < range.to ? synced : range.to };
  const conn = source.connectionId
    ? await prisma.integrationConnection.findFirst({ where: { id: source.connectionId, workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "META_ADS", status: { not: "REVOKED" } } })
    : null;
  if (!conn) throw new ReconnectNeeded("Meta Ads isn't connected");
  const breakdown = await cachedRead(`read:ads-breakdown:${scope.brandId}:${source.externalId}:${held.from}:${held.to}`, TTL_MS, async () => {
    await adsPickerLimit(`ads-breakdown:${scope.brandId}:${scope.userId}`, READS_PER_MIN, "Meta");
    await brandReadLimit(`ads-breakdown:${scope.brandId}`, "Meta");
    const token = await accessToken(conn);
    try {
      return await fetchAdBreakdown(token, graphId(source.externalId), held);
    } catch (e) {
      if (!(e instanceof MetaReadError)) throw e;
      if (e.reason === "reconnect") throw new ReconnectNeeded("Meta's access expired");
      if (e.reason === "permission") throw new AdsPickerError("This Meta login can't read the ad account any more. Reconnect Meta Ads.", 409);
      if (e.reason === "rate_limited") throw new AdsPickerError("Meta is busy. Try again in a few minutes.", 503);
      throw new AdsPickerError("Meta didn't answer. Try again in a minute.", 502);
    }
  });
  return { breakdown: { ...breakdown, range } };
}
