import { fetchAdReach, MetaReadError } from "@/server/data/meta-ads";
import { prisma } from "@/server/db/prisma";
import { cachedRead } from "@/server/db/read-cache";
import { getTransient } from "@/server/db/transient";
import { adsLiveLimit, adsPickerLimit, brandReadLimit, metaReadError } from "@/server/integrations/ads-picker";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";
import type { AdsBreakdown, AdsReachDto, DateRange } from "@/shared";
import { breakdownKey } from "./ads-breakdown";

const TTL_MS = 15 * 60_000;
const READS_PER_MIN = 20;
/** Someone waits: the browser stops at 30 s. */
const DEADLINE_MS = 25_000;

/**
 * The chosen Meta ad account's reach and frequency per campaign and ad set over a range, read live (unique people
 * can't be stored per day and added up) and cached 15 minutes per brand, account and range, modelled on
 * adsBreakdown: the source and its connection are checked before the cache, and the range stops at the last synced
 * day. The cache holds Meta's ids and numbers only, never names. The account's own total comes from the breakdown
 * read for the same days when it is cached (null otherwise: the web shows the breakdown's).
 * Limits on a cache miss: 20 a minute per person, 60 an hour per brand (its own words), and the ad account's live
 * allowance (2 calls of 120 an hour, shared with the breakdown and other brands on the account: adsLiveLimit).
 * Ceiling: a year of ad sets in one wait (the probe measures it); upgrade path in fetchAdReach.
 */
export async function adsReach(scope: { workspaceId: string; brandId: string; userId: string }, range: DateRange): Promise<AdsReachDto> {
  // One per brand: choosing an ad account switches the brand's others off (saveAdSource).
  const source = await prisma.dataSource.findFirst({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "META_ADS", status: { not: "OFF" } },
    orderBy: { updatedAt: "desc" },
    select: { externalId: true, connectionId: true, syncedThrough: true },
  });
  const synced = source?.syncedThrough?.toISOString().slice(0, 10);
  if (!source || !synced || synced < range.from) return { reach: null };
  const held = { from: range.from, to: synced < range.to ? synced : range.to };
  const conn = source.connectionId
    ? await prisma.integrationConnection.findFirst({ where: { id: source.connectionId, workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "META_ADS", status: { not: "REVOKED" } } })
    : null;
  if (!conn) throw new ReconnectNeeded("Meta Ads isn't connected");
  const read = await cachedRead(`read:ads-reach:${scope.brandId}:${source.externalId}:${held.from}:${held.to}`, TTL_MS, async () => {
    await adsPickerLimit(`ads-reach:${scope.brandId}:${scope.userId}`, READS_PER_MIN, "Meta");
    await brandReadLimit(`ads-reach:${scope.brandId}`, "Meta", "Reach has been asked for too often. Try again in an hour.");
    await adsLiveLimit(source.externalId, 2);
    const token = await accessToken(conn);
    try {
      return { ...(await fetchAdReach(token, source.externalId, held, Date.now() + DEADLINE_MS)), readAt: new Date().toISOString() };
    } catch (e) {
      if (!(e instanceof MetaReadError)) throw e;
      metaReadError(e);
    }
  });
  const total = await getTransient<{ v: AdsBreakdown }>(breakdownKey(scope.brandId, source.externalId, held)).catch(() => null);
  const account = total ? { reach: total.v.reach, frequency: total.v.frequency } : null;
  return { reach: { range, readAt: read.readAt, account, campaigns: read.campaigns, adSets: read.adSets } };
}
