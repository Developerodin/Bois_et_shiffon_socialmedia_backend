import type { AccountProblemId } from "./account-problems";
import type { PermissionKey } from "./permissions";
import type { BrandZoneDto } from "./brand-zone";

/** Outside sources of daily numbers (prisma DataSourceKind). */
export const DATA_SOURCE_KINDS = ["SEARCH_CONSOLE", "POST_METRICS", "SHOPIFY_ORDERS", "META_ADS", "SHOPIFY_QUOTES", "GOOGLE_ADS", "GOOGLE_BUSINESS"] as const;
export type DataSourceKind = (typeof DATA_SOURCE_KINDS)[number];
export type DataSourceStatus = "ACTIVE" | "ERROR" | "OFF";

/** How each kind is named in a URL (`data-sources/:kind/sync`). */
export const DATA_SOURCE_SLUGS = {
  SEARCH_CONSOLE: "search-console",
  POST_METRICS: "post-metrics",
  SHOPIFY_ORDERS: "shopify-orders",
  META_ADS: "meta-ads",
  SHOPIFY_QUOTES: "shopify-quotes",
  GOOGLE_ADS: "google-ads",
  GOOGLE_BUSINESS: "google-business",
} as const satisfies Record<DataSourceKind, string>;
export type DataSourceSlug = (typeof DATA_SOURCE_SLUGS)[DataSourceKind];

/** The key a person needs to see a kind's numbers, its sync state, or press its Sync now. Enforced by the server. */
export const READ_KEY = {
  SEARCH_CONSOLE: "analytics.read",
  POST_METRICS: "analytics.read",
  SHOPIFY_ORDERS: "crm.read",
  META_ADS: "ads.read",
  /** Quote status, expiry and payment reminders: the quotes carry customer contact details */
  SHOPIFY_QUOTES: "crm.manage",
  GOOGLE_ADS: "ads.read",
  /** A Business Profile location: the review copy and the daily numbers (behind GOOGLE_BUSINESS_SYNC_ENABLED) */
  GOOGLE_BUSINESS: "analytics.read",
} as const satisfies Record<DataSourceKind, PermissionKey>;

/** The kinds that fill AdDay, and the platform each writes as (AdDay.platform). */
export const AD_SOURCE_KINDS = ["META_ADS", "GOOGLE_ADS"] as const;
export type AdSourceKind = (typeof AD_SOURCE_KINDS)[number];
export const AD_PLATFORM_OF = { META_ADS: "META", GOOGLE_ADS: "GOOGLE" } as const satisfies Record<AdSourceKind, AdBudgetPlatform>;

/** Who a kind's sync asks, as a cause's sentence names them (problemText in account-problems.ts). */
export const SYNC_PROVIDER = {
  SEARCH_CONSOLE: "Google",
  POST_METRICS: "Meta",
  SHOPIFY_ORDERS: "Your store",
  META_ADS: "Meta",
  SHOPIFY_QUOTES: "Your store",
  GOOGLE_ADS: "Google",
  GOOGLE_BUSINESS: "Google",
} as const satisfies Record<DataSourceKind, string>;

/** Why the last sync didn't fully succeed, as a kind the apps word themselves. */
export type DataSyncReason = "reconnect" | "permission" | "partial" | "failed" | "rate_limited";

/** The only error texts ever stored or returned for a sync: provider text is logged, never shown. */
export const DATA_SYNC_ERRORS: Record<DataSyncReason, string> = {
  reconnect: "The account needs reconnecting. Reconnect it in Connections.",
  permission: "The account didn't grant access to these numbers. Reconnect it and allow access.",
  partial: "Some days are still loading.",
  failed: "The last sync couldn't read the numbers. It tries again tomorrow, or press Sync now.",
  rate_limited: "The provider asked us to slow down. The next sync picks up where this one stopped.",
};

/**
 * DataSource.lastResult. `okAt`: the last successful sync ("Updated 3 h ago"). `at`: when the last run ended;
 * `startedAt`: when it started (absent on rows written before it was recorded). `cause`: the known cause behind `reason`
 * (account-problems.ts); `error` is then its sentence.
 */
export type DataSyncResult = { at: string; startedAt?: string | null; okAt: string | null; reason: DataSyncReason | null; cause?: AccountProblemId; count: number; error: string | null };

/**
 * A run of the source in hand: "running" since it started, or "queued" to start at `since` (Sync now, or the
 * follow-up of a run that stopped partway). null: nothing due in the next couple of minutes.
 */
export type DataSyncRun = {
  state: "queued" | "running";
  since: string | null;
  /** A history window (a backfill job), not a daily, manual or follow-up run. */
  backfill: boolean;
} | null;

/**
 * Shopify orders only: the history past 60 days. `allOrders`: the store lets us read every order (null: not known
 * yet); `visibleSince` (an ISO date) while it doesn't; `loading` while the history is being read, `through` the last
 * day it holds so far (null before its first window).
 */
export type OrderHistoryDto = { allOrders: boolean | null; visibleSince: string | null; through: string | null; loading: boolean };

/** GET data-sources: one per source the person may see. `label` only for people who manage integrations. */
export type DataSourceDto = {
  id: string;
  kind: DataSourceKind;
  label?: string | null;
  status: DataSourceStatus;
  /** The connection it reads through was disconnected: nothing new arrives until another is chosen or it is reconnected. */
  disconnected?: true;
  lastResult: DataSyncResult | null;
  /** A run queued or running now (the job table's word, so a run that died never shows as running). */
  sync: DataSyncRun;
  /** "YYYY-MM-DD", the last provider day held contiguously */
  syncedThrough: string | null;
  /** Its first sync has read some days but not all yet: `syncedThrough` is still in the past. Never a later gap being read. */
  firstSync?: true;
  /** SEARCH_CONSOLE's chosen site only: the last of those days Google has finished counting (it is 2 to 3 days late), where its report ranges end. */
  reportedThrough?: string | null;
  /** The zone the provider's days are in (Google: Pacific; Meta Ads: the account's), when it says */
  reportsInZone: string | null;
  /** SHOPIFY_ORDERS only (null when there is nothing to say). */
  history?: OrderHistoryDto | null;
};

/**
 * The currencies the ECB publishes a daily euro reference rate for (EUR itself excluded: 1 EUR = 1 EUR). The only
 * currencies rates are fetched for, converted between or accepted for a budget. Taken from the ECB's own series on
 * 2026-11-26 (those with a rate that week; BGN stopped when Bulgaria joined the euro). A currency that joins the euro
 * or is suspended has to be removed by hand: its rates then stop and conversions to it go stale.
 */
export const ECB_CURRENCIES = [
  "AUD", "BRL", "CAD", "CHF", "CNY", "CZK", "DKK", "GBP", "HKD", "HUF", "IDR", "ILS", "INR", "ISK", "JPY", "KRW", "MXN",
  "MYR", "NOK", "NZD", "PHP", "PLN", "RON", "SEK", "SGD", "THB", "TRY", "USD", "ZAR",
] as const;
export type EcbCurrency = (typeof ECB_CURRENCIES)[number];
export const isEcbCurrency = (c: unknown): c is EcbCurrency => typeof c === "string" && (ECB_CURRENCIES as readonly string[]).includes(c);

/** ContentItem.channel (prisma ContentChannel). */
export type PostChannel =
  | "INSTAGRAM_POST" | "INSTAGRAM_CAROUSEL" | "INSTAGRAM_REEL" | "INSTAGRAM_STORY" | "FACEBOOK_POST" | "FACEBOOK_REEL"
  | "FACEBOOK_STORY" | "PINTEREST_PIN" | "THREADS_POST" | "LINKEDIN_POST" | "X_POST";

/** A post's numbers from its latest read; null where the platform gives none (show "—", not 0). */
export type PostMetricsDto = {
  views: number | null;
  reach: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  saves: number | null;
  interactions: number | null;
  /**
   * Instagram stories only (null for posts): taps forward, back, exits and next-story swipes. A story's numbers are
   * read once, 20 h after its first frame: views, replies (in `comments`), shares and interactions summed over its
   * frames, `reach` the highest frame's (people overlap).
   */
  navigation: number | null;
};

/**
 * GET insights/posts?from&to (analytics.read): one per Instagram, Facebook or Threads post published in the range,
 * Instagram stories included (channel INSTAGRAM_STORY, `final` once read; story numbers follow analytics.read too).
 */
export type PostInsightDto = {
  attemptId: string;
  contentItemId: string;
  title: string | null;
  channel: PostChannel;
  /** ISO instant */
  publishedAt: string;
  /** null until the first read */
  metrics: PostMetricsDto | null;
  /** ISO instant of the latest read ("Updated 3 h ago"), or null */
  readAt: string | null;
  /** Past day 365 (a story: once read): these numbers are the last read and won't change */
  final: boolean;
};
export type PostInsightsDto = { posts: PostInsightDto[] };

/** PUT data-sources/shopify-orders: turn on the orders sync for one of the brand's Shopify connections. Never a token. */
export type TurnOnShopifyOrdersBody = { connectionId: string };

/**
 * Order totals over a range, excluding test and cancelled orders. Money is a decimal string in the entry's currency
 * (never added across currencies). gross = netSales + discounts, so sales before discounts but after refunds (lower than
 * Shopify's own "gross sales" when orders were refunded); netSales is after discounts, refunds and edits;
 * refunded is display only (already in netSales and total). Unadjusted: VAT is not taken out.
 */
export type SalesTotals = { orders: number; gross: string; discounts: string; netSales: string; total: string; refunded: string };
export type SalesDay = SalesTotals & { day: string };
/**
 * One currency: totals for from..to, the same-length period just before it, and its days that had orders. Totals are
 * as Shopify reports them (VAT included where the shop's prices include it). `netExVat`: net sales without VAT for
 * exVatFrom..to (exVatFrom null = the whole range; netExVat null = no day of the range has it yet, as orders read
 * before the change don't); `exVatMissing` orders were left out of it (their VAT couldn't be read).
 */
export type SalesCurrency = {
  currency: string;
  totals: SalesTotals;
  previous: SalesTotals;
  days: SalesDay[];
  netExVat: string | null;
  exVatFrom: string | null;
  exVatMissing: number;
};
/** GET sales/summary?from&to (brand-local "YYYY-MM-DD", inclusive). Needs crm.read. */
export type SalesSummaryDto = {
  currencies: SalesCurrency[];
  /** Days of the range whose orders may not all be read yet (today always): without orders here, not a day without sales. */
  unread: string[];
  /** False when a day of either period may not be all read (today alone doesn't count): a rise or fall could then be one that never happened, so "was" figures are hidden. */
  comparable: boolean;
};

// ---- Search Console ----------------------------------------------------------------------------------------------

/** Google reports Search Console days in Pacific time; SearchDay keeps them as Google's days. */
export const SEARCH_CONSOLE_ZONE = "America/Los_Angeles";
/** The longest from..to the Growth reports and Ads reads accept, in days: ten years, more than any source holds. Only a bound on what a request can ask for. */
export const REPORT_MAX_DAYS = 3_660;

/** GET google/sites?connectionId: the Google account's verified sites, and the brand's chosen one while a working login reads it (this or another). */
export type SearchSiteDto = { siteUrl: string; permissionLevel: string };
export type SearchSitesDto = { sites: SearchSiteDto[]; chosen: string | null };
/** PUT data-sources/search-console */
export type ChooseSearchSiteBody = { connectionId: string; siteUrl: string };

/** ctr = clicks / impressions; position = impression-weighted average. Both null with no impressions. */
export type SearchMetrics = { clicks: number; impressions: number; ctr: number | null; position: number | null };
export type SearchDayRow = SearchMetrics & { day: string };
export type SearchPageRow = SearchMetrics & { page: string };

export const SEARCH_PAGE_SORTS = ["clicks", "impressions"] as const;
export type SearchPageSort = (typeof SEARCH_PAGE_SORTS)[number];
export const SEARCH_PAGES_LIMIT = 50;

/**
 * GET search/summary?from&to (inclusive "YYYY-MM-DD", Google's days). `hasSite` false: no site chosen yet (all zero).
 * `siteUrl` only for people with integrations.manage (else absent).
 * `range`: the one asked for, ending at the last day Google has finished counting when that is earlier (it is 2 to 3 days late).
 * `previous`: the equal-length range just before it. `days`: the SITE rows held in the range (a day not synced yet is
 * missing).
 */
export type SearchSummaryDto = {
  hasSite: boolean;
  siteUrl?: string | null;
  daysIn: typeof SEARCH_CONSOLE_ZONE;
  range: { from: string; to: string };
  previousRange: { from: string; to: string };
  totals: SearchMetrics;
  previous: SearchMetrics;
  days: SearchDayRow[];
  /** The first day from which every day is stored (null: none yet). A range starting earlier has totals from this day on, and the tab says so. */
  dataFrom: string | null;
  /** All the days Google still has are read: nothing older will come. False while they are being read in the background. */
  historyRead: boolean;
  /** False when the previous period starts before dataFrom, or Google has finished no day of the range: its "was" figures would compare against missing days, so they are hidden (owner). */
  previousCovered: boolean;
};

/**
 * GET search/pages?from&to&sort=clicks|impressions&cursor: pages summed over the range, SEARCH_PAGES_LIMIT at a time.
 * Built from each day's top pages, so their sums sit below the site total; say so on screen. `nextCursor` is opaque
 * and only valid with the same sort.
 */
export type SearchPagesDto = { pages: SearchPageRow[]; nextCursor: string | null };

export const SEARCH_QUERIES_LIMIT = 50;
export type SearchQueryRow = SearchMetrics & { query: string };
/**
 * GET search/queries?from&to&sort=clicks|impressions&cursor[&page=<url>]: search queries summed over the range,
 * SEARCH_QUERIES_LIMIT at a time (with `page`: the queries that led to that page, any spelling of its URL).
 * Built from each day's top 500 queries (or query-page pairs), and Google leaves rare queries out for privacy, so the
 * sums sit below the site's (or page's) total: `coverage` is the share they cover over the range's days that have
 * query rows (null when the total is 0). `since`: the first day with query rows for the chosen site (null: none yet).
 */
export type SearchQueriesDto = {
  queries: SearchQueryRow[];
  nextCursor: string | null;
  coverage: { clicks: number | null; impressions: number | null };
  since: string | null;
};

/** Google Search results outside the ordinary web results, by Google's own names; webMultimodal: Lens, Circle to Search and searches with a picture. */
export const SEARCH_SOURCE_TYPES = ["image", "webMultimodal", "video", "news", "googleNews", "discover"] as const;
export type SearchSourceType = (typeof SEARCH_SOURCE_TYPES)[number];
/** Google splits branded searches from this day on. */
export const SEARCH_BRANDED_SINCE = "2026-02-21";
/**
 * GET search/sources?from&to (Google's days): clicks read live from Search Console, kept an hour on the server.
 * `hasSite` false: no site chosen yet. `branded`: web search clicks split by Google itself, from `from` (later than
 * asked when the range starts before SEARCH_BRANDED_SINCE); null when Google doesn't split this site's searches.
 * `sources`: those with clicks, most first. `from`: the first day they are counted on, only when the range starts before
 * what Google keeps. `to`: the last day counted, only when Google is still counting later ones of the range; before the
 * range when it has finished none of it.
 */
export type SearchSourcesDto = {
  hasSite: boolean;
  branded: { branded: number; nonBranded: number; from: string } | null;
  sources: { type: SearchSourceType; clicks: number }[];
  from?: string;
  to?: string;
};

/** A page counts as branded (or not) when at least this share of its Google clicks is, out of at least BRANDED_MIN_CLICKS. */
export const BRANDED_SHARE = 0.8;
export const BRANDED_MIN_CLICKS = 10;
export type BrandedRevenuePart = { revenue: number; purchases: number; pages: number };
/**
 * GET search/branded-revenue?from&to (analytics.read and crm.read): what visits from Google's unpaid results earned in
 * Google Analytics, by who finds the page they landed on (Search Console's branded split of its clicks). Only whole
 * pages' real revenue, never a page's split by a percentage: the three parts add up to `total`, and what can't be told
 * is in `unknown` (a mixed page, too few clicks, no page known). Google links no sale to a search.
 * `why` instead of `report`: no website or site chosen ("not-set-up"), Google doesn't split this site's searches
 * ("no-split"), or the two don't look like the same website ("different-sites").
 */
export type BrandedRevenueDto =
  | { why: "not-set-up" | "no-split" | "different-sites"; report: null }
  | { why: null; report: { from: string; to: string; currency: string; total: { revenue: number; purchases: number }; branded: BrandedRevenuePart; nonBranded: BrandedRevenuePart; unknown: BrandedRevenuePart } };

/** Google counts its generative AI results (AI Overviews, AI Mode) from this day on. */
export const SEARCH_AI_SINCE = "2026-05-18";
/** Google gives no position for AI results. */
export type SearchAiFigures = { clicks: number; impressions: number; ctr: number | null };
export type SearchAiRow = SearchAiFigures & { name: string };
/**
 * GET search/ai?from&to&saved (Google's days): how the chosen site does in Google's generative AI results, read live from Search
 * Console and kept an hour. `hasSite` false: no site chosen. `report` null: the range ends before SEARCH_AI_SINCE.
 * Everything but `places` is AI Overviews and AI Mode in web search. Google reports no search terms for them.
 * `stored` (only when asked with saved=1): Google couldn't be read, so `report` is of the days we saved, from its own
 * `from` to its `to`, without a comparison. `why`: "no-answer" Google is down or busy, "login" disconnected or refused,
 * "permission" the login can't read the site, "other" (ours, or a refused request); `cause` when known.
 */
export type SearchAiDto = {
  hasSite: boolean;
  stored?: { why: "no-answer" | "login" | "permission" | "other"; cause?: AccountProblemId };
  report: {
    /** The first day counted: later than asked when the range starts before SEARCH_AI_SINCE. */
    from: string;
    /** The last one: earlier than asked when Google hasn't finished counting the last days yet. */
    to: string;
    totals: SearchAiFigures;
    /** The equal-length range just before; null when Google has no AI data for all of it. */
    previous: SearchAiFigures | null;
    previousRange: DateRange;
    /** All web search clicks of the same days, AI results included. */
    allClicks: number;
    /** Every day from `from` to `to`, 0 where Google has no row. Empty: Google has finished none of them yet. */
    days: (SearchAiFigures & { day: string })[];
    /** Most shown first. Pages are URLs; countries ISO alpha-2 (or Google's own code when unknown); devices "MOBILE" etc. */
    pages: SearchAiRow[];
    countries: SearchAiRow[];
    devices: SearchAiRow[];
    /** AI results by where they were shown, those with any: "web", "webMultimodal" (Lens, Circle to Search) and "discover". */
    places: SearchAiRow[];
  } | null;
};

/** GET data-sources. `timeZone`: the brand's zone (dates we bucket ourselves); a provider's own is `reportsInZone`. */
export type DataSourcesDto = { sources: DataSourceDto[] } & BrandZoneDto;

/** Inclusive days, "YYYY-MM-DD". */
export type DateRange = { from: string; to: string };

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (s: string) => ISO_DAY.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

/** `?from&to` as real YYYY-MM-DD days, from ≤ to, at most `maxDays` long (both ends counted); else null. */
export function parseRange(from: string | null | undefined, to: string | null | undefined, maxDays: number): DateRange | null {
  if (!from || !to || !isDay(from) || !isDay(to) || from > to) return null;
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
  return days <= maxDays ? { from, to } : null;
}

/** GET meta-ads/accounts?connectionId (integrations.manage): the login's live ad accounts. */
/** `note`: what to know about a readable account ("Payment due in Meta"). */
export type MetaAdAccountDto = { id: string; name: string; currency: string; timeZone: string; note?: string };
/** `connectionAccountId`: the connection's own account ("act_…"), the one PUT data-sources/meta-ads chooses. */
export type MetaAdAccountsDto = { accounts: MetaAdAccountDto[]; connectionAccountId: string };
/** PUT data-sources/meta-ads */
export type ChooseMetaAdAccountBody = { connectionId: string };

/**
 * GET google-ads/accounts?connectionId[&refresh=1] (integrations.manage): the enabled ad accounts the Google login can
 * read (cached 10 minutes). `viaManager`: the manager account it is reached through (null: the login is a user of it).
 * `testAccount`: a Google Ads test account (only choosable outside production).
 */
export type GoogleAdAccountDto = { id: string; name: string; currency: string; timeZone: string; viaManager: string | null; testAccount: boolean };
export type GoogleAdAccountsDto = { accounts: GoogleAdAccountDto[] };
/** PUT data-sources/google-ads: `customerId` the account's 10 digits, from the list. */
export type ChooseGoogleAdAccountBody = { connectionId: string; customerId: string };

/**
 * The currency /ads reports in (owner Q11): every stored amount on the Ads tabs is converted to it, each campaign day at
 * the admin-set rate in effect that day (CurrencyRate; server/data/ads-read.ts eurList). The chat, the weekly digest and the alerts stay in the ad
 * account's currency.
 */
export const REPORT_CURRENCY = "EUR";

/**
 * The ad figures' names on /ads and in its exports (owner Q2): Cost, Orders, Order value, not Looker's "Net sales".
 * One place, so the tiles, the Days table, the charts' readouts, the campaign table, its panel and the export headers
 * say the same. addsToCart and paymentInfo arrive with the Meta funnel (plan R3/R4).
 */
export const AD_WORDS = {
  spend: "Cost",
  purchases: "Orders",
  purchaseValue: "Order value",
  roas: "ROAS",
  costPerPurchase: "Cost per order",
  clicks: "Clicks",
  impressions: "Impressions",
  ctr: "CTR",
  cpc: "Average CPC",
  cpm: "CPM",
  addsToCart: "Add to carts",
  paymentInfo: "Payment info",
} as const;
export type AdWord = keyof typeof AD_WORDS;

/** Ads totals in one currency (never summed across currencies). Money as decimal strings, 2 places. */
export type AdsTotals = {
  currency: string;
  spend: string;
  /** Whole for Meta; Google's conversions are fractional (2 places here). Show it with purchasesShown. */
  purchases: number;
  purchaseValue: string;
  /** purchase value ÷ spend, 2 places; null when nothing was spent */
  roas: number | null;
  /** spend ÷ purchases, 2 places; null with no purchases */
  costPerPurchase: string | null;
};

/** A purchases figure as people see it: whole when whole, else 1 decimal (2.5, not 2.47). Format the result as usual. */
export const purchasesShown = (n: number) => Math.round(n * 10) / 10;

/**
 * Shop revenue (net, without VAT) ÷ ad spend over the same days, the spend converted to the shop's currency through
 * the ECB rates. `ratio` null when nothing was spent, the shop has orders in several currencies, the ex-VAT revenue
 * doesn't cover the range, a rate is missing or the ad accounts hold none of the days (`why` says which). `staleRateFrom`: the oldest rate used when it is
 * more than a week older than its day. Shopify days and ad account days may differ by a few hours.
 */
export type ShopRevenueOverSpend = {
  ratio: number | null;
  currency: string | null;
  /** vat_missing: some orders' VAT couldn't be read, so the revenue would read low. */
  why: "no_spend" | "currencies" | "no_revenue" | "no_rate" | "vat_missing" | "not_synced" | null;
  staleRateFrom: string | null;
  /** The days both sides count: the range's that every connected ad account holds; null when there are none. */
  days: DateRange | null;
};

/**
 * GET ads/summary. `shopRevenueOverSpend` only for people who may see sales too (crm.read and ads.read); budgets and
 * pacing come from GET ads/budgets only.
 */
export type AdsSummaryDto = {
  /** Every platform's spend added, still one entry per currency (never summed across currencies). */
  totals: AdsTotals[];
  previous: AdsTotals[];
  previousRange: DateRange;
  /** The same totals split per platform (Meta first), for each platform with rows in either period. */
  byPlatform: AdsPlatformTotals[];
  shopRevenueOverSpend?: ShopRevenueOverSpend;
  /** Only with `report: true` (the /ads summary): both periods in REPORT_CURRENCY with every figure, and the counts. */
  report?: AdsReport;
  /**
   * False when the previous period starts before a synced platform's history (or none is synced): "Before" and its
   * "was" figures are hidden (owner). A platform in its first sync doesn't count.
   */
  previousCovered: boolean;
};
/**
 * Campaign counts for the /ads tiles: `campaigns` spent in the period (any status, REMOVED included); `active` spent on
 * each live platform's last day held in the period. `active` null: every platform's last day held is before the period.
 */
export type AdsCounts = { campaigns: number; active: number | null };
/**
 * The /ads summary's figures in REPORT_CURRENCY (GET ads/summary, `report`). Each campaign day is converted at the
 * admin-set rate in effect that day (CurrencyRate: the latest effectiveFrom on or before it; owner 2026-12-14). Rows
 * of a currency with no rate for their day stay in their own currency, in an entry after the EUR one (never folded
 * into it), and their days are listed in `noRate`.
 */
export type AdsReport = {
  /** EUR first; then one entry per currency with rows that had no rate (never folded into EUR). */
  now: AdsFigures[];
  previous: AdsFigures[];
  counts: { now: AdsCounts; previous: AdsCounts };
  /** Days with rows left in their own currency for want of a rate, in each period, oldest first. */
  noRate: { now: string[]; previous: string[] };
};

/** Admin → Rates (GET /api/v1/admin/rates): one currency's admin-set euro rates, newest first. `setBy`: the admin's email; null for the seed. */
export type CurrencyRateEntry = { perEur: string; effectiveFrom: string; setBy: string | null; createdAt: string };
/** `inUse`: some ad account reports in it, so /ads needs its rate. */
export type CurrencyRateDto = { currency: string; inUse: boolean; history: CurrencyRateEntry[] };
export type AdminCurrencyRates = { currencies: CurrencyRateDto[] };
/** POST /api/v1/admin/rates: 1 EUR = `perEur` (a decimal string) `currency` from `effectiveFrom` ("YYYY-MM-DD") on. */
export type SetCurrencyRateBody = { currency: string; perEur: string; effectiveFrom: string };
/** `previousCovered`: as AdsSummaryDto's, for this platform's own history. */
export type AdsPlatformTotals = { platform: AdBudgetPlatform; totals: AdsTotals[]; previous: AdsTotals[]; previousCovered: boolean };

/**
 * Meta Ads problems found after an account's daily sync (prisma AdAlertKind): a spend jump, a ROAS drop, a campaign
 * spending without purchases, a budget running over pace.
 */
export const AD_ALERT_KINDS = ["SPEND_UP", "ROAS_DOWN", "NO_PURCHASES", "OVER_PACE"] as const;
export type AdAlertKind = (typeof AD_ALERT_KINDS)[number];

/**
 * Pages losing Google search traffic (prisma SeoAlertKind, server/seo/declines.ts): a page's clicks down, its average
 * position down, or the whole site's clicks down (then no page alerts: a tracking break, a Google change or a season).
 */
export const SEO_ALERT_KINDS = ["CLICKS_DOWN", "POSITION_DOWN", "SITE_DOWN"] as const;
export type SeoAlertKind = (typeof SEO_ALERT_KINDS)[number];
/**
 * One decline episode. `url`: rebuilt by the server (https, host, path), safe as a link and for the URL history page;
 * null for SITE_DOWN. `path`: the page's path, cleaned. `text`: one line, cleaned. `values`: the figures as strings
 * (`now`, `before`, `from`, `to`, `previousFrom`, `previousTo`; `nowAtMost` "true" when hidden days were counted at
 * the day's 500th row).
 */
export type SeoAlertView = {
  id: string;
  kind: SeoAlertKind;
  url: string | null;
  path: string | null;
  firstDay: string;
  lastDay: string;
  open: boolean;
  text: string;
  values: Record<string, string>;
};
/** GET search/declines: the open decline alerts, newest first, at most 50. analytics.read. */
export type SeoDeclinesDto = { alerts: SeoAlertView[] };

/** An ad account id as its platform shows it: Google's customer id hyphenated (123-456-7890), Meta's as it is. */
export const adAccountShown = (platform: AdBudgetPlatform, id: string) =>
  platform === "GOOGLE" && /^\d{10}$/.test(id) ? `${id.slice(0, 3)}-${id.slice(3, 6)}-${id.slice(6)}` : id;

/** The ad platforms (prisma AdPlatform): what AdDay rows, budgets and alerts are kept per. */
export const AD_BUDGET_PLATFORMS = ["META", "GOOGLE"] as const;
export type AdBudgetPlatform = (typeof AD_BUDGET_PLATFORMS)[number];
/** Each ad platform's facts in one place: its source kind, the name people read, and its URL slug. */
export const AD_PLATFORMS = {
  META: { kind: "META_ADS", label: "Meta Ads", slug: DATA_SOURCE_SLUGS.META_ADS },
  GOOGLE: { kind: "GOOGLE_ADS", label: "Google Ads", slug: DATA_SOURCE_SLUGS.GOOGLE_ADS },
} as const satisfies Record<AdBudgetPlatform, { kind: AdSourceKind; label: string; slug: string }>;
/** One platform's budget for a month ("YYYY-MM"), in the currency it was entered in. */
export type AdBudgetDto = { platform: AdBudgetPlatform; month: string; amount: string; currency: string; updatedAt: string };
/**
 * Pacing of a month's budget so far. ok: spend from the 1st to `through` (the least advanced ad account's last full
 * day), converted to the budget's currency, against budget × days elapsed ÷ days in the month: under < 90 %,
 * on 90–110 %, over > 110 %, each platform against its own accounts' days. no_data: none of the platform's ad
 * accounts synced into the month yet; no_rate: an exchange rate is missing.
 */
export type PacingDto =
  | { platform: AdBudgetPlatform; state: "ok"; through: string; spent: string; expected: string; ratio: number; status: "under" | "on" | "over"; currency: string; staleRateFrom: string | null }
  | { platform: AdBudgetPlatform; state: "no_data" | "no_rate" };
/**
 * GET ads/budgets?month=YYYY-MM. `defaultCurrency`: the ad account's, else the shop's, else EUR. `platforms`: the ones
 * people are shown (Google only while GOOGLE_ADS_ENABLED is on); the web offers a budget box only for those.
 */
export type AdBudgetsDto = { month: string; budgets: AdBudgetDto[]; pacing: PacingDto[]; defaultCurrency: string; platforms: AdBudgetPlatform[] };
/** PUT ads/budgets. `amount` a decimal string; "0" removes the month's budget. */
export type SetAdBudgetBody = { platform: AdBudgetPlatform; month: string; amount: string; currency: string };

/**
 * A campaign's state from its last campaign read: "ENDED" is switched on but past its end date; "REMOVED" is gone
 * from the platform (or archived). null: not read yet (only its days are known).
 */
export type AdCampaignState = "ACTIVE" | "PAUSED" | "ENDED" | "REMOVED";
/** `?status=` on GET ads/campaigns: "active" (switched on and not ended, spend or not), "all" (every campaign read, plus any that spent). */
export const AD_CAMPAIGN_FILTERS = ["active", "all"] as const;
export type AdCampaignFilter = (typeof AD_CAMPAIGN_FILTERS)[number];

/**
 * Google's own word for whether a campaign can serve (its primary status), from the last campaign read. "UNKNOWN": a
 * value this list doesn't hold. Google only: Meta has no such word for a campaign.
 */
export const GOOGLE_DELIVERY_STATUSES = ["ELIGIBLE", "LIMITED", "LEARNING", "PENDING", "NOT_ELIGIBLE", "MISCONFIGURED", "PAUSED", "ENDED", "REMOVED", "UNKNOWN"] as const;
export type GoogleDeliveryStatus = (typeof GOOGLE_DELIVERY_STATUSES)[number];

/**
 * One campaign over the range in one currency. `campaignName` is cleaned on the server (one line, no control or bidi
 * characters). `ctr` clicks ÷ impressions as a ratio (4 places), `cpc` spend ÷ clicks (2 places); null on a zero divisor.
 * `status` and `budget` come from the last campaign read (null before one). `budget` is in the account currency
 * (`currency`), daily or lifetime; null when the campaign has none of its own (Meta: set per ad set). `shared`: a
 * Google shared budget, shown on every campaign using it; never add budgets up. `deliveryStatus`: set on every Google
 * campaign that was read (a removed one says REMOVED, one past its end ENDED), null for Meta and before a read.
 */
export type AdsCampaignDto = AdsTotals & {
  platform: AdBudgetPlatform; accountId: string; campaignId: string; campaignName: string; impressions: number; clicks: number;
  ctr: number | null; cpc: string | null;
  status: AdCampaignState | null;
  deliveryStatus: GoogleDeliveryStatus | null;
  /**
   * `currency`: the budget's own (the ad account's). On the /ads report (owner 2026-12-14) a budget is in
   * REPORT_CURRENCY at the rate in effect today, with the account's amount in `original`; a currency with no rate
   * keeps its own amount and no `original`.
   */
  budget: { amount: string; period: "DAILY" | "LIFETIME"; shared: boolean; currency: string; original?: { amount: string; currency: string } } | null;
  /** Meta, with `?adsets=1` on GET ads/campaigns: the campaign's ad sets over the range, highest spend first. */
  adSets?: AdsAdSetDto[];
};
/**
 * One Meta ad set over the range, in the same currency as its campaign row (AdSetDay sums; the name is the latest
 * day's, cleaned). No status, budget or targeting: those stay on the campaign.
 */
export type AdsAdSetDto = Omit<AdsCampaignDto, "status" | "deliveryStatus" | "budget" | "campaignName" | "adSets"> & { adSetId: string; adSetName: string };

/**
 * Ads figures in one currency with the efficiency ratios: `ctr` clicks ÷ impressions as a ratio (4 places; show it as a
 * percent), `cpc` spend ÷ clicks and `cpm` spend ÷ impressions × 1000 (money strings, 2 places); each null on a zero divisor.
 */
export type AdsFigures = AdsTotals & {
  impressions: number; clicks: number; ctr: number | null; cpc: string | null; cpm: string | null;
  /**
   * The Meta funnel (adds to cart, payment info): only on reads that ask for it (the /ads Days grid and its export).
   * Summed over Meta campaign days only (Google has none, owner Q9). null when some Meta campaign day in the sum has
   * not been read yet (its AdDay column is null); `funnelMissing` counts those campaign days.
   */
  addsToCart?: number | null; paymentInfo?: number | null; funnelMissing?: number;
};

/**
 * One day (or week) of the ads day grid, in one currency, Meta and Google added (owner N1). `state`:
 * - "full": every connected platform has synced this day; a day without rows reads 0;
 * - "partial": only some have; `missing` names the others (owner N3); the figures are the synced platforms' only;
 * - "unsynced": none has; `figures` null (never drawn as 0).
 */
export type AdsDayState = "full" | "partial" | "unsynced";
/**
 * `reason` "no_rate" (report reads only): some of the day's rows had no euro rate, so they are in their own currency's
 * entry instead (state "partial"; `missing` may be empty).
 */
export type AdsGridDay = { day: string; state: AdsDayState; missing: AdBudgetPlatform[]; figures: AdsFigures | null; reason?: "no_rate" };
/** A Monday week (`day` is the Monday): `days` of it inside the range (under 7 for a cut first or last week). */
export type AdsGridWeek = AdsGridDay & { days: number };

/** The days each connected platform has read in full: from its history's first day through its syncedThrough. `historyRead`: the platform gives nothing older. `skipped`: weeks in between that it never gave, so not read. */
export type AdsSyncedWindow = { from: string; through: string; historyRead?: true; skipped?: { from: string; to: string }[] };

/**
 * GET ads/days. `currencies`: one entry per currency with rows, most spend first (the chart's default). `totals` the
 * range's sums; `days` every day of the range; `weeks` only for ranges over ADS_WEEKS_AFTER days (B2).
 * `synced`: one entry per connected platform (only the campaign's with a campaign filter), null until its first sync
 * has finished.
 */
export type AdsDaysCurrency = { currency: string; totals: AdsFigures; days: AdsGridDay[]; weeks?: AdsGridWeek[] };
export type AdsDaysDto = { currencies: AdsDaysCurrency[]; synced: Partial<Record<AdBudgetPlatform, AdsSyncedWindow | null>> };
/** Ranges longer than this many days are drawn as Monday weeks (owner B2), in the chart and the Days table; the export stays daily. */
export const ADS_WEEKS_AFTER = 92;
/** `?campaign=` on the Performance page and the ads/days filter: the three ids each in this shape. */
export const AD_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** GET ads/campaigns, highest spend first. */
export type AdsCampaignsDto = { campaigns: AdsCampaignDto[] };

/** GET insights/channel?channel&days: which account's numbers (Meta here is the Facebook Page). */
export type AnalyticsChannel = "instagram" | "facebook" | "pinterest" | "threads";
export type ChannelDayDto = { day: string; value: number | null };
/**
 * One of the Instagram account's own recent posts (published through the app or not), lifetime numbers. Pinterest:
 * one of the period's top pins by impressions, numbers over the period: only `id`, `permalink` and metrics views
 * (impressions), saves and interactions (engagements) are filled, the rest null.
 */
export type ChannelPostDto = {
  id: string;
  /** IMAGE, VIDEO, CAROUSEL_ALBUM */
  mediaType: string | null;
  /** FEED, REELS, STORY */
  productType: string | null;
  /** ISO instant */
  postedAt: string | null;
  caption: string | null;
  permalink: string | null;
  /**
   * Instagram: a picture of the post (a video's cover, else the image; a carousel's first item), an https link from
   * Instagram's CDN that expires after a while. Null when there is none (Pinterest, Threads); older servers omit it.
   */
  thumbnailUrl: string | null;
  metrics: PostMetricsDto | null;
};
/**
 * GET insights/channel?channel=instagram|facebook|pinterest|threads&days (1–30, default 28; analytics.read): the account's own numbers,
 * read live from the platform (cached up to 15 minutes). Never a token, never the platform's own metric titles.
 * `state`: "not_connected" (no account) or "reconnect" (its access is gone) come with nothing else filled in.
 * Any number is null when the platform refused it or the audience is too small for it. `partial`: some reads timed
 * out or were rate limited, so some numbers are missing this time.
 */
export type ChannelAnalyticsDto = {
  channel: AnalyticsChannel;
  state: "ok" | "not_connected" | "reconnect";
  /** The account's name ("@handle", the Page's name); null when not connected. Pinterest `posts`: pin count; Threads: null. */
  account: { name: string; followers: number | null; posts: number | null } | null;
  days: number;
  /** "YYYY-MM-DD" (UTC), inclusive */
  from: string;
  to: string;
  /**
   * Totals over the days. Instagram: reach (unique accounts), views, accountsEngaged, interactions, likes, comments,
   * shares, saves, linkTaps, newFollowers (new follows per day added up). Facebook: views (media views), engagements
   * (post engagements), pageViews, newFollowers; reach is null (daily unique counts can't be added up).
   * Pinterest: impressions, saves, pinClicks, outboundClicks, engagements, and monthlyViews (the account's own rolling
   * monthly figure, not over the days; the key is absent when Pinterest doesn't give it).
   * Threads: views, likes, comments (replies), shares (reposts), quotes.
   */
  totals: Record<string, number | null>;
  /**
   * Instagram: reach per day. Facebook: media views per day. Pinterest: impressions per day (null for days Pinterest
   * hasn't finished counting). Threads: views per day.
   */
  daily: ChannelDayDto[];
  /** Facebook: post engagements per day; Pinterest: engagements per day (null for unfinished days); Instagram, Threads: null. */
  dailyEngagements: ChannelDayDto[] | null;
  /** New followers per day (Instagram: the last 30 days at most); Pinterest, Threads: always empty. */
  followersDaily: ChannelDayDto[];
  /** Instagram: followers by country (ISO 3166 code), top 5; null for the others or when too few followers. */
  countries: { country: string; followers: number }[] | null;
  /**
   * Instagram: the account's latest posts with lifetime numbers. Pinterest: the period's top 5 pins by impressions.
   * Null for Facebook (needs a permission not granted) and Threads.
   */
  posts: ChannelPostDto[] | null;
  partial: boolean;
  /** ISO instant the numbers were read */
  readAt: string;
};

/**
 * GET google/analytics?from&to (analytics.read): the website's numbers from the brand's chosen Google Analytics
 * property, read live. Days are the property's (`timeZone`). `property` null: none chosen yet. Purchases and revenue
 * are null for people without crm.read; revenue is a decimal number in `currency`.
 */
export type SiteFigures = { users: number; newUsers: number; sessions: number; engagementRate: number | null; purchases: number | null; revenue: number | null };
export type SiteRow = { name: string; sessions: number; purchases: number | null; revenue: number | null };
/** `engaged`: the visits that did something (Google's engaged sessions); absent on an answer from before it was read. */
export type SiteDay = { day: string; sessions: number; engaged?: number; purchases: number | null; revenue: number | null };
export type SiteStep = "view_item" | "add_to_cart" | "begin_checkout" | "purchase";
export type SiteAnalytics = {
  currency: string;
  timeZone: string;
  /** The one asked for, ending yesterday in the property's zone when it asked for later days: today isn't over there. */
  range: DateRange;
  previousRange: DateRange;
  /** The first day the property has any visit; null or absent: not known (that read failed, or no visit yet). */
  firstDay?: string | null;
  totals: SiteFigures;
  previous: SiteFigures;
  days: SiteDay[];
  /** Most sessions first: Google's channel groups ("Organic Search", "Unassigned") and our own "Meta ads", landing pages (paths), countries, devices. */
  channels: SiteRow[];
  pages: SiteRow[];
  countries: SiteRow[];
  devices: SiteRow[];
  /** People (not events) who did each shop step; a step can be skipped (buy now goes past the cart), so one may exceed the one before. */
  steps: { step: SiteStep; users: number }[] | null;
  /** Visits left out of every figure here because they look automated; null or absent: not known. */
  leftOut?: number | null;
  /** The shop's own online-store orders on the same days, beside Google's purchases; null: not all read, or no crm.read. */
  webOrders?: number | null;
  readAt: string;
};
export type SiteAnalyticsDto = { property: { /** null without integrations.manage */ name: string | null } | null; report: SiteAnalytics | null };
/** GET google/analytics/properties?connectionId (integrations.manage): the Google login's properties; `chosen` the brand's, with its name, while a working login reads it (this or another). */
export type SitePropertyDto = { id: string; name: string; account: string };
export type SitePropertiesDto = { properties: SitePropertyDto[]; chosen: string | null; chosenName: string | null };
/** PUT google/analytics */
export type ChooseSitePropertyBody = { connectionId: string; propertyId: string };

/**
 * GET ads/breakdown?from&to (ads.read): where the Meta ad account's results came from, read live from Meta and kept 15
 * minutes, up to the daily figures' last synced day. Money is a decimal string in `currency`, days are the ad account's.
 * `breakdown` null: no account chosen, or nothing synced in the range. Its `range` is the one asked for.
 */
export type AdsSlice = { spend: string; impressions: number; linkClicks: number; purchases: number; purchaseValue: string };
export type AdsStep = "link_click" | "landing_page_view" | "add_to_cart" | "initiate_checkout" | "purchase";
export type AdsBreakdown = {
  currency: string | null;
  range: DateRange;
  /** Unique people, not a sum of days; null when Meta gave none (no ads shown). */
  reach: number | null;
  frequency: number | null;
  /** Actions, not people: one person may add to cart twice. */
  steps: { step: AdsStep; count: number }[];
  /** Highest spend first. platform/position, age and gender are Meta's own words ("instagram", "instagram_reels", "25-34", "female"). */
  placements: (AdsSlice & { platform: string; position: string })[];
  people: (AdsSlice & { age: string; gender: string })[];
  /** ISO country codes. */
  countries: (AdsSlice & { country: string })[];
  readAt: string;
  /** The days the figures cover (the range, up to the last synced day). */
  held?: DateRange;
  /**
   * "range_average": the slices' spend and value are in REPORT_CURRENCY at the period's spend-weighted rate (Σ spend in
   * euros ÷ Σ spend over the stored days of `held`, each at its day's admin-set rate: simply that rate when one covers
   * every day), and `currency` says EUR. null: no rate for those days, so the amounts stay in `currency`.
   */
  converted?: "range_average" | null;
};
export type AdsBreakdownDto = { breakdown: AdsBreakdown | null };

/**
 * GET ads/reach?from&to (ads.read): unique people reached and how often, for the Meta ad account and each campaign and
 * ad set, read live from Meta and kept 15 minutes, up to the daily figures' last synced day. Never stored and never
 * added up (unique people can't be). A number Meta left out is null, never 0. `reach` null: no account chosen, or
 * nothing synced in the range. `range`: the days the numbers cover, the held days (the range asked, stopped at the
 * last synced day), not necessarily the days asked. Keys of `campaigns` and `adSets` are Meta's ids.
 */
export type AdsReach = { reach: number | null; frequency: number | null };
export type AdsReachDto = {
  reach: { range: DateRange; readAt: string; account: AdsReach | null; campaigns: Record<string, AdsReach>; adSets: Record<string, AdsReach> } | null;
};

/**
 * GET ads/creatives?platform=META&accountId&campaignId&from&to (ads.read): a Meta campaign's ads with what people see
 * and what each one did, highest spend first, read live and kept 15 minutes. `picture` is Meta's own link and stops
 * working after a while. `format` "catalogue": Meta picks the products per person, so the picture is one example.
 * `format`, `on`, `picture`, `title`, `text` and `link` are null where Meta didn't say. `more`: ads that ran past the
 * ones listed. `creatives` null: the account isn't connected, or nothing is synced in the range.
 */
export const AD_CREATIVES_SHOWN = 24;
export type AdCreative = {
  adId: string; name: string; adSet: string; on: boolean | null;
  format: "image" | "video" | "carousel" | "catalogue" | "flexible" | null;
  picture: string | null; title: string | null; text: string | null; link: string | null;
  spend: string; impressions: number; clicks: number; purchases: number; purchaseValue: string;
};
export type AdsCreativesDto = { creatives: { range: DateRange; readAt: string; currency: string | null; ads: AdCreative[]; more: number; /** False: Meta gave the figures but not what the ads look like. */ looks: boolean; /** The ads Meta lists cost what the campaign did: none is missing. */ whole: boolean } | null };

/**
 * GET ads/targeting?platform&accountId&campaignId (ads.read): who one campaign is shown to, read live from Meta or
 * Google and kept 15 minutes per ad account. Never stored in a table; the app never changes targeting.
 */
/** [18, 24]; [65, null] = 65 and over. */
export type AgeSpan = [number, number | null];
export type AdsPlace =
  /** The name is made on the web (countryName). */
  | { kind: "country"; code: string }
  /** `radius`: Meta's reach around a city or place ("Paris +40 km"). */
  | { kind: "named"; name: string; country: string | null; radius?: { value: number; unit: "km" | "mi" } }
  | { kind: "radius"; name: string | null; radius: number; unit: "km" | "mi" }
  | { kind: "worldwide" };
/**
 * list: at most 10; more: the rest of the known places; other: kinds we don't name ("near your business locations",
 * unknown Meta keys). "Everywhere" only when list, more and other are all empty AND the platform sent no location data.
 */
export type AdsPlaces = { list: AdsPlace[]; more: number; other: number };
export type AdsSignals = {
  ages: AgeSpan[] | null;
  genders: ("women" | "men")[] | null;
  /** Customer-scoped audiences only, at most 5. */
  audienceNames: string[];
  /** audienceSegments.segments[] entries, counted, never named. */
  segments: number;
  /** At most 10. */
  searchThemes: string[];
  moreThemes: number;
  /** Audience signals were found but their details couldn't be read (the second Google round was refused). */
  audiencesUnread?: boolean;
};
export type AdsTargetingGroup = {
  /** Ad set / ad group / asset group names, after merge (at most 3, sorted); [] = campaign level. */
  names: string[];
  /** How many more merged members there are beyond `names` ("A, B, C +2"). */
  moreNames: number;
  /** true only if every merged member is paused. */
  paused: boolean;
  places: AdsPlaces;
  excluded: AdsPlaces;
  /** Google only; null = no line. */
  locationMeaning: "in" | "in_or_interested" | "searching" | null;
  /** null = all ages; Google: what is left after negatives. */
  ages: AgeSpan[] | null;
  /** Google wording "All ages except 18–24". */
  agesExcluded: AgeSpan[];
  /** null = all. */
  genders: ("women" | "men")[] | null;
  /** Advantage+ / individual_setting: which of age and gender are suggestions, not limits. */
  suggested: { ages: boolean; genders: boolean } | null;
  /** Meta age_range when suggested. */
  suggestedAges: AgeSpan[] | null;
  /** Performance Max asset groups only: hints, never limits. */
  signals: AdsSignals | null;
  /** Google campaign group shown beside named ones: labelled "Other ad groups". */
  otherAdGroups: boolean;
};
export type AdsTargetingDto = {
  /** `more`: ad sets / ad groups in the groups past the first 10 (members, not merged groups). */
  targeting: { readAt: string; groups: AdsTargetingGroup[]; more: number; setByGoogle: boolean } | null;
  reason?: "removed" | "not_connected" | "no_ad_sets" | "too_large";
};

/** One window's figures for a product, as Google counts them (conversions: every action Google counts, not Purchase only). */
export type AdsProductTotals = { cost: string; clicks: number; conversions: string };
export type AdsCampaignProduct = {
  /** The variant group's representative id; null = not in the catalogue, or removed (see `removed`). */
  productId: string | null;
  /** Already cleaned. */
  name: string;
  imageUrl: string | null;
  /** Rows rolled into this entry (1 when unmatched). */
  variants: number;
  /** N11: "out" only when the shop reports it and the report is fresh; per product (the whole variant group). */
  stock: "out" | null;
  /** Matched once, deleted from the catalogue since. */
  removed: boolean;
  last7: AdsProductTotals;
  last30: AdsProductTotals;
};
/**
 * GET ads/products: the products one Google campaign advertised (stored once a day by the Google Ads sync). Money in
 * `currency`, the ad account's. `timeZone`: the account's (reportsIn), for the footer. Web only: "not_read" (a 404).
 */
export type AdsCampaignProductsDto = {
  products: {
    readAt: string;
    currency: string;
    timeZone: string | null;
    source: "SHOPPING" | "URL";
    /** At most 200, by 30-day cost. */
    list: AdsCampaignProduct[];
    /** Entries not in the catalogue (removed ones not counted). */
    unmatched: number;
  } | null;
  reason?: "removed" | "not_connected" | "not_read_yet" | "no_products";
};

/** A Business Profile location's 5 numbers (Views add Google's desktop and mobile series). */
export type BusinessMetrics = { calls: number; directions: number; websiteClicks: number; searchViews: number; mapsViews: number };
/**
 * GET google/business/summary?from&to (analytics.read; 404 while the sync switch is off). The last 28 days come from
 * the stored days, older ones live from Google (10-minute cache). The range is clamped to `earliest`..yesterday in the
 * brand's zone; a day Google didn't return is a gap. Review counts only: no names or texts.
 */
export type BusinessSummaryDto =
  | { hasLocation: false }
  | {
      hasLocation: true;
      /** The connection's location name: integrations.manage only. */
      locationName?: string | null;
      range: DateRange;
      previousRange: DateRange;
      totals: BusinessMetrics;
      previous: BusinessMetrics;
      days: (BusinessMetrics & { day: string })[];
      /** The first day Google returned in `range`. */
      dataFrom: string | null;
      /** The previous period is fully inside what Google keeps, and Google returned its first day. */
      previousCovered: boolean;
      /** The oldest day Google is asked for. */
      earliest: string;
      /** New reviews per brand-local day, last 28 days. copySyncedAt null: "Counting reviews…". */
      newReviews: { days: { day: string; count: number }[]; total: number; zone: string; copySyncedAt: string | null };
    };
