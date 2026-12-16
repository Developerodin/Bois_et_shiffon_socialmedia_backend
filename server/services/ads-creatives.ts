import type { AdsCampaignRef } from "@/server/data/ads-read";
import { fetchAdCreatives, MetaReadError } from "@/server/data/meta-ads";
import { D } from "@/server/data/ads-read";
import { prisma } from "@/server/db/prisma";
import { cachedRead } from "@/server/db/read-cache";
import { AdsPickerError, adsLiveLimit, adsPickerLimit, brandReadLimit, metaReadError, refusedLogin } from "@/server/integrations/ads-picker";
import { eurFactor } from "@/server/services/ads-breakdown";
import { reachSource } from "@/server/services/ads-reach";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";
import { REPORT_CURRENCY, type AdsCreativesDto, type DateRange } from "@/shared";

const TTL_MS = 15 * 60_000;
const READS_PER_MIN = 20;
/** Someone waits: the browser stops at 30 s. */
const DEADLINE_MS = 25_000;

/**
 * A Meta campaign's ads, read live (GET ads/creatives), as adsReach: the brand's own source and connection first, the
 * same held days, 15 minutes' cache, the same limits. The campaign needn't be in AdCampaign (an account whose
 * campaigns weren't read yet has none): the brand's stored account is the one asked, with the campaign as a filter, so
 * a campaign of another account gives no ads. The days asked are those of the panel's totals above it: from the first day
 * stored for the account, not before (Meta would count older days too), to the last one synced. Money in euros at the
 * campaign's average rate, as adsBreakdown; without a rate it stays in the account's currency.
 */
export async function adsCreatives(scope: { workspaceId: string; brandId: string; userId: string }, ref: AdsCampaignRef, range: DateRange): Promise<AdsCreativesDto> {
  const found = await reachSource(scope, range);
  if (!found || found.source.externalId !== ref.accountId) return { creatives: null };
  const { source } = found;
  const first = await prisma.adDay.findFirst({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, platform: "META", accountId: source.externalId, day: { gte: new Date(`${found.held.from}T00:00:00Z`), lte: new Date(`${found.held.to}T00:00:00Z`) } },
    orderBy: { day: "asc" }, select: { day: true },
  });
  if (!first) return { creatives: null };
  const held = { from: first.day.toISOString().slice(0, 10), to: found.held.to };
  const conn = source.connectionId
    ? await prisma.integrationConnection.findFirst({ where: { id: source.connectionId, workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "META_ADS", status: { not: "REVOKED" } } })
    : null;
  if (!conn) throw new ReconnectNeeded("Meta Ads isn't connected");
  const read = await cachedRead(`read:ads-creatives4:${scope.brandId}:${source.externalId}:${ref.campaignId}:${held.from}:${held.to}`, TTL_MS, async () => {
    await adsPickerLimit(`ads-creatives:${scope.brandId}:${scope.userId}`, READS_PER_MIN, "Meta");
    await brandReadLimit(`ads-creatives:${scope.brandId}`, "Meta", "Ads have been asked for too often. Try again in an hour.");
    await adsLiveLimit(source.externalId, 3);
    // The calls past those three, when Meta refuses a read or an ad is a catalogue's: over the allowance, they are left
    // out, and when the read can't do without them the allowance is the answer.
    let over: AdsPickerError | undefined;
    const more = (calls: number) => adsLiveLimit(source.externalId, calls).then(() => true, (e: unknown) => {
      if (!(e instanceof AdsPickerError)) throw e;
      over = e;
      return false;
    });
    const token = await accessToken(conn);
    try {
      return { ...(await fetchAdCreatives(token, source.externalId, ref.campaignId, held, Date.now() + DEADLINE_MS, more)), readAt: new Date().toISOString() };
    } catch (e) {
      if (!(e instanceof MetaReadError)) throw e;
      if (over) throw over;
      metaReadError(e, source.lastResult);
    }
  }).catch(refusedLogin(conn));
  // The campaign's own stored cost says whether an ad is missing; a cent or a late correction isn't one.
  const stored = await prisma.adDay.aggregate({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, platform: "META", accountId: source.externalId, campaignId: ref.campaignId, day: { gte: new Date(`${held.from}T00:00:00Z`), lte: new Date(`${held.to}T00:00:00Z`) } },
    _sum: { spend: true },
  });
  const { spend, ...shown } = read;
  const whole = D(spend).gte(D(stored._sum.spend).mul(0.99));
  const factor = read.currency && read.currency !== REPORT_CURRENCY ? await eurFactor(scope, source.externalId, held, ref.campaignId) : null;
  if (!factor) return { creatives: { range: held, ...shown, whole } };
  const eur = (v: string) => D(v).mul(factor).toFixed(2);
  return { creatives: { range: held, ...shown, whole, currency: REPORT_CURRENCY, ads: read.ads.map((ad) => ({ ...ad, spend: eur(ad.spend), purchaseValue: eur(ad.purchaseValue) })) } };
}
