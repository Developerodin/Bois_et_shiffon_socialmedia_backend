import { syncedWindows } from "@/server/data/ads-read";
import { fetchAdReach, MetaReadError } from "@/server/data/meta-ads";
import { liveAds } from "@/server/data/sources";
import { prisma } from "@/server/db/prisma";
import { cachedRead } from "@/server/db/read-cache";
import { getTransient } from "@/server/db/transient";
import { adsLiveLimit, adsPickerLimit, brandReadLimit, metaReadError, refusedLogin } from "@/server/integrations/ads-picker";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";
import type { AdsReach, AdsReachDto, DateRange } from "@/shared";

const TTL_MS = 15 * 60_000;
const READS_PER_MIN = 20;
/** Someone waits: the browser stops at 30 s. */
const DEADLINE_MS = 25_000;

type Scope = { workspaceId: string; brandId: string };
/** `account` optional: an answer kept before the account-level read was added (15 minutes at most) has none. */
type KeptReach = { readAt: string; campaigns: Record<string, AdsReach>; adSets: Record<string, AdsReach>; account?: AdsReach | null };

/** The reach cache key, per brand, account and held days (the ad set export peeks at it: ads-adsets.ts). */
export const reachKey = (brandId: string, accountId: string, held: DateRange) => `read:ads-reach:${brandId}:${accountId}:${held.from}:${held.to}`;

/** The brand's live Meta source and the days of the range the tiles count (syncedWindows: from its first held day to its last synced one); null when there are none. */
export async function reachSource(scope: Scope, range: DateRange) {
  // One per brand: choosing an ad account switches the brand's others off (saveAdSource).
  const source = await prisma.dataSource.findFirst({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "META_ADS", status: { not: "OFF" } },
    orderBy: { updatedAt: "desc" },
    select: { externalId: true, connectionId: true, syncedThrough: true, lastResult: true },
  });
  const synced = source?.syncedThrough?.toISOString().slice(0, 10);
  if (!source || !synced || synced < range.from) return null;
  const first = (await syncedWindows(scope, await liveAds(scope), "META")).META?.from ?? range.from;
  const held = { from: first > range.from ? first : range.from, to: synced < range.to ? synced : range.to };
  return held.from <= held.to ? { source, held } : null;
}

/**
 * The ad set reach the Ads tab already read for these days (by adSetId), without asking Meta: empty when none is
 * kept. For the ad set export, which never makes a live call.
 */
export async function keptAdSetReach(scope: Scope, range: DateRange): Promise<Record<string, AdsReach>> {
  const found = await reachSource(scope, range);
  if (!found) return {};
  const kept = await getTransient<{ v: KeptReach }>(reachKey(scope.brandId, found.source.externalId, found.held)).catch(() => null);
  return kept?.v.adSets ?? {};
}

/**
 * The chosen Meta ad account's reach and frequency per campaign and ad set over a range, read live (unique people
 * can't be stored per day and added up) and cached 15 minutes per brand, account and range, modelled on
 * adsBreakdown: the source and its connection are checked before the cache, and the range stops at the last synced
 * day; the answer's `range` is those held days, not the days asked. The cache holds Meta's ids and numbers only, never
 * names. The account's own total is read with the rest (level=account), so it doesn't wait on the breakdown's cache.
 * Limits on a cache miss: 20 a minute per person, 60 an hour per brand (its own words), and the ad account's live
 * allowance (3 calls of 120 an hour, shared with the breakdown and other brands on the account: adsLiveLimit).
 * Ceiling: a year of ad sets in one wait (the probe measures it); upgrade path in fetchAdReach.
 */
export async function adsReach(scope: { workspaceId: string; brandId: string; userId: string }, range: DateRange): Promise<AdsReachDto> {
  const found = await reachSource(scope, range);
  if (!found) return { reach: null };
  const { source, held } = found;
  const conn = source.connectionId
    ? await prisma.integrationConnection.findFirst({ where: { id: source.connectionId, workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "META_ADS", status: { not: "REVOKED" } } })
    : null;
  if (!conn) throw new ReconnectNeeded("Meta Ads isn't connected");
  const read = await cachedRead(reachKey(scope.brandId, source.externalId, held), TTL_MS, async (): Promise<KeptReach> => {
    await adsPickerLimit(`ads-reach:${scope.brandId}:${scope.userId}`, READS_PER_MIN, "Meta");
    await brandReadLimit(`ads-reach:${scope.brandId}`, "Meta", "Reach has been asked for too often. Try again in an hour.");
    await adsLiveLimit(source.externalId, 3);
    const token = await accessToken(conn);
    try {
      return { ...(await fetchAdReach(token, source.externalId, held, Date.now() + DEADLINE_MS)), readAt: new Date().toISOString() };
    } catch (e) {
      if (!(e instanceof MetaReadError)) throw e;
      metaReadError(e, source.lastResult);
    }
  }).catch(refusedLogin(conn));
  return { reach: { range: held, readAt: read.readAt, account: read.account ?? null, campaigns: read.campaigns, adSets: read.adSets } };
}
