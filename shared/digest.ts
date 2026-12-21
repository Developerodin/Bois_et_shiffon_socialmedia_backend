import type { AdAlertKind, AdBudgetPlatform, DateRange, SearchMetrics } from "./data-sources";
import type { PermissionKey } from "./permissions";

/**
 * The weekly digest (server/digest/build.ts): per brand, the sections the reader's permissions showed when it was
 * built. Each section names the key that allowed it, so a read drops it once that key is gone. Numbers, titles of the
 * reader's own visible tasks and posts, and brand names only: never customer names or message text.
 * A section whose source never synced has `data: null` ("No data yet", never 0).
 */
export type DigestSection =
  | { kind: "content"; key: "brand.read"; published: number; scheduled: number; awaitingApproval: number }
  /**
   * `crm`: CRM-area tasks were counted (the reader held inbox.read or crm.manage), so it needs one of them still.
   * Counts are as built; `overdueTasks` (first 5) are re-checked against task visibility on every read and send.
   */
  | { kind: "tasks"; key: "tasks.read"; crm: boolean; done: number; open: number; overdue: number; overdueTasks: { id: string; title: string }[] }
  /**
   * The latest 7 complete Search Console days (Google lags 2-3 days), in Google's Pacific days. `declines`: the pages
   * found losing search traffic during the digest's week (each in exactly one digest): how many, and up to 3 cleaned
   * page paths (no host, no query text). Absent on digests built before declines existed. `data.previous`: the week
   * before, only when stored Search Console history covers it; `previousCovered` says which, with `dataFrom` (the
   * first stored day) when it doesn't (owner 2026-12-08: "was" figures, hidden with a reason). Digests built before
   * that carry `previous` without `previousCovered`: shown without "was" (their week before may predate the data).
   */
  | {
      kind: "seo";
      key: "analytics.read";
      data: { range: DateRange; totals: SearchMetrics; previous?: SearchMetrics; previousCovered?: boolean; dataFrom?: string | null } | null;
      declines?: { count: number; pages: string[] };
    }
  /** The week's published posts with the most reach (reach null until read). */
  | { kind: "posts"; key: "analytics.read"; published: number; top: { title: string | null; channel: string; reach: number | null }[] }
  /** Per currency, never added across currencies. */
  | { kind: "sales"; key: "crm.read"; data: DigestSales[] | null }
  /**
   * Two separate blocks, never added together: `data` is Meta Ads' week, `google` Google Ads' (absent when the brand
   * has no Google Ads account or Google Ads is switched off; null until it has synced). `alerts`: the ads alerts raised during the digest's week
   * (each in exactly one digest), text cleaned on the server; `moreAlerts` beyond those listed. Both absent on digests
   * built before alerts existed.
   */
  | {
      kind: "ads";
      key: "ads.read";
      data: DigestAds[] | null;
      google?: DigestAds[] | null;
      /** false: the brand has no Meta Ads account, so only the Google block is shown (set only beside `google`). */
      hasMeta?: false;
      /**
       * A platform synced only part of the week: the last day its figures cover ("YYYY-MM-DD"). Absent when all are
       * complete. With a null block the sync stopped before the week: the day it last reached.
       */
      through?: Partial<Record<AdBudgetPlatform, string>>;
      /**
       * The week before, per platform with figures this week (owner 2026-12-08): its rows when the platform's synced
       * history covers that week, null when it doesn't (the digest says why). Absent on older digests and for a
       * platform with no figures this week.
       */
      was?: Partial<Record<AdBudgetPlatform, DigestAds[] | null>>;
      /** Beside `was` for a platform synced only part of the week: how many days `was` covers, as many as this week's figures. */
      previousDays?: Partial<Record<AdBudgetPlatform, number>>;
      alerts?: { kind: AdAlertKind; text: string; firstDay: string; lastDay: string }[];
      moreAlerts?: number;
    };

/** One platform's week of ads in one currency. */
export type DigestAds = { currency: string; spend: string; purchases: number; purchaseValue: string; roas: number | null };

/**
 * One currency's week of sales. `netExVat`: net sales without VAT (from `exVatFrom` when set; null = not known for the
 * week, so no revenue figure); `exVatMissing` orders were left out of it (their VAT couldn't be read). `netSales` (VAT included where prices include it) only on digests built before
 * 2026-11-26; newer ones never carry it.
 */
export type DigestSales = { currency: string; orders: number; netExVat?: string | null; exVatFrom?: string | null; exVatMissing?: number; netSales?: string };

export type DigestSectionKind = DigestSection["kind"];
/** The key each section needs (the `key` it carries). */
export const DIGEST_SECTION_KEY = {
  content: "brand.read",
  tasks: "tasks.read",
  seo: "analytics.read",
  posts: "analytics.read",
  sales: "crm.read",
  ads: "ads.read",
} as const satisfies Record<DigestSectionKind, PermissionKey>;

/** One brand: its own ended Monday–Sunday in its time zone. */
export type DigestBrand = { brandId: string; brandName: string; week: DateRange; sections: DigestSection[] };
export type DigestBody = { brands: DigestBrand[] };

/** GET workspaces/:w/digests: the reader's latest digests (8), re-filtered by their current permissions. */
export type DigestDto = { id: string; weekStart: string; createdAt: string; body: DigestBody };
export type DigestsDto = { digests: DigestDto[]; email: boolean };
/** PUT me/digest-email */
export type DigestEmailBody = { email: boolean };
