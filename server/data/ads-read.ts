import { Prisma } from "@prisma/client";
import { addDays, dayDate, dayOf, endingBy, historyFrom, historyOf, liveAdBranches, liveAds, previousRange, rangeDays, shownAdPlatforms, type BackfillPlan, type LiveAds } from "./sources";
import {
  AD_BUDGET_PLATFORMS, AD_PLATFORMS, AD_SOURCE_KINDS, AD_PLATFORM_OF, ADS_WEEKS_AFTER, GOOGLE_DELIVERY_STATUSES, AD_WORDS, REPORT_CURRENCY, adAccountShown, type AdBudgetPlatform, type AdCampaignFilter, type AdsCampaignDto, type AdsDaysDto, type AdsSyncedWindow,
  type AdsCounts, type AdsFigures, type AdsGridDay, type AdsGridWeek, type AdsSummaryDto, type AdsTotals, type DateRange, type GoogleDeliveryStatus, type ShopRevenueOverSpend,
} from "@/shared";
import { brandZone } from "@/server/brand-zone";
import { prisma } from "@/server/db/prisma";
import { cleanTitle } from "@/server/text";
import type { XlsxColumn } from "@/server/api/xlsx";
import { convertedSpend } from "./budgets";
import { exVat } from "./sales-read";
import { adminRates } from "./currency-rates";
import { campaignKey, campaignNames } from "./ad-campaigns";

/**
 * Ads numbers for the Ads tab and its export, read only from AdDay (never from Meta or Google). Callers have checked ads.read.
 * One rule for which rows count (owner answer 23, B6), the same in the Ads tab (summary, campaigns, days, both exports),
 * the chat and the weekly digest: only the ad accounts connected now (`live`, from sources.ts liveAds: sources not
 * switched off), each platform up to its own syncedThrough; a platform whose first sync hasn't finished gives nothing
 * yet. A disconnected account's old rows stay in AdDay but are never read here. Every reader takes `live` (required).
 * Every query is scoped by workspace and brand; money is grouped by currency and never added across currencies,
 * except the shop-revenue ratio, whose spend is converted through the ECB rates and says so. Days are each ad account's own days.
 * Every read names its platforms (`platform IN (…)`): that is what lets Postgres use the (brandId, platform, day)
 * index; without it a read scans the whole table (Task 1a EXPLAIN).
 * ponytail: sums run per request over that index; at many campaigns × 366 days a per-day rollup would replace them.
 * Campaign names: AdCampaign.name (the last campaign read, ad-campaigns.ts) wins where a row exists; AdDay.campaignName
 * is the fallback for campaigns not read yet: adsCampaigns (the campaign table and the chat), adsExportRows and the
 * alerts (server/ads/alerts.ts) all apply it.
 */
type Scope = { workspaceId: string; brandId: string };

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

/**
 * CTR (clicks ÷ impressions, a ratio to 4 places), cost per click and cost per thousand impressions (money strings, 2
 * places), each null on a zero divisor. The one copy: the chat, the campaign rows and the day grid use it.
 */
export function efficiencyOf(spend: Prisma.Decimal, impressions: number, clicks: number) {
  return {
    ctr: impressions ? Math.round((clicks / impressions) * 10_000) / 10_000 : null,
    cpc: clicks ? spend.div(clicks).toFixed(2) : null,
    cpm: impressions ? spend.div(impressions).mul(1000).toFixed(2) : null,
  };
}

/**
 * The Meta funnel of a sum (adsDays with `funnel`): Meta campaign days only (Google has none, owner Q9). `missing*`:
 * campaign days whose column is null (not read yet, COUNT(*) − COUNT(col)); any makes that figure null (C-H4).
 * Counts, so a conversion to euros leaves them as they are.
 */
export type FunnelSums = { adds: number; pay: number; missingAdds: number; missingPay: number };
const addFunnel = (a: FunnelSums | undefined, b: FunnelSums | undefined): FunnelSums | undefined =>
  !a && !b ? undefined : { adds: (a?.adds ?? 0) + (b?.adds ?? 0), pay: (a?.pay ?? 0) + (b?.pay ?? 0), missingAdds: (a?.missingAdds ?? 0) + (b?.missingAdds ?? 0), missingPay: (a?.missingPay ?? 0) + (b?.missingPay ?? 0) };

type DaySums = { spend: Prisma.Decimal; value: Prisma.Decimal; purchases: Prisma.Decimal; impressions: number; clicks: number; funnel?: FunnelSums };
/** No funnel: one comes only with a Meta row, so a sum without one (Google only, or no rows) shows none, never 0. */
const noSums = (): DaySums => ({ spend: D(0), value: D(0), purchases: D(0), impressions: 0, clicks: 0 });
const addSums = (t: DaySums, r: Pick<AdsDayRow, "spend" | "purchaseValue" | "purchases" | "impressions" | "clicks" | "funnel">): DaySums => {
  const funnel = addFunnel(t.funnel, r.funnel);
  return {
    spend: t.spend.plus(r.spend), value: t.value.plus(r.purchaseValue), purchases: t.purchases.plus(r.purchases), impressions: t.impressions + r.impressions, clicks: t.clicks + r.clicks,
    ...(funnel ? { funnel } : {}),
  };
};
const figuresOf = (currency: string, t: DaySums): AdsFigures => ({
  ...totalsOf(currency, t.spend, t.purchases, t.value),
  impressions: t.impressions,
  clicks: t.clicks,
  ...efficiencyOf(t.spend, t.impressions, t.clicks),
  ...(t.funnel ? {
    addsToCart: t.funnel.missingAdds ? null : t.funnel.adds,
    paymentInfo: t.funnel.missingPay ? null : t.funnel.pay,
    funnelMissing: Math.max(t.funnel.missingAdds, t.funnel.missingPay),
  } : {}),
});

/**
 * adsDays rows folded per currency (never across currencies): the totals plus impressions, clicks, CTR, CPC and CPM,
 * and the funnel when the rows carry it.
 */
export function foldAdsDays(rows: AdsDayRow[]): AdsFigures[] {
  const by = new Map<string, DaySums>();
  for (const r of rows) by.set(r.currency, addSums(by.get(r.currency) ?? noSums(), r));
  return [...by].sort(([a], [b]) => a.localeCompare(b)).map(([currency, t]) => figuresOf(currency, t));
}

/** AdDay filters for the live accounts, each platform clipped to its own synced days; null when there is no branch. */
function liveWhere(live: Partial<LiveAds>) {
  const branches = liveAdBranches(live, true);
  return branches.length ? { platform: { in: branches.map((b) => b.platform) }, OR: branches } : null;
}
type Sums = { spend: Prisma.Decimal; purchases: Prisma.Decimal; purchaseValue: Prisma.Decimal };
const sumsToTotals = (by: Map<string, Sums>) =>
  [...by].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([currency, t]) => totalsOf(currency, t.spend, t.purchases, t.purchaseValue));

/**
 * One groupBy per range over both platforms: the totals per currency with every platform added (`all`), and per
 * platform. Money is never added across currencies.
 */
async function totals(scope: Scope, range: DateRange, live: Partial<LiveAds>) {
  const only = liveWhere(live);
  const groups = only
    ? await prisma.adDay.groupBy({
        by: ["platform", "currency"],
        where: { workspaceId: scope.workspaceId, brandId: scope.brandId, day: { gte: dayDate(range.from), lte: dayDate(range.to) }, ...only },
        _sum: { spend: true, purchases: true, purchaseValue: true },
      })
    : [];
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

/** totals()'s answer from adsDays rows already read (the report summary's one per-day groupBy): the same objects. */
function totalsOfRows(rows: AdsDayRow[]) {
  const add = (m: Map<string, Sums>, r: AdsDayRow) => {
    const t = m.get(r.currency) ?? { spend: D(0), purchases: D(0), purchaseValue: D(0) };
    m.set(r.currency, { spend: t.spend.plus(r.spend), purchases: t.purchases.plus(r.purchases), purchaseValue: t.purchaseValue.plus(r.purchaseValue) });
  };
  const all = new Map<string, Sums>();
  const per = new Map<AdBudgetPlatform, Map<string, Sums>>();
  for (const r of rows) {
    add(all, r);
    if (!per.has(r.platform)) per.set(r.platform, new Map());
    add(per.get(r.platform)!, r);
  }
  return { all: sumsToTotals(all), per: new Map([...per].map(([p, by]) => [p, sumsToTotals(by)])) };
}

/** The live branches as raw SQL over "AdDay" (adsCampaigns, the counts): each platform's accounts on its synced days. */
function liveSql(branches: ReturnType<typeof liveAdBranches>) {
  return Prisma.sql`AND (${Prisma.join(
    branches.map((b) => Prisma.sql`("platform" = ${b.platform}::"AdPlatform" AND "accountId" IN (${Prisma.join(b.accountId.in)}) AND "day" <= ${b.day!.lte}::date${b.day!.gte ? Prisma.sql` AND "day" >= ${b.day!.gte}::date` : Prisma.empty})`),
    " OR ",
  )})`;
}

/**
 * The /ads tiles' counts for both periods, in one query over the (brandId, platform, day) index and no currency join
 * (owner Q4): `campaigns` that spent in the period (any status, REMOVED included); `active` that spent on each live
 * platform's own last day held in the period (its syncedThrough, at most the period's end). A platform whose last day
 * is before the period adds nothing; when none has one in it, `active` is null ("—").
 */
async function adsCounts(scope: Scope, range: DateRange, prev: DateRange, live: Partial<LiveAds>): Promise<{ now: AdsCounts; previous: AdsCounts }> {
  const branches = liveAdBranches(live, true);
  const lastDays = (r: DateRange) => branches.flatMap((b) => {
    const held = dayOf(b.day!.lte);
    const last = held < r.to ? held : r.to;
    return last >= r.from ? [{ platform: b.platform, day: last }] : [];
  });
  const [lastNow, lastPrev] = [lastDays(range), lastDays(prev)];
  if (!branches.length) return { now: { campaigns: 0, active: null }, previous: { campaigns: 0, active: null } };
  const on = (list: { platform: AdBudgetPlatform; day: string }[]) =>
    list.length ? Prisma.join(list.map((x) => Prisma.sql`("platform" = ${x.platform}::"AdPlatform" AND "day" = ${dayDate(x.day)}::date)`), " OR ") : Prisma.sql`FALSE`;
  const key = Prisma.sql`("platform"::text || '|' || "accountId" || '|' || "campaignId")`;
  const [r] = await prisma.$queryRaw<{ campaignsNow: bigint; campaignsPrev: bigint; activeNow: bigint; activePrev: bigint }[]>`
      SELECT COUNT(DISTINCT ${key}) FILTER (WHERE "day" BETWEEN ${dayDate(range.from)}::date AND ${dayDate(range.to)}::date) AS "campaignsNow",
             COUNT(DISTINCT ${key}) FILTER (WHERE "day" BETWEEN ${dayDate(prev.from)}::date AND ${dayDate(prev.to)}::date) AS "campaignsPrev",
             COUNT(DISTINCT ${key}) FILTER (WHERE ${on(lastNow)}) AS "activeNow",
             COUNT(DISTINCT ${key}) FILTER (WHERE ${on(lastPrev)}) AS "activePrev"
      FROM "AdDay"
      WHERE "workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId} AND "platform" IN (${Prisma.join(branches.map((b) => Prisma.sql`${b.platform}::"AdPlatform"`))})
        AND "day" BETWEEN ${dayDate(prev.from)}::date AND ${dayDate(range.to)}::date AND "spend" > 0 ${liveSql(branches)}`;
  return {
    now: { campaigns: Number(r.campaignsNow), active: lastNow.length ? Number(r.activeNow) : null },
    previous: { campaigns: Number(r.campaignsPrev), active: lastPrev.length ? Number(r.activePrev) : null },
  };
}

/** foldAdsDays with REPORT_CURRENCY first (the report's order), then the currencies left without an admin-set rate. */
const eurFirst = (list: AdsFigures[]) => [...list].sort((a, b) => Number(b.currency === REPORT_CURRENCY) - Number(a.currency === REPORT_CURRENCY));

/**
 * Totals per currency for the range and for the same length before it, all platforms added and per platform
 * (`byPlatform`: Meta first, each platform with rows in either period), over the `live` accounts (see the header).
 * The range ends on the last day a platform in `live` has synced, so the period before isn't longer than the days
 * there are: exact for one platform (the Ads tabs, each digest block); a caller adding two picks a range both have.
 * `crmRead` (the ads/summary route passes the person's crm.read) adds shop revenue ÷ ad spend over the same accounts
 * and days (`ratioLive`: over these instead, when `live` is one platform of several); it defaults to false, so the
 * weekly digest never carries it. `report` (the /ads route) adds both periods in euros and the counts (AdsReport).
 */
export async function adsSummary(scope: Scope, asked: DateRange, opts: { crmRead?: boolean; live: Partial<LiveAds>; ratioLive?: Partial<LiveAds>; report?: boolean }): Promise<AdsSummaryDto> {
  const range = endingBy(asked, Object.values(opts.live).flatMap((l) => l?.syncedThrough ?? []).sort().at(-1));
  const prev = previousRange(range);
  const [figures, ratio, windows] = await Promise.all([
    opts.report ? reportFigures(scope, range, prev, opts.live) : Promise.all([totals(scope, range, opts.live), totals(scope, prev, opts.live)]).then(([now, before]) => ({ now, before, report: null })),
    opts.crmRead ? shopRevenueOverSpend(scope, range, opts.ratioLive ?? opts.live) : null,
    syncedWindows(scope, opts.live),
  ]);
  const { now, before, report } = figures;
  const { covers, all } = previousCoverage(windows, prev);
  const byPlatform = shownAdPlatforms().filter((p) => now.per.has(p) || before.per.has(p)).map((platform) => ({
    platform,
    totals: now.per.get(platform) ?? [],
    previous: before.per.get(platform) ?? [],
    previousCovered: covers(platform),
  }));
  return {
    totals: now.all, previous: before.all, previousRange: prev, byPlatform, ...(ratio ? { shopRevenueOverSpend: ratio } : {}),
    previousCovered: all, ...(report ? { report } : {}),
  };
}

/** Meta has a live account in `live`: the report's figures then carry its funnel (Google alone has none). */
const withMeta = (live: Partial<LiveAds>) => !!live.META?.externalIds.length;

/**
 * The report summary's figures (plan R2, P-F4/M-F1): one adsDays groupBy over both periods (previous.from..range.to),
 * split by day in JS; the account-currency totals for the existing fields from the same rows; then one CurrencyRate read
 * over the span, each period converted (toEur) and folded; and the counts query, beside the groupBy.
 */
async function reportFigures(scope: Scope, range: DateRange, prev: DateRange, live: Partial<LiveAds>) {
  const span = { from: prev.from, to: range.to };
  // The accounts' own currencies' rates beside the rows; eurList reads them itself for rows in any other currency.
  const known = Object.values(live).flatMap((l) => l?.currencies ?? []);
  const [rows, counts, rates] = await Promise.all([adsDays(scope, span, live, undefined, { funnel: withMeta(live) }), adsCounts(scope, range, prev, live), adminRates(known)]);
  const nowRows = rows.filter((r) => r.day >= range.from);
  const prevRows = rows.filter((r) => r.day < range.from);
  const currencies = rows.map((r) => r.currency);
  const list = await eurList(currencies, span, currencies.every((c) => c === REPORT_CURRENCY || known.includes(c)) ? rates : undefined);
  const [n, p] = [toEur(nowRows, list), toEur(prevRows, list)];
  return {
    now: totalsOfRows(nowRows),
    before: totalsOfRows(prevRows),
    report: {
      now: eurFirst(foldAdsDays(n.rows)),
      previous: eurFirst(foldAdsDays(p.rows)),
      counts,
      noRate: { now: n.noRate, previous: p.noRate },
    },
  };
}

/**
 * "Before" only when the previous period lies inside the synced history (owner): per platform its own window; `all`
 * (all platforms added) needs every synced platform's. A platform in its first sync (window null) doesn't count.
 * Shared by the Ads tab's summary and the chat's adsSummary tool.
 */
export function previousCoverage(windows: AdsDaysDto["synced"], prev: DateRange) {
  // Nor over a week Meta never gave (`skipped`), in either period: the one compared follows `prev`, at its length.
  const end = addDays(prev.to, rangeDays(prev));
  const covers = (p: AdBudgetPlatform) => { const w = windows[p]; return !!w && w.from <= prev.from && !w.skipped?.some((s) => s.from <= end && s.to >= prev.from); };
  const synced = AD_BUDGET_PLATFORMS.filter((p) => windows[p]);
  return { covers, all: synced.length > 0 && synced.every(covers) };
}

/**
 * Net sales without VAT (Task 2) ÷ ad spend over the same days, the spend converted to the shop's currency. Shopify
 * days are the brand's and ad days the ad account's, so the two may differ by a few hours (the screen says so).
 * Reads the ex-VAT figure alone (sales-read.ts exVat), for the range's currencies only. No figure when orders were
 * left out of the ex-VAT sum (exVatMissing): the ratio would read low. Spend of every platform in `live` (default:
 * the brand's live ad accounts on every platform, read here). Both sides count only the days of the range every one of
 * them holds (`days`), after the last week in it that Meta never gave (`skipped`: its orders would count without their
 * spend); none when there is no such day, or a platform's first sync isn't done.
 * On one platform's tab this is still every platform's spend (the web says so), not the totals beside it.
 */
export async function shopRevenueOverSpend(scope: Scope, range: DateRange, live?: Partial<LiveAds>): Promise<ShopRevenueOverSpend> {
  const ads = live ?? (await liveAds(scope));
  const [synced, { timeZone }] = await Promise.all([syncedWindows(scope, ads), brandZone(scope)]);
  const windows = Object.values(synced);
  const days = {
    from: windows.flatMap((w) => (w ? [w.from, ...(w.skipped ?? []).filter((s) => s.from <= range.to).map((s) => addDays(s.to, 1))] : [])).reduce((d, from) => (from > d ? from : d), range.from),
    to: windows.reduce((d, w) => (w && w.through < d ? w.through : d), range.to),
  };
  const none = (why: ShopRevenueOverSpend["why"], currency: string | null = null): ShopRevenueOverSpend => ({ ratio: null, currency, why, staleRateFrom: null, days });
  if (windows.some((w) => !w) || days.from > days.to) return { ...none("not_synced"), days: null };
  const vat = await exVat(scope, days, timeZone);
  if (vat.size > 1) return none("currencies");
  const [entry] = [...vat];
  if (!entry) return none("no_revenue");
  const [currency, shop] = entry;
  if (shop.netExVat === null || shop.exVatFrom !== null) return none("no_revenue", currency);
  if (shop.exVatMissing > 0) return none("vat_missing", currency);
  const spend = await convertedSpend(scope, days.from, days.to, currency, ads);
  if (!spend) return none("no_rate", currency);
  if (spend.total.isZero()) return none("no_spend", currency);
  return { ratio: D(shop.netExVat).div(spend.total).toDecimalPlaces(2).toNumber(), currency, why: null, staleRateFrom: spend.stale, days };
}

/** One campaign, as the campaign rows and the ads/days filter name it. */
export type AdsCampaignRef = { platform: AdBudgetPlatform; accountId: string; campaignId: string };

/** One platform's ads sums in one currency for one day (adsDays). `funnel` only with the funnel option, on Meta rows only. */
export type AdsDayRow = { platform: AdBudgetPlatform; currency: string; day: string; spend: Prisma.Decimal; impressions: number; clicks: number; purchases: Prisma.Decimal; purchaseValue: Prisma.Decimal; funnel?: FunnelSums };

/**
 * The brand's sums per platform, currency and day over the range, for the platforms in `live` and their live ad
 * accounts only, each platform clipped to its own syncedThrough (a stalled Google source never cuts Meta's days; a
 * platform not synced yet gives nothing). One query, one OR branch per platform (liveAdBranches). Ordered by day,
 * platform, currency. `campaign`: one campaign's rows only, ANDed with the live branches (so the clip still applies and
 * a disconnected account's campaign gives nothing). EXPLAIN on sma-testdb (2026-12-08, seqscan off as the table is
 * small): with the three ids each OR branch seeks the unique (brandId, platform, accountId, campaignId, day) index;
 * without them, the (brandId, platform, accountId, day) one.
 * `funnel` (the /ads report: summary, Days grid and its export): each Meta row also carries the Meta funnel sums and how
 * many campaign days of it are null (FunnelSums); without it the rows are as before, so the chat and the digest never
 * see the funnel.
 */
export async function adsDays(scope: Scope, range: DateRange, live: Partial<LiveAds>, campaign?: AdsCampaignRef, opts: { funnel?: boolean } = {}): Promise<AdsDayRow[]> {
  const only = liveWhere(live);
  if (!only) return [];
  const groups = await prisma.adDay.groupBy({
    by: ["platform", "currency", "day"],
    where: {
      workspaceId: scope.workspaceId, brandId: scope.brandId, day: { gte: dayDate(range.from), lte: dayDate(range.to) }, ...only,
      ...(campaign ? { AND: [{ platform: campaign.platform, accountId: campaign.accountId, campaignId: campaign.campaignId }] } : {}),
    },
    _sum: { spend: true, impressions: true, clicks: true, purchases: true, purchaseValue: true, addsToCart: true, paymentInfo: true },
    _count: { _all: true, addsToCart: true, paymentInfo: true },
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
    ...(opts.funnel && g.platform === "META" ? {
      funnel: {
        adds: g._sum.addsToCart ?? 0, pay: g._sum.paymentInfo ?? 0,
        missingAdds: g._count._all - g._count.addsToCart, missingPay: g._count._all - g._count.paymentInfo,
      },
    } : {}),
  }));
}

// ---- euros for /ads (owner Q11, plan R2): one rule, two entry points (toEur for rows, eurJoin for raw SQL) ---------
// The rates are the admin-set ones (CurrencyRate, currency-rates.ts; owner 2026-12-14), not the ECB's daily ones.

/**
 * One currency's rate for one day (1 EUR = `perEur` units, a decimal string sent whole, never rounded: amounts are
 * divided by it and rounded once, after summing). `rateDay`: the effective day of the admin rate used (null for EUR).
 */
export type EurEntry = { currency: string; day: string; perEur: string; rateDay: string | null };

/**
 * The rate of every (currency, day) of `span`: the admin rate with the latest effectiveFrom on or before the day, from
 * one CurrencyRate read. EUR is always in it at 1, so a euro account's rows always convert. A day before a currency's
 * first rate, or a currency with none, has no entry. At most REPORT_MAX_DAYS × 2 periods × currencies entries.
 * `read`: adminRates of at least these currencies, when the caller has it.
 */
export async function eurList(currencies: Iterable<string>, span: DateRange, read?: Awaited<ReturnType<typeof adminRates>>): Promise<EurEntry[]> {
  const wanted = [...new Set([REPORT_CURRENCY, ...currencies])];
  const rates = read ?? (await adminRates(wanted));
  const days = rangeDayList(span);
  return wanted.flatMap((currency) => days.flatMap((day) => {
    const r = rates.rate(currency, day);
    return r ? [{ currency, day, perEur: r.perEur.toString(), rateDay: r.from }] : [];
  }));
}

/**
 * adsDays rows in euros. `rows`: each row's spend and value ÷ its (currency, day) rate, counts unchanged, merged per
 * platform and day (the funnel counts added as they are); a row with no rate that day follows in its own currency (an "In XYZ" entry, never folded into
 * EUR), and its day goes to `noRate` (oldest first). `rateDays`: per day, the oldest effective day of the rates used
 * (absent for days of euro rows only).
 */
export type EurRows = { rows: AdsDayRow[]; noRate: string[]; rateDays: Map<string, string> };
export function toEur(rows: AdsDayRow[], list: EurEntry[]): EurRows {
  const rate = new Map(list.map((e) => [`${e.currency}|${e.day}`, e]));
  const merged = new Map<string, AdsDayRow>();
  const kept: AdsDayRow[] = [];
  const noRate = new Set<string>();
  const rateDays = new Map<string, string>();
  for (const r of rows) {
    const e = rate.get(`${r.currency}|${r.day}`);
    if (!e) { kept.push(r); noRate.add(r.day); continue; }
    const per = D(e.perEur);
    const key = `${r.platform}|${r.day}`;
    const m = merged.get(key);
    const spend = r.spend.div(per);
    const purchaseValue = r.purchaseValue.div(per);
    const funnel = addFunnel(m?.funnel, r.funnel);
    merged.set(key, m
      ? { ...m, spend: m.spend.plus(spend), purchaseValue: m.purchaseValue.plus(purchaseValue), purchases: m.purchases.plus(r.purchases), impressions: m.impressions + r.impressions, clicks: m.clicks + r.clicks, ...(funnel ? { funnel } : {}) }
      : { ...r, currency: REPORT_CURRENCY, spend, purchaseValue });
    if (e.rateDay && !(rateDays.get(r.day)! <= e.rateDay)) rateDays.set(r.day, e.rateDay);
  }
  const order = (a: AdsDayRow, b: AdsDayRow) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.platform < b.platform ? -1 : a.platform > b.platform ? 1 : a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : 0);
  return { rows: [...merged.values(), ...kept].sort(order), noRate: [...noRate].sort(), rateDays };
}

/** adsDays over the range, in euros (toEur): one groupBy and one CurrencyRate read. */
export async function adsDaysInEur(scope: Scope, range: DateRange, live: Partial<LiveAds>, campaign?: AdsCampaignRef, opts: { funnel?: boolean } = {}): Promise<EurRows> {
  const rows = await adsDays(scope, range, live, campaign, opts);
  return toEur(rows, await eurList(rows.map((r) => r.currency), range));
}

/**
 * The same conversion inside raw SQL over "AdDay" (or "AdSetDay": `table`): a join on the list (EUR rows join at 1). `inner`: only rows with a
 * rate; `missing`: a left join keeping only the rows with none (they stay in their own currency). Sum
 * `"spend" / fx.per_eur` and round once, after summing, in JS. The list's columns are named fx_* so the AdDay columns
 * stay unambiguous in the callers' filters. `fx.fx_rate_day`: the admin rate's effective day (null for EUR).
 */
export function eurJoin(list: EurEntry[], kind: "inner" | "missing" = "inner", table: "AdDay" | "AdSetDay" = "AdDay") {
  const json = JSON.stringify(list.map((e) => ({ fx_currency: e.currency, fx_day: e.day, per_eur: e.perEur, fx_rate_day: e.rateDay })));
  const t = Prisma.raw(`"${table}"`);
  const join = Prisma.sql`jsonb_to_recordset(${json}::jsonb) AS fx(fx_currency text, fx_day date, per_eur numeric, fx_rate_day date) ON fx.fx_currency = ${t}."currency" AND fx.fx_day = ${t}."day"`;
  return kind === "inner" ? Prisma.sql`JOIN ${join}` : Prisma.sql`LEFT JOIN ${join}`;
}

type CampaignRow = {
  platform: AdBudgetPlatform; accountId: string; campaignId: string; currency: string; campaignName: string;
  /** The ad account's own currency (its latest day's): the budget's. */
  accountCurrency: string;
  spend: Prisma.Decimal; purchaseValue: Prisma.Decimal; purchases: Prisma.Decimal; impressions: bigint; clicks: bigint;
};

/**
 * One row per campaign (and currency) over the range, highest spend first; the name is the latest day's, cleaned
 * (cleanTitle: platform text is data). Only the `live` accounts, each platform clipped to its own synced day, as adsDays.
 * `report` (the /ads routes): amounts in REPORT_CURRENCY through eurJoin, one row per campaign (a day with no rate is
 * left out of its sums); a campaign's days in a currency with no rate keep their own row, after the euro ones; a
 * campaign without spend reads zeros in EUR. A budget is in EUR at the rate in effect today (owner 2026-12-14: a budget
 * is a setting, not a day's spend), its account amount in `budget.original`; a currency with no rate keeps its own.
 * A status, delivery or budget the campaign read hasn't confirmed for STATUS_KEPT_MS is given as not known (null), as
 * before the first read: the days can keep syncing while every campaign read fails ("[ads] campaign read stopped").
 */
export const STATUS_KEPT_MS = 3 * 86_400_000;
export async function adsCampaigns(scope: Scope, range: DateRange, live: Partial<LiveAds>, filter?: AdCampaignFilter, now = new Date(), opts: { report?: boolean } = {}): Promise<AdsCampaignDto[]> {
  const branches = liveAdBranches(live, true);
  if (!branches.length) return [];
  const platforms = branches.map((b) => b.platform);
  const only = liveSql(branches);
  // "account": in each account's currency; "eur": in euros, one row per campaign; "missing": the rows with no rate
  // that day, in their own currency.
  const sums = (mode: "account" | "eur" | "missing", list: EurEntry[] = []) => {
    const div = mode === "eur" ? Prisma.sql` / fx.per_eur` : Prisma.empty;
    return prisma.$queryRaw<CampaignRow[]>`
      SELECT "platform", "accountId", "campaignId", ${mode === "eur" ? Prisma.sql`${REPORT_CURRENCY}::text` : Prisma.sql`"currency"`} AS "currency",
             (array_agg("currency" ORDER BY "day" DESC))[1] AS "accountCurrency",
             (array_agg("campaignName" ORDER BY "day" DESC))[1] AS "campaignName",
             SUM("spend"${div}) AS "spend", SUM("purchaseValue"${div}) AS "purchaseValue",
             SUM("purchases") AS "purchases", SUM("impressions") AS "impressions", SUM("clicks") AS "clicks"
      FROM "AdDay" ${mode === "account" ? Prisma.empty : eurJoin(list, mode === "eur" ? "inner" : "missing")}
      WHERE "workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId} AND "platform" IN (${Prisma.join(platforms.map((p) => Prisma.sql`${p}::"AdPlatform"`))})
        AND "day" BETWEEN ${dayDate(range.from)}::date AND ${dayDate(range.to)}::date ${only} ${mode === "missing" ? Prisma.sql`AND fx.per_eur IS NULL` : Prisma.empty}
      GROUP BY "platform", "accountId", "campaignId"${mode === "eur" ? Prisma.empty : Prisma.sql`, "currency"`}
      ORDER BY SUM("spend"${div}) DESC, "accountId", "campaignId"`;
  };
  // Report: the converted rows, then the rows with no rate as they are (the rate list of every rated currency).
  // ponytail: two scans of the range instead of one.
  let rows: CampaignRow[];
  const rated = opts.report ? await ratedCurrencies() : [];
  if (opts.report) {
    const list = await eurList(rated, range);
    const [eur, missing] = await Promise.all([sums("eur", list), sums("missing", list)]);
    rows = [...eur, ...missing];
  } else rows = await sums("account");
  // The live accounts' campaigns only: an old account's stay in the table but never show as ongoing. Only the rows the
  // answer needs: the campaigns that spent (their status, budget and name), plus for "all" the ones not removed and
  // for "active" the ongoing ones (REMOVED rows only pile up, never deleted). At hundreds of campaigns no paging is
  // needed; the ceiling is Google's 10,000 an account (Meta's read stops on time at a few thousand).
  const inLive = { workspaceId: scope.workspaceId, brandId: scope.brandId, platform: { in: platforms }, OR: branches.map((b) => ({ platform: b.platform, accountId: b.accountId })) };
  const spentIds = { campaignId: { in: [...new Set(rows.map((r) => r.campaignId))] } };
  const wanted = !filter ? [spentIds]
    : filter === "all" ? [spentIds, { status: { not: "REMOVED" as const } }]
    : [spentIds, { status: "ACTIVE" as const, OR: [{ endAt: null }, { endAt: { gt: now } }] }];
  const since = new Date(now.getTime() - STATUS_KEPT_MS);
  const [read, readAccountRows] = await Promise.all([
    prisma.adCampaign.findMany({ where: { ...inLive, AND: [{ OR: wanted }] }, orderBy: [{ accountId: "asc" }, { name: "asc" }] }),
    // "active" keeps an unread account's spend rows: which accounts have any campaign read lately.
    filter === "active" ? prisma.adCampaign.groupBy({ by: ["platform", "accountId"], where: { ...inLive, readAt: { gte: since } } }) : [],
  ]);
  const key = campaignKey;
  // A removed campaign stays removed however long ago that was read; the others only count while read lately.
  const info = new Map(read.filter((c) => c.status === "REMOVED" || c.readAt >= since).map((c) => [key(c), c]));
  const state = (c: (typeof read)[number] | undefined) =>
    !c ? null : c.status === "ACTIVE" && c.endAt && c.endAt <= now ? ("ENDED" as const) : c.status;
  // Google's delivery word, as a value the web has a label for. A campaign marked removed here (missing from the
  // last read) or past its end since that read still holds the word it had while live, so it says REMOVED or ENDED.
  const delivery = (c: (typeof read)[number] | undefined): GoogleDeliveryStatus | null =>
    !c || c.platform !== "GOOGLE" ? null
      : c.status === "REMOVED" ? "REMOVED"
      : state(c) === "ENDED" ? "ENDED"
      : GOOGLE_DELIVERY_STATUSES.find((s) => s === c.deliveryStatus) ?? "UNKNOWN";
  // Report: one rate read for the budgets' currencies, each at the rate in effect today (a future-dated rate waits).
  const today = dayOf(now);
  const rates = opts.report ? await adminRates(rated) : null;
  const budget = (c: (typeof read)[number] | undefined, currency: string): AdsCampaignDto["budget"] => {
    if (!c?.budget || !c.budgetPeriod) return null;
    const own = { amount: c.budget.toFixed(2), period: c.budgetPeriod, shared: c.budgetShared, currency };
    const rate = currency === REPORT_CURRENCY ? null : rates?.rate(currency, today);
    return rate ? { ...own, amount: c.budget.div(rate.perEur).toFixed(2), currency: REPORT_CURRENCY, original: { amount: own.amount, currency } } : own;
  };
  const dto = (r: CampaignRow): AdsCampaignDto => {
    const c = info.get(key(r));
    const { ctr, cpc } = efficiencyOf(D(r.spend), Number(r.impressions), Number(r.clicks));
    return {
      ...totalsOf(r.currency, D(r.spend), D(r.purchases), D(r.purchaseValue)),
      platform: r.platform,
      accountId: r.accountId,
      campaignId: r.campaignId,
      campaignName: cleanTitle(c?.name ?? r.campaignName),
      impressions: Number(r.impressions),
      clicks: Number(r.clicks),
      ctr,
      cpc,
      status: state(c),
      deliveryStatus: delivery(c),
      budget: budget(c, r.accountCurrency),
    };
  };
  if (!filter) return rows.map(dto);

  // A campaign read but with no spend in the range shows with zeros, in its account's currency (no AdDay row to take
  // it from). "all" leaves out removed campaigns that didn't spend; "active" keeps only the ongoing ones.
  // An account with no campaign read yet (just after deploy or connecting), or none lately, keeps its spend
  // list under "active" too, so the list is never empty only because nothing was read yet (owner, 2026-12-08).
  const ongoing = (c: (typeof read)[number]) => c.status === "ACTIVE" && !(c.endAt && c.endAt <= now);
  const readAccounts = new Set(readAccountRows.map((c) => `${c.platform}|${c.accountId}`));
  const spent = new Set(rows.map(key));
  const kept = filter === "active"
    ? rows.filter((r) => { const c = info.get(key(r)); return c ? ongoing(c) : !readAccounts.has(`${r.platform}|${r.accountId}`); })
    : rows;
  const idle = read.filter((c) => !spent.has(key(c)) && (filter === "active" ? info.has(key(c)) && ongoing(c) : c.status !== "REMOVED"));
  const currency = await accountCurrencies(scope, idle);
  const zeros = idle.flatMap((c) => {
    const cur = currency.get(`${c.platform}|${c.accountId}`);
    const zero = { campaignName: c.name, spend: D(0), purchaseValue: D(0), purchases: D(0), impressions: BigInt(0), clicks: BigInt(0) };
    // Report: one row per campaign in EUR (M-F3), its budget converted as above (none when the currency is unknown).
    if (opts.report) {
      const row = dto({ ...c, ...zero, currency: REPORT_CURRENCY, accountCurrency: cur ?? REPORT_CURRENCY });
      return [cur ? row : { ...row, budget: null }];
    }
    return cur ? [dto({ ...c, ...zero, currency: cur, accountCurrency: cur })] : [];
  });
  return [...kept.map(dto), ...zeros];
}

/**
 * Every currency an admin has set a rate for, for the rate list of a raw-SQL read (a row's currency need not be its
 * source's settings one). A row in any other currency has no rate anyway, so it shows in its own (eurJoin "missing").
 */
export async function ratedCurrencies() {
  return (await prisma.currencyRate.findMany({ distinct: ["currency"], select: { currency: true } })).map((r) => r.currency);
}

/** Each ad account's currency from its source's settings, for campaigns with no AdDay row to name it. */
async function accountCurrencies(scope: Scope, campaigns: { platform: AdBudgetPlatform; accountId: string }[]) {
  const out = new Map<string, string>();
  if (!campaigns.length) return out;
  const sources = await prisma.dataSource.findMany({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: { in: [...AD_SOURCE_KINDS] }, externalId: { in: [...new Set(campaigns.map((c) => c.accountId))] } },
    select: { kind: true, externalId: true, settings: true },
  });
  for (const s of sources) {
    const cur = (s.settings as { currency?: unknown } | null)?.currency;
    if (typeof cur === "string") out.set(`${AD_PLATFORM_OF[s.kind as keyof typeof AD_PLATFORM_OF]}|${s.externalId}`, cur);
  }
  return out;
}

/**
 * The figure columns of both exports in the Days table's screen order (owner: the export order answer), with the Q2
 * words (AD_WORDS): orders, cost, impressions, order value, average CPC, clicks, ROAS, CTR, CPM, cost per order.
 */
const FIGURE_COLUMNS: XlsxColumn[] = [
  { key: "purchases", label: AD_WORDS.purchases, width: 10, format: "decimal" },
  { key: "spend", label: AD_WORDS.spend, width: 12, format: "money" },
  { key: "impressions", label: AD_WORDS.impressions, width: 13, format: "int" },
  { key: "purchaseValue", label: AD_WORDS.purchaseValue, width: 14, format: "money" },
  { key: "cpc", label: AD_WORDS.cpc, width: 12, format: "money" },
  { key: "clicks", label: AD_WORDS.clicks, width: 10, format: "int" },
  { key: "roas", label: AD_WORDS.roas, width: 8, format: "ratio" },
  { key: "ctr", label: AD_WORDS.ctr, width: 8, format: "percent" },
  { key: "cpm", label: AD_WORDS.cpm, width: 10, format: "money" },
  { key: "costPerPurchase", label: AD_WORDS.costPerPurchase, width: 15, format: "money" },
];
/** Meta's funnel per row (owner: after Cost per order, before Rate from); empty for days not read yet, absent for Google. */
const FUNNEL_COLUMNS: XlsxColumn[] = [
  { key: "addsToCart", label: AD_WORDS.addsToCart, width: 13, format: "int" },
  { key: "paymentInfo", label: AD_WORDS.paymentInfo, width: 13, format: "int" },
];
/** "Rate from": the effective day of the admin rate used (CurrencyRate); empty for euro rows and rows left unconverted. */
export const RATE_COLUMN: XlsxColumn = { key: "rateFrom", label: "Rate from", width: 12, format: "date" };

export const EXPORT_COLUMNS: XlsxColumn[] = [
  { key: "day", label: "Day", width: 12, format: "date" },
  { key: "account", label: "Account", width: 22 },
  { key: "campaign", label: "Campaign", width: 40 },
  { key: "currency", label: "Currency", width: 10 },
  ...FIGURE_COLUMNS,
  ...FUNNEL_COLUMNS,
  RATE_COLUMN,
  { key: "platform", label: "Platform", width: 12 },
];

/** A day's (or a row's) figures as export cells: numbers as numbers, empty where a ratio has no divisor. */
const figureCells = (f: AdsFigures) => ({
  purchases: f.purchases, spend: Number(f.spend), impressions: f.impressions, purchaseValue: Number(f.purchaseValue), cpc: num(f.cpc), clicks: f.clicks,
  roas: f.roas, ctr: f.ctr, cpm: num(f.cpm), costPerPurchase: num(f.costPerPurchase),
});

/**
 * The export: one row per campaign day of the `live` accounts (see the header), numbers as numbers (ROAS to 2 places;
 * empty where it has no divisor); the day as "YYYY-MM-DD" (toXlsx writes it as a date). Amounts in euros at the
 * row's day's admin rate, its effective day in "Rate from"; a row with no rate stays in its own currency (owner N2:
 * the currency in its own column) with "Rate from" empty.
 * ponytail: built in memory; ~100 campaigns × a year is ~37k rows per platform, ~74k with Meta and Google both, and as many again for each year more.
 * Stream it if accounts get far bigger.
 */
export async function adsExportRows(scope: Scope, range: DateRange, live: Partial<LiveAds>): Promise<Record<string, string | number | null>[]> {
  const only = liveWhere(live);
  if (!only) return [];
  const rows = await prisma.adDay.findMany({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, day: { gte: dayDate(range.from), lte: dayDate(range.to) }, ...only },
    orderBy: [{ day: "asc" }, { accountId: "asc" }, { spend: "desc" }, { campaignId: "asc" }],
    select: { platform: true, day: true, accountId: true, campaignId: true, campaignName: true, currency: true, spend: true, impressions: true, clicks: true, purchases: true, purchaseValue: true, addsToCart: true, paymentInfo: true },
  });
  const [names, list] = await Promise.all([campaignNames(scope, rows), eurList(rows.map((r) => r.currency), range)]);
  const rate = new Map(list.map((e) => [`${e.currency}|${e.day}`, e]));
  return rows.map((r) => {
    const day = dayOf(r.day);
    const e = rate.get(`${r.currency}|${day}`);
    const per = e ? D(e.perEur) : null;
    const f = figuresOf(per ? REPORT_CURRENCY : r.currency, {
      spend: per ? r.spend.div(per) : r.spend, value: per ? r.purchaseValue.div(per) : r.purchaseValue, purchases: r.purchases, impressions: r.impressions, clicks: r.clicks,
    });
    return {
      day,
      account: adAccountShown(r.platform, r.accountId),
      campaign: cleanTitle(names.get(campaignKey(r)) ?? r.campaignName),
      currency: f.currency,
      ...figureCells(f),
      addsToCart: r.addsToCart,
      paymentInfo: r.paymentInfo,
      rateFrom: e?.rateDay ?? null,
      platform: AD_PLATFORMS[r.platform].label,
    };
  });
}

// ---- the day grid (ads/days, the Days table and its export) ---------------------------------------------------------

/**
 * Each live platform's synced window (`synced` in AdsDaysDto): null until its first sync has finished, else from its
 * history's first day through its syncedThrough. That first day, per live source: what its history stamp says
 * (sources.ts historyFrom), as days without spend have no row; without a stamp, the earlier of its saved plan's start
 * (`settings.backfill`) and its first AdDay row. With several accounts on a platform, the latest of those (every
 * account has that day). `historyRead`: the platform has nothing older. `skipped`: weeks after `from` it never gave.
 * A source with neither starts at its syncedThrough. `only`: just that platform (a campaign's panel).
 */
export async function syncedWindows(scope: Scope, live: Partial<LiveAds>, only?: AdBudgetPlatform): Promise<AdsDaysDto["synced"]> {
  const platforms = AD_BUDGET_PLATFORMS.filter((p) => live[p]?.externalIds.length && (!only || p === only));
  const out: AdsDaysDto["synced"] = {};
  const synced = platforms.filter((p) => live[p]!.syncedThrough);
  for (const p of platforms) if (!live[p]!.syncedThrough) out[p] = null;
  if (!synced.length) return out;
  const kinds = AD_SOURCE_KINDS.filter((k) => synced.includes(AD_PLATFORM_OF[k]));
  const [sources, firsts] = await Promise.all([
    prisma.dataSource.findMany({
      where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: { in: [...kinds] }, status: { not: "OFF" } },
      select: { kind: true, externalId: true, settings: true },
    }),
    prisma.adDay.groupBy({
      by: ["platform", "accountId"],
      where: { workspaceId: scope.workspaceId, brandId: scope.brandId, platform: { in: synced }, OR: synced.map((p) => ({ platform: p, accountId: { in: live[p]!.externalIds } })) },
      _min: { day: true },
    }),
  ]);
  for (const p of synced) {
    const through = live[p]!.syncedThrough!;
    const mine = sources.filter((s) => AD_PLATFORM_OF[s.kind as (typeof AD_SOURCE_KINDS)[number]] === p && live[p]!.externalIds.includes(s.externalId));
    const starts = mine.map((s) => {
      const read = historyFrom(s.settings);
      if (read) return read;
      const plan = (s.settings as { backfill?: BackfillPlan } | null)?.backfill?.start;
      const first = firsts.find((f) => f.platform === p && f.accountId === s.externalId)?._min.day;
      const known = [plan, first ? dayOf(first) : undefined].filter((d): d is string => !!d).sort();
      return known[0] ?? through;
    });
    const from = starts.sort().at(-1) ?? through;
    const done = mine.length > 0 && mine.every((s) => historyOf(s.settings)?.doneAt);
    const skipped = mine.flatMap((s) => historyOf(s.settings)?.skipped ?? []).filter((s) => s.to >= from);
    out[p] = { from: from < through ? from : through, through, ...(done && { historyRead: true as const }), ...(skipped.length && { skipped }) };
  }
  return out;
}

/** The days of a range, oldest first. */
function rangeDayList(range: DateRange) {
  const n = rangeDays(range);
  return Array.from({ length: n }, (_, i) => addDays(range.from, i));
}

/** Monday of a day's week ("YYYY-MM-DD", UTC days). */
const mondayOf = (day: string) => addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));

/** The Meta funnel of a day Meta has read and had no rows on: nothing added to cart, nothing missing (owner L2). */
const zeroFunnel = (): FunnelSums => ({ adds: 0, pay: 0, missingAdds: 0, missingPay: 0 });

/**
 * One currency's grid: every day of the range, "full" where every platform in `synced` has read it (no rows: 0),
 * "partial" where only some have (`missing` names the others), "unsynced" where none has (no figures, never 0).
 * The Meta funnel (owner, 2026-12-14, L2): in a block that carries it (some Meta row of this currency has a funnel),
 * a day inside Meta's synced window with no Meta row at all, in any currency, reads 0: Meta was read and had nothing.
 * A day outside that window, or one whose Meta rows sit in another currency's block (no rate), has no funnel (no
 * mark); a block with no Meta funnel (Google only) never gets one. Limit: a block carries the funnel only when it has
 * at least one Meta row in the range, so a range in which Meta spent nothing at all shows no funnel, not 0s (on the Meta
 * tab such a range has no block to show anyway).
 */
function grid(range: DateRange, rows: AdsDayRow[], synced: AdsDaysDto["synced"], currency: string, noRate: Set<string> = new Set()) {
  // A platform in its first sync (window null) is not "missing" (owner, 2026-12-08): the tab's "reading history" line
  // says so. Partial is kept for a platform lagging behind or a day before its history starts. None synced: unsynced.
  const platforms = AD_BUDGET_PLATFORMS.filter((p) => synced[p]);
  const byDay = new Map<string, DaySums>();
  for (const r of rows) if (r.currency === currency) byDay.set(r.day, addSums(byDay.get(r.day) ?? noSums(), r));
  const meta = synced.META;
  const funnelBlock = !!meta && rows.some((r) => r.currency === currency && r.funnel);
  const metaDays = new Set(rows.flatMap((r) => (r.platform === "META" ? [r.day] : [])));
  const unread = (w: AdsSyncedWindow, day: string) => day < w.from || day > w.through || !!w.skipped?.some((s) => day >= s.from && day <= s.to);
  const readEmpty = (day: string) => funnelBlock && !unread(meta!, day) && !metaDays.has(day);
  return rangeDayList(range).map((day): { cell: AdsGridDay; sums: DaySums | null } => {
    const missing = platforms.filter((p) => {
      const w = synced[p];
      return !w || unread(w, day);
    });
    if (missing.length === platforms.length) return { cell: { day, state: "unsynced", missing, figures: null }, sums: null };
    // No Meta row that day: 0 when Meta read it (readEmpty), else no funnel, so the cell is empty rather than 0.
    const held = byDay.get(day) ?? noSums();
    const sums = !held.funnel && readEmpty(day) ? { ...held, funnel: zeroFunnel() } : held;
    // The euro grid's day with rows left in their own currency (no rate): partial, saying why.
    const unrated = currency === REPORT_CURRENCY && noRate.has(day);
    return { cell: { day, state: missing.length || unrated ? "partial" : "full", missing, figures: figuresOf(currency, sums), ...(unrated ? { reason: "no_rate" as const } : {}) }, sums };
  });
}

/** Monday weeks of a grid (B2): sums over the week's synced days; "unsynced" when none is, "partial" when some aren't full. */
function weeksOf(days: ReturnType<typeof grid>, currency: string): AdsGridWeek[] {
  const weeks = new Map<string, ReturnType<typeof grid>>();
  for (const d of days) weeks.set(mondayOf(d.cell.day), [...(weeks.get(mondayOf(d.cell.day)) ?? []), d]);
  return [...weeks].map(([day, list]) => {
    const missing = AD_BUDGET_PLATFORMS.filter((p) => list.some((d) => d.cell.missing.includes(p)));
    const counted = list.flatMap((d) => (d.sums ? [d.sums] : []));
    if (!counted.length) return { day, days: list.length, state: "unsynced", missing, figures: null };
    const sums = counted.reduce((t, s) => addSums(t, { spend: s.spend, purchaseValue: s.value, purchases: s.purchases, impressions: s.impressions, clicks: s.clicks, funnel: s.funnel }), noSums());
    const unrated = list.some((d) => d.cell.reason === "no_rate");
    return { day, days: list.length, state: list.every((d) => d.cell.state === "full") ? "full" : "partial", missing, figures: figuresOf(currency, sums), ...(unrated ? { reason: "no_rate" as const } : {}) };
  });
}

/**
 * GET ads/days: the range's day grid per currency (Meta and Google added, owner N1), most spend first, with each
 * currency's totals, Monday weeks for ranges over ADS_WEEKS_AFTER days, and each live platform's synced window.
 * `campaign`: that campaign only, and its platform's window only. A campaign whose account isn't live gives nothing.
 * `report` also carries the Meta funnel when Meta is in `live` (AdsFigures.addsToCart, paymentInfo, funnelMissing).
 * ponytail: a third scan per ads tab load of the rows summary and campaigns read, a fourth with the euros beside another currency (about 37k a year per platform at 100
 * campaigns); a per-day rollup table would replace all three if accounts get far bigger.
 */
export async function adsDaysView(scope: Scope, range: DateRange, live: Partial<LiveAds>, campaign?: AdsCampaignRef, opts: { report?: boolean } = {}): Promise<AdsDaysDto> {
  return (await daysView(scope, range, live, campaign, opts)).view;
}

/** adsDaysView with what the Days export also needs: the days and rate days of the conversion (report only). */
async function daysView(scope: Scope, range: DateRange, live: Partial<LiveAds>, campaign: AdsCampaignRef | undefined, opts: { report?: boolean }) {
  // A campaign: its platform's window only, and its rows only while its account is live.
  let rowsLive = live;
  if (campaign) {
    const l = live[campaign.platform];
    live = l?.externalIds.length ? { [campaign.platform]: l } : {};
    rowsLive = l?.externalIds.includes(campaign.accountId) ? live : {};
  }
  const [read, synced] = await Promise.all([
    opts.report ? adsDaysInEur(scope, range, rowsLive, campaign, { funnel: withMeta(rowsLive) }) : adsDays(scope, range, rowsLive, campaign).then((rows): EurRows => ({ rows, noRate: [], rateDays: new Map() })),
    syncedWindows(scope, live, campaign?.platform),
  ]);
  const { rows } = read;
  const noRate = new Set(read.noRate);
  // Report: EUR first, then the currencies left unconverted; otherwise most spend first.
  const currencies = foldAdsDays(rows).sort((a, b) => (opts.report ? Number(b.currency === REPORT_CURRENCY) - Number(a.currency === REPORT_CURRENCY) : 0) || Number(b.spend) - Number(a.spend) || a.currency.localeCompare(b.currency));
  const view: AdsDaysDto = {
    currencies: currencies.map((totals) => {
      const days = grid(range, rows, synced, totals.currency, noRate);
      return {
        currency: totals.currency,
        totals,
        days: days.map((d) => d.cell),
        ...(rangeDays(range) > ADS_WEEKS_AFTER ? { weeks: weeksOf(days, totals.currency) } : {}),
      };
    }),
    synced,
  };
  return { view, read };
}

/** An export's columns: Add to carts and Payment info only when Meta is in it (Google has no funnel: owner, 2026-12-14). */
export function exportColumns(columns: XlsxColumn[], withMeta: boolean): XlsxColumn[] {
  return withMeta ? columns : columns.filter((c) => c.key !== "addsToCart" && c.key !== "paymentInfo");
}

/** The Days export (owner: the SCREEN order, the Q2 words), then the rate's effective day and a note. */
export const DAYS_EXPORT_COLUMNS: XlsxColumn[] = [
  { key: "day", label: "Day", width: 12, format: "date" },
  { key: "currency", label: "Currency", width: 10 },
  ...FIGURE_COLUMNS,
  ...FUNNEL_COLUMNS,
  RATE_COLUMN,
  { key: "note", label: "Note", width: 36 },
];

const num = (v: string | null) => (v === null ? null : Number(v));

/**
 * The Days export (B4): the euro grid's days, one row per day, partial days noted (the reason, never an empty platform
 * list), unsynced days left out; then per day the rows that had no rate, in their own currency, noted "No euro rate".
 * "Rate from": the oldest effective day of the rates used that day.
 */
export async function adsDaysExportRows(scope: Scope, range: DateRange, live: Partial<LiveAds>): Promise<Record<string, string | number | null>[]> {
  const { view, read } = await daysView(scope, range, live, undefined, { report: true });
  const daysWithRows = new Set(read.rows.map((r) => `${r.currency}|${r.day}`));
  const note = (d: AdsGridDay, euro: boolean) => !euro ? "No euro rate"
    : [
        ...(d.missing.length ? [`${d.missing.map((p) => AD_PLATFORMS[p].label).join(" and ")} not all synced`] : []),
        ...(d.reason === "no_rate" ? ["some amounts have no euro rate (in their own currency)"] : []),
      ].map((t, i) => (i ? t : `Partial: ${t}`)).join("; ");
  const rows = view.currencies.flatMap((c) => {
    const euro = c.currency === REPORT_CURRENCY;
    return c.days.flatMap((d) => {
      // A currency left unconverted: only its days that had rows.
      if (!d.figures || (!euro && !daysWithRows.has(`${c.currency}|${d.day}`))) return [];
      return [{ day: d.day, currency: c.currency, ...figureCells(d.figures), addsToCart: d.figures.addsToCart ?? null, paymentInfo: d.figures.paymentInfo ?? null, rateFrom: euro ? (read.rateDays.get(d.day) ?? null) : null, note: note(d, euro) }];
    });
  });
  const order = new Map(view.currencies.map((c, i) => [c.currency, i]));
  return rows.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : order.get(a.currency)! - order.get(b.currency)!));
}
