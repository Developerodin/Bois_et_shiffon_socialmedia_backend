import { Prisma } from "@prisma/client";
import { dayDate, dayOf, liveAdBranches, liveAds, previousRange, shownAdPlatforms, type LiveAds } from "./sources";
import { adAccountShown, type AdBudgetPlatform, type AdsCampaignDto, type AdsSummaryDto, type AdsTotals, type DateRange, type ShopRevenueOverSpend } from "@/shared";
import { prisma } from "@/server/db/prisma";
import { convertedSpend } from "./budgets";
import { exVat } from "./sales-read";

/**
 * Ads numbers for the Ads tab and its export, read only from AdDay (never from Meta or Google). Callers have checked ads.read.
 * Every query is scoped by workspace and brand; money is grouped by currency and never added across currencies,
 * except the shop-revenue ratio, whose spend is converted through the ECB rates and says so. Days are each ad account's own days.
 * Every read names its platforms (`platform IN (…)`): that is what lets Postgres use the (brandId, platform, day)
 * index; without it a read scans the whole table (Task 1a EXPLAIN).
 * ponytail: sums run per request over that index; at many campaigns × 366 days a per-day rollup would replace them.
 */
type Scope = { workspaceId: string; brandId: string };

/** Longest `?from&to` the ads routes accept: a year, both ends counted, leap years included. */
export const ADS_MAX_DAYS = 366;

export const D = (v: Prisma.Decimal | string | number | null | undefined) => new Prisma.Decimal(v ?? 0);

/** A purchases sum as the DTOs carry it: a number, whole when whole, else 2 places (Google's are fractional). */
export const purchaseCount = (v: Prisma.Decimal) => v.toDecimalPlaces(2).toNumber();

/** ROAS and cost per purchase from sums; null where the divisor is zero. */
export function totalsOf(currency: string, spend: Prisma.Decimal, purchases: Prisma.Decimal, purchaseValue: Prisma.Decimal): AdsTotals {
  return {
    currency,
    spend: spend.toFixed(2),
    purchases: purchaseCount(purchases),
    purchaseValue: purchaseValue.toFixed(2),
    roas: spend.isZero() ? null : purchaseValue.div(spend).toDecimalPlaces(2).toNumber(),
    costPerPurchase: purchases.isZero() ? null : spend.div(purchases).toFixed(2),
  };
}

/** The shown ad platforms, as AdDay reads filter by it (see the header; Google only while its switch is on). */
const shownIn = () => ({ in: [...shownAdPlatforms()] });
type Sums = { spend: Prisma.Decimal; purchases: Prisma.Decimal; purchaseValue: Prisma.Decimal };
const sumsToTotals = (by: Map<string, Sums>) =>
  [...by].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([currency, t]) => totalsOf(currency, t.spend, t.purchases, t.purchaseValue));

/**
 * One groupBy per range over both platforms: the totals per currency with every platform added (`all`), and per
 * platform. Money is never added across currencies.
 */
async function totals(scope: Scope, range: DateRange) {
  const groups = await prisma.adDay.groupBy({
    by: ["platform", "currency"],
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, platform: shownIn(), day: { gte: dayDate(range.from), lte: dayDate(range.to) } },
    _sum: { spend: true, purchases: true, purchaseValue: true },
  });
  const all = new Map<string, Sums>();
  const per = new Map<AdBudgetPlatform, Map<string, Sums>>();
  for (const g of groups) {
    const row = { spend: D(g._sum.spend), purchases: D(g._sum.purchases), purchaseValue: D(g._sum.purchaseValue) };
    const t = all.get(g.currency) ?? { spend: D(0), purchases: D(0), purchaseValue: D(0) };
    all.set(g.currency, { spend: t.spend.plus(row.spend), purchases: t.purchases.plus(row.purchases), purchaseValue: t.purchaseValue.plus(row.purchaseValue) });
    per.set(g.platform, (per.get(g.platform) ?? new Map()).set(g.currency, row));
  }
  return { all: sumsToTotals(all), per: new Map([...per].map(([p, by]) => [p, sumsToTotals(by)])) };
}

/**
 * Totals per currency for the range and for the same length before it, all platforms added and per platform
 * (`byPlatform`: Meta first, each platform with rows in either period). `crmRead` (the ads/summary route passes the
 * person's crm.read) adds shop revenue ÷ ad spend; it defaults to false, so the weekly digest never carries it.
 */
export async function adsSummary(scope: Scope, range: DateRange, opts: { crmRead?: boolean } = {}): Promise<AdsSummaryDto> {
  const prev = previousRange(range);
  const [now, before, ratio] = await Promise.all([totals(scope, range), totals(scope, prev), opts.crmRead ? shopRevenueOverSpend(scope, range) : null]);
  const byPlatform = shownAdPlatforms().filter((p) => now.per.has(p) || before.per.has(p)).map((platform) => ({
    platform,
    totals: now.per.get(platform) ?? [],
    previous: before.per.get(platform) ?? [],
  }));
  return { totals: now.all, previous: before.all, previousRange: prev, byPlatform, ...(ratio ? { shopRevenueOverSpend: ratio } : {}) };
}

/**
 * Net sales without VAT (Task 2) ÷ ad spend over the same days, the spend converted to the shop's currency. Shopify
 * days are the brand's and ad days the ad account's, so the two may differ by a few hours (the screen says so).
 * Reads the ex-VAT figure alone (sales-read.ts exVat), for the range's currencies only. No figure when orders were
 * left out of the ex-VAT sum (exVatMissing): the ratio would read low. Spend of every platform in `live` (default:
 * the brand's live ad accounts on every platform, read here).
 */
export async function shopRevenueOverSpend(scope: Scope, range: DateRange, live?: Partial<LiveAds>): Promise<ShopRevenueOverSpend> {
  const none = (why: ShopRevenueOverSpend["why"], currency: string | null = null): ShopRevenueOverSpend => ({ ratio: null, currency, why, staleRateFrom: null });
  const vat = await exVat(scope, range);
  if (vat.size > 1) return none("currencies");
  const [entry] = [...vat];
  if (!entry) return none("no_revenue");
  const [currency, shop] = entry;
  if (shop.netExVat === null || shop.exVatFrom !== null) return none("no_revenue", currency);
  if (shop.exVatMissing > 0) return none("vat_missing", currency);
  const spend = await convertedSpend(scope, range.from, range.to, currency, live ?? (await liveAds(scope)));
  if (!spend) return none("no_rate", currency);
  if (spend.total.isZero()) return none("no_spend", currency);
  return { ratio: D(shop.netExVat).div(spend.total).toDecimalPlaces(2).toNumber(), currency, why: null, staleRateFrom: spend.stale };
}

/** One platform's ads sums in one currency for one day (adsDays). */
export type AdsDayRow = { platform: AdBudgetPlatform; currency: string; day: string; spend: Prisma.Decimal; impressions: number; clicks: number; purchases: Prisma.Decimal; purchaseValue: Prisma.Decimal };

/**
 * The brand's sums per platform, currency and day over the range, for the platforms in `live` and their live ad
 * accounts only, each platform clipped to its own syncedThrough (a stalled Google source never cuts Meta's days; a
 * platform not synced yet gives nothing). One query, one OR branch per platform (liveAdBranches). Ordered by day,
 * platform, currency.
 */
export async function adsDays(scope: Scope, range: DateRange, live: Partial<LiveAds>): Promise<AdsDayRow[]> {
  const branches = liveAdBranches(live, true);
  if (!branches.length) return [];
  const groups = await prisma.adDay.groupBy({
    by: ["platform", "currency", "day"],
    where: {
      workspaceId: scope.workspaceId, brandId: scope.brandId, platform: { in: branches.map((b) => b.platform) },
      day: { gte: dayDate(range.from), lte: dayDate(range.to) }, OR: branches,
    },
    _sum: { spend: true, impressions: true, clicks: true, purchases: true, purchaseValue: true },
    orderBy: [{ day: "asc" }, { platform: "asc" }, { currency: "asc" }],
  });
  return groups.map((g) => ({
    platform: g.platform,
    currency: g.currency,
    day: dayOf(g.day),
    spend: D(g._sum.spend),
    impressions: g._sum.impressions ?? 0,
    clicks: g._sum.clicks ?? 0,
    purchases: D(g._sum.purchases),
    purchaseValue: D(g._sum.purchaseValue),
  }));
}

type CampaignRow = {
  platform: AdBudgetPlatform; accountId: string; campaignId: string; currency: string; campaignName: string;
  spend: Prisma.Decimal; purchaseValue: Prisma.Decimal; purchases: Prisma.Decimal; impressions: bigint; clicks: bigint;
};

/**
 * One row per campaign (and currency) over the range, every platform, highest spend first; the name is the latest
 * day's. `live` (the chat): only those platforms' live accounts, each clipped to its own synced day, as adsDays.
 */
export async function adsCampaigns(scope: Scope, range: DateRange, live?: Partial<LiveAds>): Promise<AdsCampaignDto[]> {
  let only = Prisma.empty;
  if (live) {
    const branches = liveAdBranches(live, true);
    if (!branches.length) return [];
    only = Prisma.sql`AND (${Prisma.join(
      branches.map((b) => Prisma.sql`("platform" = ${b.platform}::"AdPlatform" AND "accountId" IN (${Prisma.join(b.accountId.in)}) AND "day" <= ${b.day!.lte}::date)`),
      " OR ",
    )})`;
  }
  const rows = await prisma.$queryRaw<CampaignRow[]>`
    SELECT "platform", "accountId", "campaignId", "currency",
           (array_agg("campaignName" ORDER BY "day" DESC))[1] AS "campaignName",
           SUM("spend") AS "spend", SUM("purchaseValue") AS "purchaseValue",
           SUM("purchases") AS "purchases", SUM("impressions") AS "impressions", SUM("clicks") AS "clicks"
    FROM "AdDay"
    WHERE "workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId} AND "platform" IN (${Prisma.join(shownAdPlatforms().map((p) => Prisma.sql`${p}::"AdPlatform"`))})
      AND "day" BETWEEN ${dayDate(range.from)}::date AND ${dayDate(range.to)}::date ${only}
    GROUP BY "platform", "accountId", "campaignId", "currency"
    ORDER BY SUM("spend") DESC, "accountId", "campaignId"`;
  return rows.map((r) => ({
    ...totalsOf(r.currency, D(r.spend), D(r.purchases), D(r.purchaseValue)),
    platform: r.platform,
    accountId: r.accountId,
    campaignId: r.campaignId,
    campaignName: r.campaignName,
    impressions: Number(r.impressions),
    clicks: Number(r.clicks),
  }));
}

export const EXPORT_COLUMNS = [
  { key: "day", label: "Day", width: 12 },
  { key: "account", label: "Account", width: 22 },
  { key: "campaign", label: "Campaign", width: 40 },
  { key: "currency", label: "Currency", width: 10 },
  { key: "spend", label: "Spend", width: 12 },
  { key: "impressions", label: "Impressions", width: 13 },
  { key: "clicks", label: "Clicks", width: 10 },
  { key: "purchases", label: "Purchases", width: 11 },
  { key: "purchaseValue", label: "Purchase value", width: 15 },
  { key: "roas", label: "ROAS", width: 8 },
  { key: "costPerPurchase", label: "Cost per purchase", width: 18 },
  // Last, so Meta's columns keep their places for anyone reading the file by position.
  { key: "platform", label: "Platform", width: 12 },
];
const PLATFORM_LABEL: Record<AdBudgetPlatform, string> = { META: "Meta Ads", GOOGLE: "Google Ads" };

/**
 * The export: one row per campaign day, numbers as numbers (ROAS to 2 places; empty where it has no divisor).
 * ponytail: built in memory; ~100 campaigns × 366 days is ~37k rows. Stream it if accounts get far bigger.
 */
export async function adsExportRows(scope: Scope, range: DateRange): Promise<Record<string, string | number | null>[]> {
  const rows = await prisma.adDay.findMany({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, platform: shownIn(), day: { gte: dayDate(range.from), lte: dayDate(range.to) } },
    orderBy: [{ day: "asc" }, { accountId: "asc" }, { spend: "desc" }, { campaignId: "asc" }],
    select: { platform: true, day: true, accountId: true, campaignName: true, currency: true, spend: true, impressions: true, clicks: true, purchases: true, purchaseValue: true },
  });
  return rows.map((r) => {
    const t = totalsOf(r.currency, r.spend, r.purchases, r.purchaseValue);
    return {
      day: r.day.toISOString().slice(0, 10),
      account: adAccountShown(r.platform, r.accountId),
      campaign: r.campaignName,
      currency: r.currency,
      spend: r.spend.toNumber(),
      impressions: r.impressions,
      clicks: r.clicks,
      purchases: purchaseCount(r.purchases),
      purchaseValue: r.purchaseValue.toNumber(),
      roas: t.roas,
      costPerPurchase: t.costPerPurchase === null ? null : Number(t.costPerPurchase),
      platform: PLATFORM_LABEL[r.platform],
    };
  });
}
