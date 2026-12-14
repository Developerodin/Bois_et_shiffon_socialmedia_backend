import { Prisma } from "@prisma/client";
import { AD_WORDS, adAccountShown, type AdsAdSetDto, type AdsCampaignDto, type AdsReach, type DateRange } from "@/shared";
import { prisma } from "@/server/db/prisma";
import { cleanTitle } from "@/server/text";
import type { XlsxColumn } from "@/server/api/xlsx";
import { campaignKey, campaignNames } from "./ad-campaigns";
import { D, efficiencyOf, purchaseCount, totalsOf } from "./ads-read";
import { dayDate, liveAdBranches, type LiveAds } from "./sources";

/**
 * Meta ad sets for the Ads tab (GET ads/campaigns?adsets=1) and the ad set export (view=adsets), read only from
 * AdSetDay. The same rule as ads-read.ts: only the brand's live Meta accounts (sources not switched off), up to Meta's
 * own syncedThrough, every query scoped by workspace and brand (another brand on the same `act_` never shows) and in
 * tagged SQL only. Money stays in the ad account's currency, grouped by it and never added across currencies.
 * Callers have checked ads.read. Ad set names are platform text: cleaned (cleanTitle) to show.
 * ponytail: one indexed scan of (brandId, accountId, day) per request; at 50 ad sets × 366 days per account that is
 * about 18k rows, summed in Postgres. A per-range rollup replaces it if accounts get far bigger.
 */
type Scope = { workspaceId: string; brandId: string };

/** The live Meta branch as SQL over "AdSetDay"; null when Meta has no live account synced yet. */
function metaBranch(live: Partial<LiveAds>) {
  const meta = liveAdBranches(live, true).find((b) => b.platform === "META");
  return meta ? Prisma.sql`"accountId" IN (${Prisma.join(meta.accountId.in)}) AND "day" <= ${meta.day!.lte}::date` : null;
}

type SetRow = {
  accountId: string; campaignId: string; adSetId: string; currency: string; adSetName: string;
  spend: Prisma.Decimal; purchaseValue: Prisma.Decimal; purchases: Prisma.Decimal; impressions: bigint; clicks: bigint;
};

/** The key that ties ad sets to their campaign row: account, campaign and currency. */
export const adSetGroupKey = (r: { accountId: string; campaignId: string; currency: string }) => `${r.accountId}|${r.campaignId}|${r.currency}`;

/**
 * Each live Meta ad set over the range (and currency), grouped by adSetGroupKey, highest spend first; the name is the
 * latest day's. Empty when Meta isn't in `live` (the Google tab), without a query.
 */
export async function adsAdSets(scope: Scope, range: DateRange, live: Partial<LiveAds>): Promise<Map<string, AdsAdSetDto[]>> {
  const out = new Map<string, AdsAdSetDto[]>();
  const branch = metaBranch(live);
  if (!branch) return out;
  const rows = await prisma.$queryRaw<SetRow[]>`
      SELECT "accountId", "campaignId", "adSetId", "currency",
             (array_agg("adSetName" ORDER BY "day" DESC))[1] AS "adSetName",
             SUM("spend") AS "spend", SUM("purchaseValue") AS "purchaseValue",
             SUM("purchases") AS "purchases", SUM("impressions") AS "impressions", SUM("clicks") AS "clicks"
      FROM "AdSetDay"
      WHERE "workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId}
        AND "day" BETWEEN ${dayDate(range.from)}::date AND ${dayDate(range.to)}::date AND ${branch}
      GROUP BY "accountId", "campaignId", "adSetId", "currency"
      ORDER BY SUM("spend") DESC, "adSetId"`;
  for (const r of rows) {
    const { ctr, cpc } = efficiencyOf(D(r.spend), Number(r.impressions), Number(r.clicks));
    const dto: AdsAdSetDto = {
      ...totalsOf(r.currency, D(r.spend), D(r.purchases), D(r.purchaseValue)),
      platform: "META", accountId: r.accountId, campaignId: r.campaignId, adSetId: r.adSetId, adSetName: cleanTitle(r.adSetName),
      impressions: Number(r.impressions), clicks: Number(r.clicks), ctr, cpc,
    };
    const key = adSetGroupKey(r);
    out.set(key, [...(out.get(key) ?? []), dto]);
  }
  return out;
}

/** Campaign rows with their ad sets (Meta rows only; a Meta campaign without any gets an empty list). */
export function withAdSets(campaigns: AdsCampaignDto[], sets: Map<string, AdsAdSetDto[]>): AdsCampaignDto[] {
  return campaigns.map((c) => (c.platform === "META" ? { ...c, adSets: sets.get(adSetGroupKey(c)) ?? [] } : c));
}

/** The campaigns' names for export rows: the read name (AdCampaign), else the campaign's latest AdDay name. */
async function campaignTitles(scope: Scope, accountIds: string[], rows: { accountId: string; campaignId: string }[]) {
  const refs = rows.map((r) => ({ platform: "META" as const, accountId: r.accountId, campaignId: r.campaignId }));
  const [read, stored] = await Promise.all([
    campaignNames(scope, refs),
    prisma.$queryRaw<{ accountId: string; campaignId: string; campaignName: string }[]>`
      SELECT "accountId", "campaignId", (array_agg("campaignName" ORDER BY "day" DESC))[1] AS "campaignName"
      FROM "AdDay"
      WHERE "workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId} AND "platform" = 'META'
        AND "accountId" IN (${Prisma.join(accountIds)})
      GROUP BY "accountId", "campaignId"`,
  ]);
  const fallback = new Map(stored.map((s) => [campaignKey({ platform: "META", ...s }), s.campaignName]));
  return (r: { accountId: string; campaignId: string }) => {
    const key = campaignKey({ platform: "META", accountId: r.accountId, campaignId: r.campaignId });
    return cleanTitle(read.get(key) ?? fallback.get(key) ?? r.campaignId);
  };
}

/** The ad set export, in the Days table's screen order with the report's words (owner Q2, export order answer). */
export const ADSET_EXPORT_COLUMNS: XlsxColumn[] = [
  { key: "day", label: "Day", width: 12, format: "date" },
  { key: "account", label: "Account", width: 22 },
  { key: "campaign", label: "Campaign", width: 40 },
  { key: "adSet", label: "Ad set", width: 40 },
  { key: "currency", label: "Currency", width: 10 },
  { key: "purchases", label: AD_WORDS.purchases, width: 11, format: "decimal" },
  { key: "spend", label: AD_WORDS.spend, width: 12, format: "money" },
  { key: "impressions", label: AD_WORDS.impressions, width: 13, format: "int" },
  { key: "purchaseValue", label: AD_WORDS.purchaseValue, width: 15, format: "money" },
  { key: "cpc", label: AD_WORDS.cpc, width: 12, format: "money" },
  { key: "clicks", label: AD_WORDS.clicks, width: 10, format: "int" },
  { key: "roas", label: AD_WORDS.roas, width: 8, format: "ratio" },
  { key: "ctr", label: AD_WORDS.ctr, width: 8, format: "percent" },
  { key: "cpm", label: AD_WORDS.cpm, width: 10, format: "money" },
  { key: "costPerPurchase", label: AD_WORDS.costPerPurchase, width: 15, format: "money" },
];

/**
 * The ad set export: one row per ad set day of the live Meta accounts, in the row's currency, numbers as numbers
 * (empty where a ratio has no divisor). The campaign's name is its read name (AdCampaign), else its latest AdDay name.
 * ponytail: built in memory like adsExportRows; ~50 ad sets × 366 days is ~18k rows per account.
 */
export async function adSetExportRows(scope: Scope, range: DateRange, live: Partial<LiveAds>): Promise<Record<string, string | number | null>[]> {
  const meta = liveAdBranches(live, true).find((b) => b.platform === "META");
  if (!meta) return [];
  const where = { workspaceId: scope.workspaceId, brandId: scope.brandId, accountId: { in: meta.accountId.in }, day: { gte: dayDate(range.from), lte: meta.day!.lte < dayDate(range.to) ? meta.day!.lte : dayDate(range.to) } };
  const rows = await prisma.adSetDay.findMany({
    where,
    orderBy: [{ day: "asc" }, { accountId: "asc" }, { spend: "desc" }, { adSetId: "asc" }],
    select: { day: true, accountId: true, campaignId: true, adSetName: true, currency: true, spend: true, impressions: true, clicks: true, purchases: true, purchaseValue: true },
  });
  const title = await campaignTitles(scope, meta.accountId.in, rows);
  return rows.map((r) => {
    const t = totalsOf(r.currency, r.spend, r.purchases, r.purchaseValue);
    const e = efficiencyOf(r.spend, r.impressions, r.clicks);
    return {
      day: r.day.toISOString().slice(0, 10),
      account: adAccountShown("META", r.accountId),
      campaign: title(r),
      adSet: cleanTitle(r.adSetName),
      currency: r.currency,
      purchases: purchaseCount(r.purchases),
      spend: r.spend.toNumber(),
      impressions: r.impressions,
      purchaseValue: r.purchaseValue.toNumber(),
      cpc: e.cpc === null ? null : Number(e.cpc),
      clicks: r.clicks,
      roas: t.roas,
      ctr: e.ctr,
      cpm: e.cpm === null ? null : Number(e.cpm),
      costPerPurchase: t.costPerPurchase === null ? null : Number(t.costPerPurchase),
    };
  });
}

/** The ad set totals sheet: the day columns without Day, then Meta's reach and frequency over the range. */
export const ADSET_TOTAL_COLUMNS: XlsxColumn[] = [
  ...ADSET_EXPORT_COLUMNS.filter((c) => c.key !== "day"),
  { key: "reach", label: "Reach", width: 12, format: "int" },
  { key: "frequency", label: "Frequency", width: 11, format: "ratio" },
];

/**
 * The ad set export's totals: one row per live Meta ad set (and currency) over the range, highest spend first, as
 * adsAdSets reads them. Reach and frequency can't be added up from days: they come from the reach read the Ads tab
 * kept for the same days (`reach`, by adSetId), empty otherwise; the export never asks Meta itself.
 */
export async function adSetTotalRows(scope: Scope, range: DateRange, live: Partial<LiveAds>, reach: Record<string, AdsReach>): Promise<Record<string, string | number | null>[]> {
  const meta = liveAdBranches(live, true).find((b) => b.platform === "META");
  if (!meta) return [];
  const sets = [...(await adsAdSets(scope, range, live)).values()].flat().sort((a, b) => Number(b.spend) - Number(a.spend) || a.adSetId.localeCompare(b.adSetId));
  const title = await campaignTitles(scope, meta.accountId.in, sets);
  return sets.map((s) => {
    const cpm = efficiencyOf(D(s.spend), s.impressions, s.clicks).cpm;
    return {
      account: adAccountShown("META", s.accountId),
      campaign: title(s),
      adSet: s.adSetName,
      currency: s.currency,
      purchases: s.purchases,
      spend: Number(s.spend),
      impressions: s.impressions,
      purchaseValue: Number(s.purchaseValue),
      cpc: s.cpc === null ? null : Number(s.cpc),
      clicks: s.clicks,
      roas: s.roas,
      ctr: s.ctr,
      cpm: cpm === null ? null : Number(cpm),
      costPerPurchase: s.costPerPurchase === null ? null : Number(s.costPerPurchase),
      reach: Object.hasOwn(reach, s.adSetId) ? reach[s.adSetId].reach : null,
      frequency: Object.hasOwn(reach, s.adSetId) ? reach[s.adSetId].frequency : null,
    };
  });
}
