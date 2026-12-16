import { Prisma } from "@prisma/client";
import { D, eurList } from "@/server/data/ads-read";
import { fetchAdBreakdown, MetaReadError } from "@/server/data/meta-ads";
import { prisma } from "@/server/db/prisma";
import { cachedRead } from "@/server/db/read-cache";
import { adsLiveLimit, adsPickerLimit, brandReadLimit, metaReadError, refusedLogin } from "@/server/integrations/ads-picker";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";
import { REPORT_CURRENCY, type AdsBreakdown, type AdsBreakdownDto, type AdsSlice, type DateRange } from "@/shared";

const TTL_MS = 15 * 60_000;
const READS_PER_MIN = 20;

/** The breakdown's cache key, per brand, account and held days (ads-reach.ts reads the account's reach from it). */
export const breakdownKey = (brandId: string, accountId: string, held: DateRange) => `read:ads-breakdown:${brandId}:${accountId}:${held.from}:${held.to}`;

/**
 * The chosen Meta ad account's results by placement, age and gender, and country, read live and cached 15 minutes per
 * account and range. Nothing is stored, so this needs the Meta login to still work, unlike the daily figures. It
 * stops at the last day those hold, so both count the same days. A refusal is an error the section shows; the rest of the Meta report doesn't depend on it.
 * Money in euros (owner Q8) at the period's average rate (eurFactor), applied after the cache, so the key is the same
 * and a corrected rate shows at once; `converted` says how (none for a euro account, null when no rate could be taken).
 * Limits on a cache miss: 20 a minute per person, 60 an hour per brand, and the ad account's live allowance (4 calls of
 * 120 an hour, shared with reach and with other brands on the account: ads-picker.ts adsLiveLimit).
 */
export async function adsBreakdown(scope: { workspaceId: string; brandId: string; userId: string }, range: DateRange): Promise<AdsBreakdownDto> {
  // One per brand: choosing an ad account switches the brand's others off (saveAdSource).
  const source = await prisma.dataSource.findFirst({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "META_ADS", status: { not: "OFF" } },
    orderBy: { updatedAt: "desc" },
    select: { externalId: true, connectionId: true, syncedThrough: true, lastResult: true },
  });
  const synced = source?.syncedThrough?.toISOString().slice(0, 10);
  if (!source || !synced || synced < range.from) return { breakdown: null };
  const held = { from: range.from, to: synced < range.to ? synced : range.to };
  const conn = source.connectionId
    ? await prisma.integrationConnection.findFirst({ where: { id: source.connectionId, workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "META_ADS", status: { not: "REVOKED" } } })
    : null;
  if (!conn) throw new ReconnectNeeded("Meta Ads isn't connected");
  const breakdown = await cachedRead(breakdownKey(scope.brandId, source.externalId, held), TTL_MS, async () => {
    await adsPickerLimit(`ads-breakdown:${scope.brandId}:${scope.userId}`, READS_PER_MIN, "Meta");
    await brandReadLimit(`ads-breakdown:${scope.brandId}`, "Meta");
    await adsLiveLimit(source.externalId, 4);
    const token = await accessToken(conn);
    try {
      return await fetchAdBreakdown(token, source.externalId, held);
    } catch (e) {
      if (!(e instanceof MetaReadError)) throw e;
      metaReadError(e, source.lastResult);
    }
  }).catch(refusedLogin(conn));
  if (!breakdown.currency || breakdown.currency === REPORT_CURRENCY) return { breakdown: { ...breakdown, range, held } };
  const factor = await eurFactor(scope, source.externalId, held);
  return { breakdown: { ...(factor ? inEuros(breakdown, factor) : breakdown), range, held, converted: factor ? "range_average" : null } };
}

/**
 * The period's average rate (C-M4): Σ(spend ÷ perEur) ÷ Σ spend over this account's stored Meta days in `held`, each
 * at the admin-set rate in effect that day (eurList). Null when nothing was spent, or when any day with spend has no
 * rate: then the slices stay in the account's currency with a note (the owner's no-rate rule), never a partial
 * average applied to unrated money. `campaignId`: over that campaign's days only, so its ads' cost adds up to its own
 * total. One AdDay groupBy and one CurrencyRate read per request.
 */
export async function eurFactor(scope: { workspaceId: string; brandId: string }, accountId: string, held: DateRange, campaignId?: string): Promise<Prisma.Decimal | null> {
  const rows = await prisma.adDay.groupBy({
    by: ["currency", "day"],
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, platform: "META", accountId, ...(campaignId ? { campaignId } : {}), day: { gte: new Date(`${held.from}T00:00:00Z`), lte: new Date(`${held.to}T00:00:00Z`) } },
    _sum: { spend: true },
  });
  const rate = new Map((await eurList(rows.map((r) => r.currency), held)).map((e) => [`${e.currency}|${e.day}`, D(e.perEur)]));
  let [spend, eur] = [D(0), D(0)];
  for (const r of rows) {
    const s = D(r._sum.spend);
    if (s.isZero()) continue;
    const per = rate.get(`${r.currency}|${r.day.toISOString().slice(0, 10)}`);
    if (!per) return null;
    spend = spend.plus(s);
    eur = eur.plus(s.div(per));
  }
  return spend.isZero() ? null : eur.div(spend);
}

/** Each slice's spend and value × the factor, 2 places; counts as they are. */
function inEuros(b: AdsBreakdown, factor: Prisma.Decimal): AdsBreakdown {
  const eur = <T extends AdsSlice>(s: T): T => ({ ...s, spend: D(s.spend).mul(factor).toFixed(2), purchaseValue: D(s.purchaseValue).mul(factor).toFixed(2) });
  return { ...b, currency: REPORT_CURRENCY, placements: b.placements.map(eur), people: b.people.map(eur), countries: b.countries.map(eur) };
}
