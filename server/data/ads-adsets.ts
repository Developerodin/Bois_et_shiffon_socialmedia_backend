import { Prisma } from "@prisma/client";
import { AD_WORDS, REPORT_CURRENCY, adAccountShown, type AdsAdSetDto, type AdsCampaignDto, type AdsReach, type DateRange } from "@/shared";
import { prisma } from "@/server/db/prisma";
import { cleanTitle } from "@/server/text";
import type { XlsxColumn } from "@/server/api/xlsx";
import { campaignKey, campaignNames } from "./ad-campaigns";
import { D, efficiencyOf, eurJoin, eurList, purchaseCount, RATE_COLUMN, ratedCurrencies, totalsOf, type EurEntry } from "./ads-read";
import { dayDate, dayOf, liveAdBranches, type LiveAds } from "./sources";

/**
 * Meta ad sets for the Ads tab (GET ads/campaigns?adsets=1) and the ad set export (view=adsets), read only from
 * AdSetDay. The same rule as ads-read.ts: only the brand's live Meta accounts (sources not switched off), up to Meta's
 * own syncedThrough, every query scoped by workspace and brand (another brand on the same `act_` never shows) and in
 * tagged SQL only. Money is never added across currencies; on /ads and in the exports (`report`) it is in euros by
 * R2's rule, as the campaign rows: each day at its admin rate (eurJoin over "AdSetDay"), one row per ad set, and the
 * days of a currency with no rate kept in their own currency, so every ad set sits under the campaign row of its
 * currency (adSetGroupKey).
 * Callers have checked ads.read. Ad set names are platform text: cleaned (cleanTitle) to show.
 * ponytail: one indexed scan of (brandId, accountId, day) per request; at 50 ad sets × 366 days per account that is
 * about 18k rows, summed in Postgres. A per-range rollup replaces it if accounts get far bigger.
 */
type Scope = { workspaceId: string; brandId: string };

/** The live Meta branch as SQL over "AdSetDay"; null when Meta has no live account synced yet. */
function metaBranch(live: Partial<LiveAds>) {
  const meta = liveAdBranches(live, true).find((b) => b.platform === "META");
  return meta ? Prisma.sql`"accountId" IN (${Prisma.join(meta.accountId.in)}) AND "day" <= ${meta.day!.lte}::date${meta.day!.gte ? Prisma.sql` AND "day" >= ${meta.day!.gte}::date` : Prisma.empty}` : null;
}

type SetRow = {
  accountId: string; campaignId: string; adSetId: string; currency: string; adSetName: string;
  spend: Prisma.Decimal; purchaseValue: Prisma.Decimal; purchases: Prisma.Decimal; impressions: bigint; clicks: bigint;
  /** The oldest admin rate's effective day used (euro rows of a converted currency); null otherwise. */
  rateFrom: Date | null;
};

/**
 * Each live Meta ad set over the range: in the account's currency, or with `report` in euros plus the rows with no
 * rate (as adsCampaigns). Highest spend first; the name is the latest day's. [] when Meta isn't in `live`, no query.
 * ponytail: two scans of the range with `report`, as adsCampaigns.
 */
async function adSetSums(scope: Scope, range: DateRange, live: Partial<LiveAds>, report: boolean): Promise<SetRow[]> {
  const branch = metaBranch(live);
  if (!branch) return [];
  const sums = (mode: "account" | "eur" | "missing", list: EurEntry[] = []) => {
    const div = mode === "eur" ? Prisma.sql` / fx.per_eur` : Prisma.empty;
    return prisma.$queryRaw<SetRow[]>`
      SELECT "accountId", "campaignId", "adSetId", ${mode === "eur" ? Prisma.sql`${REPORT_CURRENCY}::text` : Prisma.sql`"currency"`} AS "currency",
             (array_agg("adSetName" ORDER BY "day" DESC))[1] AS "adSetName",
             SUM("spend"${div}) AS "spend", SUM("purchaseValue"${div}) AS "purchaseValue",
             SUM("purchases") AS "purchases", SUM("impressions") AS "impressions", SUM("clicks") AS "clicks",
             ${mode === "eur" ? Prisma.sql`MIN(fx.fx_rate_day)` : Prisma.sql`NULL::date`} AS "rateFrom"
      FROM "AdSetDay" ${mode === "account" ? Prisma.empty : eurJoin(list, mode === "eur" ? "inner" : "missing", "AdSetDay")}
      WHERE "workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId}
        AND "day" BETWEEN ${dayDate(range.from)}::date AND ${dayDate(range.to)}::date AND ${branch}
        ${mode === "missing" ? Prisma.sql`AND fx.per_eur IS NULL` : Prisma.empty}
      GROUP BY "accountId", "campaignId", "adSetId"${mode === "eur" ? Prisma.empty : Prisma.sql`, "currency"`}
      ORDER BY SUM("spend"${div}) DESC, "adSetId"`;
  };
  if (!report) return sums("account");
  const list = await eurList(await ratedCurrencies(), range);
  const [eur, missing] = await Promise.all([sums("eur", list), sums("missing", list)]);
  return [...eur, ...missing];
}

/** The key that ties ad sets to their campaign row: account, campaign and currency. */
export const adSetGroupKey = (r: { accountId: string; campaignId: string; currency: string }) => `${r.accountId}|${r.campaignId}|${r.currency}`;

/**
 * Each live Meta ad set over the range (and currency), grouped by adSetGroupKey, highest spend first; the name is the
 * latest day's. Empty when Meta isn't in `live` (the Google tab), without a query. `report` (GET ads/campaigns): in
 * euros as the campaign rows it nests under.
 */
export async function adsAdSets(scope: Scope, range: DateRange, live: Partial<LiveAds>, opts: { report?: boolean } = {}): Promise<Map<string, AdsAdSetDto[]>> {
  const out = new Map<string, AdsAdSetDto[]>();
  for (const r of await adSetSums(scope, range, live, !!opts.report)) {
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
  RATE_COLUMN,
];

/**
 * The ad set export: one row per ad set day of the live Meta accounts, numbers as numbers (empty where a ratio has no
 * divisor), in euros at the day's admin rate with its effective day in "Rate from"; a row with no rate stays in its
 * own currency, "Rate from" empty (R2's export rule). The campaign's name is its read name (AdCampaign), else its latest AdDay name.
 * ponytail: built in memory like adsExportRows; ~50 ad sets × 366 days is ~18k rows per account.
 */
export async function adSetExportRows(scope: Scope, range: DateRange, live: Partial<LiveAds>): Promise<Record<string, string | number | null>[]> {
  const meta = liveAdBranches(live, true).find((b) => b.platform === "META");
  if (!meta) return [];
  const where = { workspaceId: scope.workspaceId, brandId: scope.brandId, accountId: { in: meta.accountId.in }, day: { gte: dayDate(range.from), lte: dayDate(range.to) }, AND: [{ day: meta.day! }] };
  const rows = await prisma.adSetDay.findMany({
    where,
    orderBy: [{ day: "asc" }, { accountId: "asc" }, { spend: "desc" }, { adSetId: "asc" }],
    select: { day: true, accountId: true, campaignId: true, adSetName: true, currency: true, spend: true, impressions: true, clicks: true, purchases: true, purchaseValue: true },
  });
  const [title, list] = await Promise.all([campaignTitles(scope, meta.accountId.in, rows), eurList(rows.map((r) => r.currency), range)]);
  const rate = new Map(list.map((x) => [`${x.currency}|${x.day}`, x]));
  return rows.map((row) => {
    const x = rate.get(`${row.currency}|${dayOf(row.day)}`);
    const per = x ? D(x.perEur) : null;
    const r = per ? { ...row, currency: REPORT_CURRENCY, spend: row.spend.div(per), purchaseValue: row.purchaseValue.div(per) } : row;
    const t = totalsOf(r.currency, r.spend, r.purchases, r.purchaseValue);
    const e = efficiencyOf(r.spend, r.impressions, r.clicks);
    return {
      day: r.day.toISOString().slice(0, 10),
      account: adAccountShown("META", r.accountId),
      campaign: title(r),
      adSet: cleanTitle(r.adSetName),
      currency: r.currency,
      purchases: purchaseCount(r.purchases),
      spend: Number(t.spend),
      impressions: r.impressions,
      purchaseValue: Number(t.purchaseValue),
      cpc: e.cpc === null ? null : Number(e.cpc),
      clicks: r.clicks,
      roas: t.roas,
      ctr: e.ctr,
      cpm: e.cpm === null ? null : Number(e.cpm),
      costPerPurchase: t.costPerPurchase === null ? null : Number(t.costPerPurchase),
      rateFrom: x?.rateDay ?? null,
    };
  });
}

/** The ad set totals sheet: the day columns without Day, Meta's reach and frequency over the range, then Rate from. */
export const ADSET_TOTAL_COLUMNS: XlsxColumn[] = [
  ...ADSET_EXPORT_COLUMNS.filter((c) => c.key !== "day" && c.key !== "rateFrom"),
  { key: "reach", label: "Reach", width: 12, format: "int" },
  { key: "frequency", label: "Frequency", width: 11, format: "ratio" },
  RATE_COLUMN,
];

/**
 * The ad set export's totals: one row per live Meta ad set (and currency) over the range, EUR first, then by currency,
 * highest spend first within each, in euros as the campaign rows ("Rate from": the oldest admin rate's effective day used; empty for euro accounts and
 * rows with no rate). Reach and frequency can't be added up from days: they come from the reach read the Ads tab
 * kept for the same days (`reach`, by adSetId), empty otherwise; the export never asks Meta itself.
 */
export async function adSetTotalRows(scope: Scope, range: DateRange, live: Partial<LiveAds>, reach: Record<string, AdsReach>): Promise<Record<string, string | number | null>[]> {
  const meta = liveAdBranches(live, true).find((b) => b.platform === "META");
  if (!meta) return [];
  // EUR rows first, then the ones left in their own currency by currency, each by spend: amounts in different
  // currencies are never compared.
  const sets = (await adSetSums(scope, range, live, true)).sort((a, b) =>
    Number(b.currency === REPORT_CURRENCY) - Number(a.currency === REPORT_CURRENCY) || a.currency.localeCompare(b.currency)
    || D(b.spend).comparedTo(D(a.spend)) || a.adSetId.localeCompare(b.adSetId));
  const title = await campaignTitles(scope, meta.accountId.in, sets);
  return sets.map((s) => {
    const t = totalsOf(s.currency, D(s.spend), D(s.purchases), D(s.purchaseValue));
    const e = efficiencyOf(D(s.spend), Number(s.impressions), Number(s.clicks));
    const num = (v: string | null) => (v === null ? null : Number(v));
    return {
      account: adAccountShown("META", s.accountId),
      campaign: title(s),
      adSet: cleanTitle(s.adSetName),
      currency: s.currency,
      purchases: t.purchases,
      spend: Number(t.spend),
      impressions: Number(s.impressions),
      purchaseValue: Number(t.purchaseValue),
      cpc: num(e.cpc),
      clicks: Number(s.clicks),
      roas: t.roas,
      ctr: e.ctr,
      cpm: num(e.cpm),
      costPerPurchase: num(t.costPerPurchase),
      reach: Object.hasOwn(reach, s.adSetId) ? reach[s.adSetId].reach : null,
      frequency: Object.hasOwn(reach, s.adSetId) ? reach[s.adSetId].frequency : null,
      rateFrom: s.rateFrom ? dayOf(s.rateFrom) : null,
    };
  });
}
