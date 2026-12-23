import { ContentChannel, type Prisma } from "@prisma/client";
import { tool } from "ai";
import { z } from "zod";
import { ProductPageQuery, productPageWhere, STOCK_UNKNOWN } from "@/server/catalog/products";
import {
  AD_BUDGET_PLATFORMS, AD_PLATFORMS, isOverdue, OPEN_STATUSES, purchasesShown, OVERDUE_STATUSES, parseRange, SCHEDULED_GRACE_MS, SEARCH_PAGE_SORTS, STATUS_GROUPS, stockLabel, type AdBudgetPlatform, type CatalogSync, type DateRange, type PostInsightDto,
} from "@/shared";
import {
  BREAKDOWNS, hasOrderLines, MAX_ANALYSIS_ROWS, MAX_RISK_ROWS, PRODUCT_GROUPS, productSales, salesBreakdown, stockRisk, TIME_BREAKDOWNS, topProducts, truncatedOrders,
} from "@/server/data/sales-analysis";
import { missedDays, orderStores, salesSummary } from "@/server/data/sales-read";
import { addDays, badRangeDetail, brandTimeZone, endingBy, liveAds, previousRange, rangeDays, utcToday, zoneToday, type LiveAds, type LiveSources } from "@/server/data/sources";
import { adsCampaigns, adsDays, foldAdsDays, previousCoverage, purchaseCount, shopRevenueOverSpend, syncedWindows, totalsOf, type AdsDayRow } from "@/server/data/ads-read";
import { currentMonth, listBudgets, MonthSchema } from "@/server/data/budgets";
import { MAX_POSTS, postsWithMetrics } from "@/server/data/post-metrics-read";
import { searchPages, searchQueries, searchSummary, searchThrough } from "@/server/data/search-read";
import { listSeoAlerts } from "@/server/seo/declines";
import { CHAT_DATA_TOOLS, hiddenFor, MAX_DATA_CALLS, MAX_GROUP_CALLS, type ToolGroup } from "@/server/chat/turn";
import { AGENTS } from "@/server/agents/registry";
import { effectivePermissions } from "@/server/auth/permissions";
import { brandZone } from "@/server/brand-zone";
import { wallTime } from "@/server/content/offer-checks";
import { prisma } from "@/server/db/prisma";
import { latestAuditReports, reportScore } from "@/server/services/audit-reports";
import { CONTEXT_DOC_KINDS, listContextDocs } from "@/server/services/context-docs";
import { cleanTitle } from "@/server/text";
import { LAG_DAYS, listAlerts } from "@/server/ads/alerts";

/** The longest period a data tool reads: a year, leap years included. Not the reports' REPORT_MAX_DAYS: longer ones mean longer prompts. */
const CHAT_MAX_DAYS = 366;

export type ChatScope = { workspaceId: string; brandId: string; userId: string };

const KINDS = CONTEXT_DOC_KINDS.map((k) => k.kind) as [string, ...string[]];
/** listPosts' filters → the statuses each reads (the shared groups, so chat counts match the apps). */
const POST_FILTERS = {
  upcoming: [...OPEN_STATUSES],
  "awaiting-approval": [...STATUS_GROUPS.awaiting],
  published: [...STATUS_GROUPS.published],
} as const;

// Saved threads are validated against these schemas: they may only widen (new optional fields, higher caps), never narrow.
/** A tool's optional period: both days, or neither for the tool's default (`defaultHint` says which). */
const rangeInput = (defaultHint: string) =>
  z.object({
    from: z.string().max(10).optional().describe("YYYY-MM-DD, brand-local, inclusive; with to"),
    to: z.string().max(10).optional().describe(`YYYY-MM-DD, inclusive; ${defaultHint}`),
  });
const SalesRange = rangeInput("leave both out for the last 30 days");
const NEEDS_LINES =
  "Per-product sales need order line items, which only come through the AskCart connection once AskCart sends them; none are stored for this brand yet. salesSummary and salesBreakdown still work from order totals.";
const LINE_NOTE =
  "From order line items: units and revenue are net of refunds, revenue after every discount (order-level share included), and include VAT where the shop's prices do (unlike salesSummary's netExVat). Lines without a product (custom lines, deleted products) are 'Other / custom items'.";
const DATA_LIMIT = { error: "Data tool limit reached for this message." };
const GROUP_NAME: Record<ToolGroup, string> = { sales: "Sales", ads: "Ads", analytics: "Analytics" };
/** One platform's figures end on its own last synced day; both together on the last day both have. */
const ONE_PLATFORM = z.enum(AD_BUDGET_PLATFORMS).optional().describe("Only this platform; leave out for both");
const NO_ADS = { note: "No ad account (Meta Ads or Google Ads) is connected or has finished its first sync." };
const ADS_NOTES = {
  currencyNote: "Amounts are per ad account currency; never add currencies together.",
  attributionNote:
    "Meta keeps attributing purchases for 7 days and Google Ads for up to 30, so recent days can still grow (Google's for longer). Google Ads purchases are Purchase-category conversions only and can be fractional.",
};
/** A platform with a live source whose last good sync is this old (whatever its status) is left out of the ads tools. */
const STALL_MS = 3 * 86_400_000;
const stalled = (l: LiveSources) => l.oldestOkAt !== undefined && (l.oldestOkAt === null || Date.now() - Date.parse(l.oldestOkAt) > STALL_MS);
const OFF_NOTE = "Switched-off ad accounts are left out.";
/** Recent ads alerts adsSummary lists: seen in the last 7 days (conversion kinds counted from their own day back). */
const ALERT_DAYS = 7;
const CHAT_ALERTS = 10;
const ALERTS_NOTE = `Alerts are checked once a day after each ad account's sync; ROAS and no-purchase alerts look at the day ${LAG_DAYS.META} days back for Meta Ads and ${LAG_DAYS.GOOGLE} days back for Google Ads.`;
const RATIO_WHY: Record<string, string> = {
  no_spend: "No ad spend in this period, so there is no ratio.",
  currencies: "The shop sold in several currencies in this period, so one ratio can't be given.",
  no_revenue: "Shop net sales without VAT aren't known for this whole period, so there is no ratio.",
  no_rate: "An exchange rate is missing to convert the ad spend, so there is no ratio.",
  vat_missing: "Some orders' VAT couldn't be read, so revenue would read low; no ratio given.",
  not_synced: "The ad accounts don't all have their spend for these days, so there is no ratio.",
};
const POST_METRICS = ["reach", "views", "likes", "comments", "shares", "saves", "interactions"] as const;
const POST_NOTES = [
  "Numbers are each post's latest read; posts are read about once a month after their first 30 days and can still grow until they are a year old.",
  "null: not known. The platform doesn't give us that number (Facebook: comments, saves and interactions).",
  "Story reach is the highest frame's reach.",
  "Never add up the reach of several posts or stories: the same people can see more than one.",
  "Unread: the platform hasn't been read yet or the account lacks insights permission.",
];
const SEARCH_NOTES = [
  "Days are Google's (Pacific time) and lag 2–3 days: the figures end on the last day Google has finished counting (`to`), and the period before is as long.",
  "Only site totals, the top 500 pages and the top 500 queries per day are stored. Page sums sit below the site total.",
  "Queries come from Search Console, the top 500 a day; Google also hides rare queries for privacy, so query sums are below the site total (queryCoverage). Queries are stored from queriesSince on.",
  "decliningPages: pages found losing search traffic (open alerts, newest first): CLICKS_DOWN compares clicks, POSITION_DOWN average position, over the 28 days ending 3 days before the last synced day vs the 28 before; SITE_DOWN means the whole site fell, not one page.",
];
const NO_SEARCH = { note: "Search Console isn't connected or hasn't finished its first sync." };

/**
 * Posts ranked by one metric, unread posts (and posts the platform gives no such number for) last; ties keep
 * postsWithMetrics' order (most reach first).
 */
function rankPosts(posts: PostInsightDto[], by: (typeof POST_METRICS)[number]) {
  const value = (p: PostInsightDto) => p.metrics?.[by] ?? null;
  return [...posts].sort((a, b) => {
    const x = value(a);
    const y = value(b);
    return x === null ? (y === null ? 0 : 1) : y === null ? -1 : y - x;
  });
}

const PACING_NOTE: Record<string, string> = {
  no_data: "No spend synced for this platform and month yet.",
  no_rate: "No exchange rate yet to convert spend into the budget currency.",
};

/**
 * adsDays rows folded per currency (ads-read foldAdsDays): the totals plus impressions, clicks, CTR and cost per click,
 * each null when its divisor is 0. Never adds across currencies. The chat's figures stay as they were (no CPM).
 */
const foldAds = (rows: AdsDayRow[]) =>
  foldAdsDays(rows).map((f) => ({
    currency: f.currency, spend: f.spend, purchases: f.purchases, purchaseValue: f.purchaseValue, roas: f.roas, costPerPurchase: f.costPerPurchase,
    impressions: f.impressions, clicks: f.clicks, ctr: f.ctr, cpc: f.cpc,
  }));
const WEEKS_NOTE = "Weeks start on Monday and are labelled by that day; the first and last weeks can be partial.";
/** stockRisk flags a best seller with less stock than this many days of its average sales. */
const LOW_COVER_DAYS = 14;
/** A shop text cell (SKU and the like) cleaned like a title; null stays null. */
const clean = (v: string | null) => (v === null ? null : cleanTitle(v));

const RUNNABLE = AGENTS.filter((a) => a.key !== "systems-check" && !a.internal).map((a) => a.key) as [string, ...string[]];

/**
 * What the CMO chat may do. Read-only access to this brand's documents, reports, products, shop sales, posts and agents, and
 * offering an agent run (the person starts it with a button; same permission check as the Run button). Deliberately no tool that
 * publishes, posts, replies, spends or approves: drafts only, people decide (design §4.4).
 */
export function chatTools(scope: ChatScope) {
  // Chat sees exactly what the person's role can see on screen: same permissions as the matching pages.
  let perms: Promise<Set<string>> | undefined;
  const permsOf = () => (perms ??= effectivePermissions(scope.workspaceId, scope.userId, scope.brandId));
  const can = async (p: string) => (await permsOf()).has(p);
  const denied = (what: string) => ({ error: `Your role can't see ${what}.` });
  // Data tools (CHAT_DATA_TOOLS): every key the tool needs, then at most MAX_GROUP_CALLS calls per group and
  // MAX_DATA_CALLS in all per message (one chatTools per message). Counted here as well as by the route's activeTools,
  // which can't stop several calls made in parallel within one step. A refused call counts against nothing.
  const groupCalls: Partial<Record<ToolGroup, number>> = {};
  let dataCalls = 0;
  const gate = async (name: string) => {
    const { keys, group } = CHAT_DATA_TOOLS[name];
    const refusal = hiddenFor(keys, await permsOf());
    if (refusal) return refusal;
    // No await between the checks and the counts, so calls made in parallel can't both take the last slot.
    if ((groupCalls[group] ?? 0) >= MAX_GROUP_CALLS) return { error: `${GROUP_NAME[group]} tool limit reached for this message.` };
    if (dataCalls >= MAX_DATA_CALLS) return DATA_LIMIT;
    groupCalls[group] = (groupCalls[group] ?? 0) + 1;
    dataCalls++;
    return null;
  };
  // A data tool's period: both days given (validated like the matching tab's, up to CHAT_MAX_DAYS), or
  // `defaultDays` days ending at `defaultEnd` (default: brand-local today). A defaultEnd without a day gives its note.
  const rangeOf = async (
    { from, to }: { from?: string; to?: string },
    defaultEnd?: () => Promise<string | { note: string }>,
    defaultDays = 30,
  ): Promise<DateRange | { error: string } | { note: string }> => {
    if (from || to) return parseRange(from, to, CHAT_MAX_DAYS) ?? { error: badRangeDetail(CHAT_MAX_DAYS) };
    let end: string | { note: string };
    if (defaultEnd) end = await defaultEnd();
    else end = zoneToday(await brandTimeZone(scope)); // an unknown stored zone resolves to UTC (brandZone)
    return typeof end === "string" ? { from: addDays(end, 1 - defaultDays), to: end } : end;
  };
  // The brand's Meta and Google Ads accounts that are on, read once per message and shared by the ads tools (like perms).
  let ads: Promise<LiveAds> | undefined;
  const adSources = () => (ads ??= liveAds(scope));
  // The platforms the ads tools read: each with a live account, except one whose source has been in ERROR for over
  // 3 days, and one in its first sync beside another that isn't: that one's last day is months back, and its spend a
  // part (left out, with a note naming it). Each read clips a platform to its own synced day. `only`: the one asked about.
  const adPlatforms = async (only?: AdBudgetPlatform) => {
    const all = await adSources();
    const asked = AD_BUDGET_PLATFORMS.filter((p) => !only || p === only);
    const live: Partial<LiveAds> = {};
    const notes: string[] = [];
    for (const p of asked) {
      if (!all[p].externalIds.length) continue;
      if (stalled(all[p])) notes.push(`${AD_PLATFORMS[p].label} has failed to sync for over 3 days (see Connections), so it is left out${all[p].syncedThrough ? `; it was synced through ${all[p].syncedThrough}` : ""}.`);
      else live[p] = all[p];
    }
    const reading = asked.filter((p) => live[p] && (!live[p].syncedThrough || live[p].firstSync));
    const others = Object.keys(live).length > reading.length;
    const readingNote: string[] = [];
    for (const p of reading) {
      const [is, through] = [`${AD_PLATFORMS[p].label} is still being read for the first time`, live[p]!.syncedThrough];
      if (others) {
        notes.push(`${is}${through ? ` (through ${through} so far)` : ""}, so it is left out.`);
        delete live[p];
      } else if (through) readingNote.push(`${is}, through ${through} so far.`);
    }
    const syncedThrough = Object.fromEntries(Object.entries(live).map(([p, l]) => [p, l.syncedThrough])) as Partial<Record<AdBudgetPlatform, string | null>>;
    const offCount = asked.reduce((n, p) => n + all[p].offCount, 0);
    return { live, notes, readingNote, syncedThrough, offCount };
  };
  // The ads tools' period: both days given, or the last 30, ending on the last day every platform has synced: its totals
  // add the platforms and are compared with as many days before, so a platform a day behind never reads as a fall.
  // `periodNote` names the platform that ends it. Either way, no platform that has finished its first sync gives the
  // not-connected note, not empty figures.
  const adsRange = async (input: { from?: string; to?: string; platform?: AdBudgetPlatform }) => {
    const { live, notes } = await adPlatforms(input.platform);
    const synced = AD_BUDGET_PLATFORMS.flatMap((p) => (live[p]?.syncedThrough ? [{ label: AD_PLATFORMS[p].label, through: live[p].syncedThrough }] : []));
    const ends = synced.map((p) => p.through).sort();
    const last = ends[0];
    if (!last) return notes.length ? { note: notes.join(" ") } : input.platform ? { note: `${AD_PLATFORMS[input.platform].label} isn't connected or hasn't finished its first sync.` } : NO_ADS;
    const asked = await rangeOf(input, async () => last);
    if (!("from" in asked)) return asked;
    const range = endingBy(asked, last);
    const cut = range.to < (input.from || input.to ? asked.to : ends.at(-1)!);
    const periodNote = cut
      ? synced.filter((p) => p.through === last).map((p) => `${p.label} is synced only through ${last}, so the period ends there${synced.length > 1 ? " for every platform" : ""}.`)
      : synced.filter((p) => p.through < range.to).map((p) => `${p.label}: its data ends ${p.through}, so its later days aren't here.`);
    return { range, periodNote };
  };
  // Per-product numbers miss lines of orders AskCart sent incomplete (re-read by the sync within a day). Counted once
  // per period in a message: a report makes several sales calls over one period, often in parallel, so the promise is
  // kept and shared. A failed count is dropped, so a later call can try again.
  const truncated = new Map<string, Promise<string[]>>();
  const truncatedNote = (range: DateRange) => {
    const key = `${range.from}|${range.to}`;
    let note = truncated.get(key);
    if (!note) {
      note = truncatedOrders(scope, range).then((n) =>
        n ? [`${n} order${n === 1 ? "" : "s"} in this period have incomplete line items, so per-product numbers may be slightly low.`] : [],
      );
      note.catch(() => truncated.delete(key));
      truncated.set(key, note);
    }
    return note;
  };
  // Beside sales figures whose orders may not all be read. Awaited before the figures are read: a sync finishing in
  // between then leaves a warning too many, never one too few.
  const unreadNote = async (range: DateRange, stores = orderStores(scope)) => {
    const days = await missedDays(scope, range, stores);
    // Also when the model reads an earlier period by itself to compare: its total may be only a part.
    return days.length ? { unreadNote: `Orders may be missing for ${days.length} of these days, between ${days[0]} and ${days.at(-1)} (today is never complete): these figures may be too low. Say so, and don't report a rise or fall from them.` } : {};
  };
  return {
    listDocuments: tool({
      description: "List the brand's five strategy documents with their status (draft or confirmed by the team).",
      inputSchema: z.object({}),
      execute: async () => {
        if (!(await can("agents.read"))) return denied("the strategy documents");
        const docs = await listContextDocs(scope.workspaceId, scope.brandId);
        return docs.map((d) => ({
          kind: d.kind,
          title: d.title,
          status: d.latest ? (d.latest.status === "CONFIRMED" ? "reviewed by the team" : "current") : "not written yet",
        }));
      },
    }),

    readDocument: tool({
      description:
        "Read one strategy document. Prefer it over guessing: product information, marketing strategy, competitor analysis, brand voice, content strategy.",
      inputSchema: z.object({ kind: z.enum(KINDS) }),
      execute: async ({ kind }) => {
        if (!(await can("agents.read"))) return denied("the strategy documents");
        const doc = (await listContextDocs(scope.workspaceId, scope.brandId)).find((d) => d.kind === kind);
        const use = doc?.latest;
        if (!doc || !use) return { kind, status: "not written yet" };
        return {
          kind,
          title: doc.title,
          status: use.status === "CONFIRMED" ? "reviewed by the team" : "current",
          markdown: use.markdown.slice(0, 12_000),
        };
      },
    }),

    getSiteReports: tool({
      description: "Latest SEO audit and AI-visibility (GEO) report: scores, summaries, top fixes, competitors AI recommends.",
      inputSchema: z.object({}),
      execute: async () => {
        if (!(await can("analytics.read"))) return denied("the site reports");
        const { seo, geo } = await latestAuditReports(scope.workspaceId, scope.brandId);
        const brief = (r: typeof seo) =>
          r && {
            score: reportScore(r) ?? "No score: robots.txt keeps the audit off the site",
            summary: r.summary,
            ranAt: r.createdAt.toISOString(),
            topFixes: (r.findings as { title: string; severity: string; fix: string }[]).slice(0, 6),
          };
        const m = (geo?.metrics ?? {}) as { competitors?: unknown; questions?: unknown; visibility?: number | null };
        return {
          seo: brief(seo) ?? "No SEO report yet",
          geo: geo ? { ...brief(geo), visibility: m.visibility, competitors: m.competitors, questions: m.questions } : "No GEO report yet",
        };
      },
    }),

    listAgents: tool({
      description: "List the agents for this brand and the status of their latest run.",
      inputSchema: z.object({}),
      execute: async () => {
        if (!(await can("agents.read"))) return denied("the agents");
        const runs = await prisma.agentRun.findMany({
          where: { workspaceId: scope.workspaceId, brandId: scope.brandId },
          orderBy: { createdAt: "desc" },
          distinct: ["agentKey"],
          select: { agentKey: true, status: true, finishedAt: true, error: true },
        });
        return AGENTS.filter((a) => a.key !== "systems-check" && !a.internal).map((a) => {
          const r = runs.find((x) => x.agentKey === a.key);
          return { key: a.key, name: a.name, does: a.description, lastRun: r ? { status: r.status, finishedAt: r.finishedAt?.toISOString() ?? null, error: r.error?.slice(0, 200) ?? null } : null };
        });
      },
    }),

    catalogueSummary: tool({
      description:
        "Overview of the brand's product catalogue (each row is a variant, e.g. a size or colour): how many variants, how many in stock / out / unknown, price range and median per currency, top categories, when it last synced.",
      inputSchema: z.object({}),
      execute: async () => {
        if (!(await can("brand.read"))) return denied("the products");
        // One scope for every query, from the session (never the model): this brand's active variants.
        const where = { workspaceId: scope.workspaceId, brandId: scope.brandId, archivedAt: null };
        const [total, inStock, unknown, categories, prices, profile] = await Promise.all([
          prisma.product.count({ where }),
          prisma.product.count({ where: { ...where, ...productPageWhere({ q: "", stock: "in" }) } }),
          prisma.product.count({ where: { ...where, ...STOCK_UNKNOWN } }),
          // Ordered by every row (id), not by category: a count of category skips nulls and would drop "uncategorised".
          prisma.product.groupBy({ by: ["category"], where, _count: { _all: true }, orderBy: { _count: { id: "desc" } }, take: 15 }),
          // Median in SQL: Prisma's Decimals would sort as text in JS, and this reads one row per currency, not every price.
          prisma.$queryRaw<{ currency: string; priced: number; min: string; median: string; max: string }[]>`
            SELECT coalesce(currency, 'unknown') AS currency, count(*)::int AS priced, min(price)::text AS min,
                   (percentile_cont(0.5) WITHIN GROUP (ORDER BY price))::numeric(12,2)::text AS median, max(price)::text AS max
            FROM "Product"
            WHERE "workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId} AND "archivedAt" IS NULL AND price IS NOT NULL
            GROUP BY 1 ORDER BY priced DESC LIMIT 5`,
          prisma.brandProfile.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { catalogSync: true } }),
        ]);
        // Only when and how much: the sync's error/reason text is raw provider output and stays out of the model.
        const sync = profile?.catalogSync as CatalogSync | null | undefined;
        return {
          variants: total,
          // Three counts, not one snapshot: a sync landing between them must not make "out" negative.
          stock: { in: inStock, out: Math.max(0, total - inStock - unknown), unknown },
          prices,
          topCategories: categories.map((c) => ({ category: c.category ?? "uncategorised", variants: c._count._all })),
          lastSync: sync ? { at: sync.at, source: sync.source, variants: sync.count } : "never synced",
        };
      },
    }),

    // ponytail: offset-free top-N over the brand's rows; ILIKE and price sorts read every row of the brand, ~15–30 ms at
    // 20k variants. Past that add a pg_trgm GIN index on title/sku and an index on (brandId, price).
    findProducts: tool({
      description:
        "Find the brand's product variants by title/SKU text and stock, sorted by newest update or price. Returns a few rows as columns + rows. Use catalogueSummary for totals; ask for links only when the person wants them.",
      // Saved threads are validated against this schema: it may only widen (new optional fields, higher caps), never narrow.
      inputSchema: ProductPageQuery.pick({ q: true, stock: true }).extend({
        sort: z.enum(["updated", "price-asc", "price-desc"]).default("updated"),
        limit: z.number().int().min(1).max(25).default(10),
        withLinks: z.boolean().default(false),
      }),
      execute: async ({ q, stock, sort, limit, withLinks }) => {
        if (!(await can("brand.read"))) return denied("the products");
        // The Products table's own search and stock filter ("out" includes unknown; each row's stock label tells them apart).
        const where = { workspaceId: scope.workspaceId, brandId: scope.brandId, archivedAt: null, ...productPageWhere({ q, stock }) };
        const orderBy: Prisma.ProductOrderByWithRelationInput[] =
          sort === "updated"
            ? [{ updatedAt: "desc" }, { id: "desc" }]
            : [{ price: { sort: sort === "price-asc" ? "asc" : "desc", nulls: "last" } }, { id: "asc" }];
        const [total, rows] = await Promise.all([
          prisma.product.count({ where }),
          prisma.product.findMany({
            where,
            orderBy,
            take: limit,
            select: { title: true, sku: true, category: true, price: true, compareAtPrice: true, currency: true, inStock: true, stockQuantity: true, url: true },
          }),
        ]);
        // Columns once, not keys on every row (about 40% fewer tokens; the history resends them every turn), and a
        // column that's empty on every row (often SKU, compare-at price) left out.
        const all: [string, (p: (typeof rows)[number]) => string | null][] = [
          ["title", (p) => p.title],
          ["sku", (p) => p.sku],
          ["category", (p) => p.category],
          ["price", (p) => p.price?.toFixed(2) ?? null],
          ["compareAt", (p) => p.compareAtPrice?.toFixed(2) ?? null],
          ["currency", (p) => p.currency],
          ["stock", (p) => stockLabel(p)],
        ];
        if (withLinks) all.push(["url", (p) => p.url]);
        const used = all.filter(([, get]) => rows.some((p) => get(p) !== null));
        return {
          matchingVariants: total,
          columns: used.map(([name]) => name),
          rows: rows.map((p) => used.map(([, get]) => get(p))),
        };
      },
    }),

    // ponytail: filters by [workspaceId, brandId, status] and sorts the brand's matching posts in memory; add an index on (brandId, status, scheduledFor) if a brand
    // reaches ~100k posts.
    listPosts: tool({
      description:
        "List this brand's posts (titles, channel, status, date in the brand's time zone, a pin's planned board): upcoming = every open post, overdue ones included and flagged; awaiting-approval; or published. overdueCount and awaitingApprovalCount are the totals over all the brand's posts (on the channel asked): quote them, never count the rows. Use before saying what is planned or scheduled.",
      // Saved threads are validated against this schema: it may only widen (new optional fields, higher caps), never narrow.
      inputSchema: z.object({
        channel: z.nativeEnum(ContentChannel).optional(),
        status: z.enum(["upcoming", "awaiting-approval", "published"]).default("upcoming"),
        limit: z.number().int().min(1).max(20).default(10),
      }),
      execute: async ({ channel, status, limit }) => {
        if (!(await can("brand.read"))) return denied("the posts");
        // Scope from the session (never the model); CANCELLED is in no filter.
        const where: Prisma.ContentItemWhereInput = {
          workspaceId: scope.workspaceId,
          brandId: scope.brandId,
          status: { in: [...POST_FILTERS[status]] },
          ...(channel ? { channel } : {}),
        };
        const dir = status === "published" ? "desc" : "asc";
        const now = new Date();
        const brandPosts = { workspaceId: scope.workspaceId, brandId: scope.brandId, ...(channel ? { channel } : {}) };
        const [rows, counts, zone, overdueCount, awaitingApprovalCount] = await Promise.all([
          prisma.contentItem.findMany({
            where,
            orderBy: [{ scheduledFor: { sort: dir, nulls: "last" } }, { id: dir }],
            take: limit + 1,
            select: { title: true, channel: true, status: true, scheduledFor: true, plannedBoardName: true, byHand: true },
          }),
          prisma.contentItem.groupBy({ by: ["status"], where, _count: { _all: true } }),
          brandZone(scope),
          // The totals the Overview shows (shared isOverdue as a query: SCHEDULED past its grace; by-hand stories among
          // the open ones), whatever the filter and the row limit.
          prisma.contentItem.count({
            where: {
              ...brandPosts,
              scheduledFor: { lt: now },
              OR: [
                { status: { in: [...OVERDUE_STATUSES] } },
                { status: "SCHEDULED", scheduledFor: { lt: new Date(now.getTime() - SCHEDULED_GRACE_MS) } },
                { byHand: true, status: { in: [...OPEN_STATUSES] } },
              ],
            },
          }),
          prisma.contentItem.count({ where: { ...brandPosts, status: { in: [...STATUS_GROUPS.awaiting] } } }),
        ]);
        const { timeZone } = zone;
        // REVIEWED is a published post the team has looked back on: shown as Published.
        const shown = (s: string) => ((STATUS_GROUPS.published as readonly string[]).includes(s) ? "PUBLISHED" : s);
        const byStatus: Record<string, number> = {};
        for (const c of counts) byStatus[shown(c.status)] = (byStatus[shown(c.status)] ?? 0) + c._count._all;
        return {
          now: wallTime(now, timeZone),
          ...zone,
          overdueCount,
          awaitingApprovalCount,
          posts: rows.slice(0, limit).map((p) => ({
            title: cleanTitle(p.title),
            channel: p.channel,
            status: shown(p.status),
            when: p.scheduledFor ? wallTime(p.scheduledFor, timeZone) : null,
            // A pin's planned board, by the name saved with the plan (only when one is set).
            ...(p.plannedBoardName ? { board: cleanTitle(p.plannedBoardName) } : {}),
            ...(status !== "published" && isOverdue({ status: p.status, scheduledFor: p.scheduledFor?.toISOString() ?? null, byHand: p.byHand }, now) ? { overdue: true } : {}),
          })),
          byStatus,
          more: rows.length > limit,
        };
      },
    }),

    // Sales: read-only, from our own ShopOrder / ShopOrderLine / Product rows; crm.read, like the Sales tab. Every text
    // cell from the shop (titles, SKUs, codes, channels, collections, vendors) goes through cleanTitle.
    salesSummary: tool({
      description:
        "Shop sales totals for a period (brand-local days, default the last 30 days): orders, gross, discounts, net sales, total, refunded per currency (gross is before discounts but after refunds, so it can be lower than Shopify's gross sales), with the same-length previous period to compare; daily rows when the period is 31 days or less. Start any sales question or report here. netExVat: net sales without VAT, from exVatFrom when set (null: not known yet); exVatMissing orders are left out of it. The other totals include VAT where the shop's prices do.",
      inputSchema: SalesRange,
      execute: async (input) => {
        const refused = await gate("salesSummary");
        if (refused) return refused;
        const range = await rangeOf(input);
        if (!("from" in range)) return range;
        const stores = orderStores(scope); // one read for both
        const unread = await unreadNote(range, stores);
        const { currencies, comparable } = await salesSummary(scope, range, stores);
        if (!currencies.length) return { ...range, ...unread, note: "No orders in this period (test and cancelled orders are left out), or the shop's orders aren't synced." };
        const withDays = rangeDays(range) <= 31;
        return {
          ...range,
          ...unread,
          ...(!comparable && { previousNote: "Some orders of this period or the one before may not have been read, so there's no comparison between them." }),
          currencies: currencies.map((c) => ({
            currency: c.currency,
            totals: c.totals,
            previous: comparable ? c.previous : null,
            netExVat: c.netExVat,
            exVatFrom: c.exVatFrom,
            exVatMissing: c.exVatMissing,
            ...(withDays && {
              days: { columns: ["day", "orders", "netSales", "total"], rows: c.days.map((d) => [d.day, d.orders, d.netSales, d.total]) },
            }),
          })),
        };
      },
    }),

    salesBreakdown: tool({
      description:
        "Shop sales split by one dimension for a period: day, week, month or weekday (trends, best days), channel (sales channel), fulfillmentStatus, financialStatus (paid, refunded…), discountCode (which codes drive orders; codes used on fewer than 2 orders are grouped as '(other codes)' because one-time codes can be personal), collection or vendor (from line items and the catalogue). Per currency: orders, gross (before discounts, after refunds), discounts, net sales, total, refunded, average order value (collection/vendor: orders, net units, net revenue). Amounts include VAT where the shop's prices do (salesSummary's netExVat doesn't). At most 60 rows; use week or month for long periods.",
      inputSchema: SalesRange.extend({
        by: z.enum(BREAKDOWNS),
        limit: z.number().int().min(1).max(MAX_ANALYSIS_ROWS).default(MAX_ANALYSIS_ROWS),
      }),
      execute: async ({ by, limit, ...input }) => {
        const refused = await gate("salesBreakdown");
        if (refused) return refused;
        const range = await rangeOf(input);
        if (!("from" in range)) return range;
        const lineBased = by === "collection" || by === "vendor";
        const unread = await unreadNote(range);
        const [{ columns, rows, moreGroups }, truncated] = await Promise.all([
          salesBreakdown(scope, range, by, limit),
          lineBased ? truncatedNote(range) : Promise.resolve([]),
        ]);
        if (lineBased && !rows.length && !(await hasOrderLines(scope))) return { ...range, by, note: NEEDS_LINES };
        const notes = [
          ...(moreGroups ? [`${moreGroups} more groups not shown (each currency shows its top ones${TIME_BREAKDOWNS.includes(by) ? ", the most recent" : ""}).`] : []),
          ...(by === "week" ? [WEEKS_NOTE] : []),
          ...(by === "fulfillmentStatus" || by === "financialStatus" || by === "discountCode" ? ["Only orders read through AskCart carry statuses and codes; older ones show (not sent) / (none)."] : []),
          ...(lineBased ? [LINE_NOTE, ...truncated] : []),
        ];
        return { ...range, ...unread, by, columns, rows: rows.map(([key, ...rest]) => [cleanTitle(String(key)), ...rest]), ...(notes.length && { notes }) };
      },
    }),

    topProducts: tool({
      description:
        "Best-selling products in a period, ranked by net revenue or net units, per currency (group: product, or collection / vendor). From order line items (AskCart). Use for 'what sells', top sellers and ranking products.",
      inputSchema: SalesRange.extend({
        rankBy: z.enum(["revenue", "units"]).default("revenue"),
        group: z.enum(PRODUCT_GROUPS).default("product"),
        limit: z.number().int().min(1).max(25).default(10),
      }),
      execute: async ({ rankBy, group, limit, ...input }) => {
        const refused = await gate("topProducts");
        if (refused) return refused;
        const range = await rangeOf(input);
        if (!("from" in range)) return range;
        const unread = await unreadNote(range);
        const [{ rows, moreGroups }, truncated] = await Promise.all([topProducts(scope, range, rankBy, group, limit), truncatedNote(range)]);
        if (!rows.length) return { ...range, ...unread, rankBy, group, note: (await hasOrderLines(scope)) ? "No products sold in this period." : NEEDS_LINES };
        return {
          ...range,
          ...unread,
          rankBy,
          group,
          columns: [group, "currency", "units", "revenue", "orders"],
          rows: rows.map(([name, ...rest]) => [cleanTitle(String(name)), ...rest]),
          notes: [...(moreGroups ? [`${moreGroups} more not shown.`] : []), LINE_NOTE, ...truncated],
        };
      },
    }),

    productSales: tool({
      description:
        "How one product (or every product, without q) is selling: its variants matching the title/SKU text with net units, net revenue, current price and stock, plus weekly units and revenue over the period. Use for 'how is X selling'.",
      inputSchema: SalesRange.extend({ q: z.string().max(100).default("") }),
      execute: async ({ q, ...input }) => {
        const refused = await gate("productSales");
        if (refused) return refused;
        const range = await rangeOf(input);
        if (!("from" in range)) return range;
        const unread = await unreadNote(range);
        const [{ variants, weeks }, truncated] = await Promise.all([productSales(scope, range, q.trim()), truncatedNote(range)]);
        if (!variants.length) {
          if (!(await hasOrderLines(scope))) return { ...range, ...unread, q, note: NEEDS_LINES };
          return { ...range, ...unread, q, note: "Nothing matching sold in this period. findProducts shows whether it is in the catalogue." };
        }
        return {
          ...range,
          ...unread,
          q,
          variants: {
            columns: ["variant", "sku", "currency", "units", "revenue", "orders", "price", "stock"],
            rows: variants.map((v) => [
              cleanTitle(v.title), clean(v.sku), v.currency, v.units, v.revenue.toFixed(2), v.orders, v.price?.toFixed(2) ?? null,
              v.in_catalogue ? stockLabel({ inStock: v.in_stock, stockQuantity: v.stock_quantity }) : "not in catalogue",
            ]),
          },
          weeks: { columns: ["weekStarting", "currency", "units", "revenue"], rows: weeks.map((w) => [w.week, w.currency, w.units, w.revenue.toFixed(2)]) },
          notes: [LINE_NOTE, WEEKS_NOTE, ...truncated],
        };
      },
    }),

    stockRisk: tool({
      description:
        "Stock against sales: the period's best sellers (by net units) with current stock and estimated days of cover (stock ÷ average daily units), lowest cover first, flagging sold-out best sellers; plus slow movers (in stock, few sales for the stock held). Use for restock and clearance advice.",
      inputSchema: SalesRange.extend({ limit: z.number().int().min(1).max(MAX_RISK_ROWS).default(20) }),
      execute: async ({ limit, ...input }) => {
        const refused = await gate("stockRisk");
        if (refused) return refused;
        const range = await rangeOf(input);
        if (!("from" in range)) return range;
        const unread = await unreadNote(range);
        const [{ sellers, slow }, truncated] = await Promise.all([stockRisk(scope, range, limit), truncatedNote(range)]);
        if (!sellers.length) return { ...range, ...unread, note: (await hasOrderLines(scope)) ? "No products sold in this period." : NEEDS_LINES };
        const n = rangeDays(range);
        const rows = sellers.map((s) => {
          const perDay = s.units / n;
          const soldOut = s.in_catalogue && ((s.stock_quantity !== null && s.stock_quantity <= 0) || (s.stock_quantity === null && s.in_stock === false));
          const cover = soldOut ? 0 : s.stock_quantity !== null && perDay > 0 ? Math.round(s.stock_quantity / perDay) : null;
          const flag = !s.in_catalogue ? "not in catalogue" : soldOut ? "sold out" : cover !== null && cover < LOW_COVER_DAYS ? "low cover" : null;
          return { row: [cleanTitle(s.title), clean(s.sku), s.units, Math.round(perDay * 100) / 100, s.in_catalogue ? s.stock_quantity : null, cover, flag], cover };
        });
        rows.sort((a, b) => (a.cover ?? Infinity) - (b.cover ?? Infinity));
        return {
          ...range,
          ...unread,
          bestSellers: { columns: ["variant", "sku", "units", "unitsPerDay", "stock", "daysOfCover", "flag"], rows: rows.map((r) => r.row) },
          slowMovers: {
            columns: ["variant", "sku", "stock", "unitsSold", "daysOfCover"],
            rows: slow.map((s) => [cleanTitle(s.title), clean(s.sku), s.stock_quantity, s.units, s.units ? Math.round(s.stock_quantity / (s.units / n)) : null]),
          },
          notes: [
            `Stock is the catalogue's last sync; low cover = under ${LOW_COVER_DAYS} days; daysOfCover null = stock not tracked, or no sales (slow movers).`,
            ...truncated,
          ],
        };
      },
    }),

    // Meta and Google Ads: read-only, from our own AdDay rows and budgets; ads.read, like the Ads tab. Unlike the tab,
    // the chat leaves switched-off ad accounts out (as pacing and the ratio do), so its figures never contradict each
    // other, and clips each platform to its own synced day.
    adsSummary: tool({
      description:
        "Meta and Google Ads totals per currency for a period (default the last 30 synced days): spend, impressions, clicks, CTR, cost per click, purchases, purchase value, ROAS, cost per purchase, with the same-length previous period, all platforms together and per platform; daily rows when the period is 31 days or less; and recent ads alerts. Start any ads question here. For a question about one platform only, give platform.",
      inputSchema: rangeInput("leave both out for the last 30 synced days").extend({ platform: ONE_PLATFORM }),
      execute: async (input) => {
        const refused = await gate("adsSummary");
        if (refused) return refused;
        const period = await adsRange(input);
        if (!("range" in period)) return period;
        const { range, periodNote } = period;
        const { live, notes, readingNote, syncedThrough, offCount } = await adPlatforms(input.platform);
        const prev = previousRange(range);
        // adsDays, not the Ads tab's adsSummary reader: that one adds shop revenue ÷ spend, a sales figure.
        const [now, before, recent, windows] = await Promise.all([
          adsDays(scope, range, live),
          adsDays(scope, prev, live),
          listAlerts(scope, { recentFrom: addDays(utcToday(), -ALERT_DAYS) }, CHAT_ALERTS),
          syncedWindows(scope, live),
        ]);
        // No previous figures where the period before lies outside the synced history (owner 2026-12-08), else the
        // model reads days that were never synced as zeros ("spend up from 0").
        const compared = previousCoverage(windows, prev);
        const ends = (p: AdBudgetPlatform) => !(windows[p] && windows[p].through < range.to);
        const covers = (p: AdBudgetPlatform) => compared.covers(p) && ends(p);
        const all = compared.all && AD_BUDGET_PLATFORMS.every(ends);
        // Weeks Meta never gave (`skipped`; Google Ads has none): previousCoverage compares nothing over them.
        const gaps = (r: DateRange) => (windows.META?.skipped ?? []).filter((s) => s.from <= r.to && s.to >= r.from)
          .map((s) => `${s.from > r.from ? s.from : r.from} to ${s.to < r.to ? s.to : r.to}`);
        const [gone, goneEver] = [gaps(range), gaps({ from: prev.from, to: range.to })];
        const outside = AD_BUDGET_PLATFORMS.some((p) => windows[p] && (windows[p].from > prev.from || !ends(p)));
        const partial = AD_BUDGET_PLATFORMS.flatMap((p) => {
          const from = windows[p]?.from;
          if (!from || from <= range.from || !ends(p)) return []; // ending before it: periodNote says so
          return [from > range.to
            ? `${AD_PLATFORMS[p].label}: no days of this period are read (its data starts ${from}), so it isn't in the totals.`
            : `${AD_PLATFORMS[p].label}: only the days from ${from} on are read, so its totals leave out the ones before.`];
        });
        if (gone.length) partial.push(`Meta Ads: Meta gave no numbers for ${gone.join(", ")}, so its totals leave them out.`);
        const roas = (r: AdsDayRow) => totalsOf(r.currency, r.spend, r.purchases, r.purchaseValue).roas;
        const platforms = AD_BUDGET_PLATFORMS.filter((p) => live[p]);
        return {
          ...range,
          ...(periodNote.length > 0 && { periodNote }),
          ...(readingNote.length > 0 && { readingNote }),
          syncedThrough,
          totals: foldAds(now),
          ...(partial.length > 0 && { totalsNote: partial }),
          previousRange: prev,
          previous: all ? foldAds(before) : null,
          ...(!all && {
            previousNote: goneEver.length && !outside
              ? "Meta gave no numbers for some of these days or the ones before, so they aren't compared."
              : "These days or the ones before aren't all in the synced ads history, so they aren't compared.",
          }),
          // Per platform only when there are two: one platform's split would repeat the totals.
          ...(platforms.length > 1 && {
            byPlatform: platforms.map((platform) => ({
              platform,
              totals: foldAds(now.filter((r) => r.platform === platform)),
              previous: covers(platform) ? foldAds(before.filter((r) => r.platform === platform)) : null,
            })),
          }),
          ...(rangeDays(range) <= 31 && {
            days: {
              columns: ["day", "platform", "currency", "spend", "impressions", "clicks", "purchases", "roas"],
              rows: now.map((r) => [r.day, r.platform, r.currency, r.spend.toFixed(2), r.impressions, r.clicks, purchasesShown(purchaseCount(r.purchases)), roas(r)]),
            },
          }),
          // The alert text is adAlertText's: campaign names cleaned there. The prompt asks to mention the open ones.
          alerts: { columns: ["kind", "text", "day", "lastSeen", "open"], rows: recent.alerts.map((a) => [a.kind, a.text, a.firstDay, a.lastDay, a.open]) },
          ...(recent.more > 0 && { moreAlerts: recent.more }),
          ...(recent.alerts.length > 0 && { alertsNote: ALERTS_NOTE }),
          ...ADS_NOTES,
          ...(offCount > 0 && { offNote: OFF_NOTE }),
          ...(notes.length > 0 && { leftOut: notes }),
        };
      },
    }),

    // ponytail: sorts all of a period's campaigns in memory; a year at ~100 campaigns is fine. Past ~5k campaign rows
    // per range, rank in SQL.
    adCampaigns: tool({
      description:
        "Meta and Google Ads campaigns for a period (default the last 30 synced days), ranked by spend, purchases or ROAS: platform, spend, impressions, clicks, purchases, ROAS and cost per purchase per campaign, in its ad account's currency. Use for which campaigns work or waste money. For a question about one platform only, give platform.",
      inputSchema: rangeInput("leave both out for the last 30 synced days").extend({
        // At most 25: its rows are the largest output the thread keeps.
        limit: z.number().int().min(1).max(25).default(20),
        rankBy: z.enum(["spend", "purchases", "roas"]).default("spend"),
        platform: ONE_PLATFORM,
      }),
      execute: async ({ limit, rankBy, ...input }) => {
        const refused = await gate("adCampaigns");
        if (refused) return refused;
        const period = await adsRange(input);
        if (!("range" in period)) return period;
        const { range, periodNote } = period;
        const { live, notes, readingNote, offCount } = await adPlatforms(input.platform);
        // The Ads tab's reader, given the live accounts: switched-off ones and days past a platform's sync drop out.
        const all = await adsCampaigns(scope, range, live);
        const key = (c: (typeof all)[number]) => (rankBy === "spend" ? Number(c.spend) : rankBy === "purchases" ? c.purchases : c.roas);
        all.sort((a, b) => (key(b) ?? -Infinity) - (key(a) ?? -Infinity));
        const shown = all.slice(0, limit);
        return {
          ...range,
          ...(periodNote.length > 0 && { periodNote }),
          ...(readingNote.length > 0 && { readingNote }),
          rankBy,
          columns: ["campaign", "platform", "account", "currency", "spend", "impressions", "clicks", "purchases", "roas", "costPerPurchase"],
          rows: shown.map((c) => [cleanTitle(c.campaignName), c.platform, c.accountId, c.currency, c.spend, c.impressions, c.clicks, purchasesShown(c.purchases), c.roas, c.costPerPurchase]),
          ...(all.length > limit && { moreCampaigns: all.length - limit }),
          ...ADS_NOTES,
          ...(offCount > 0 && { offNote: OFF_NOTE }),
          ...(notes.length > 0 && { leftOut: notes }),
        };
      },
    }),

    adBudgets: tool({
      description:
        "The month's ad budgets per platform (Meta, Google) and each platform's pacing against its own (its spend so far, converted to the budget currency, vs budget × days elapsed ÷ days in the month: under, on or over). Default the current month.",
      // The month is checked in execute, not in the schema: MonthSchema's window moves with today, and a saved
      // thread's month must keep validating once it falls out of it.
      inputSchema: z.object({ month: z.string().max(7).optional().describe("YYYY-MM; leave out for the current month") }),
      execute: async ({ month = currentMonth() }) => {
        const refused = await gate("adBudgets");
        if (refused) return refused;
        if (!MonthSchema.safeParse(month).success) return { error: "month must be YYYY-MM, from 24 months back to 12 ahead." };
        const all = await listBudgets(scope, month, await adSources());
        // The platforms the Ads page shows: a Google budget kept from before stays out while Google Ads is off.
        const [budgets, pacing] = [all.budgets.filter((b) => all.platforms.includes(b.platform)), all.pacing.filter((p) => all.platforms.includes(p.platform))];
        const notes = pacing.map((p) =>
          p.state === "ok"
            ? p.staleRateFrom ? `Spend converted at ECB rates; uses a rate from ${p.staleRateFrom}.` : null
            : PACING_NOTE[p.state],
        ).filter((n): n is string => !!n);
        return {
          month,
          budgets: budgets.map((b) => ({ platform: b.platform, amount: b.amount, currency: b.currency })),
          pacing,
          ...(!budgets.length && { note: "No ad budget set for this month." }),
          ...(notes.length && { notes: [...new Set(notes)] }),
        };
      },
    }),

    revenuePerAdSpend: tool({
      description:
        "Shop revenue ÷ ad spend (Meta and Google Ads together) for a period (default the last 30 synced days): shop net sales without VAT divided by the ad spend converted to the shop's currency. Needs sales access as well as ads.",
      inputSchema: rangeInput("leave both out for the last 30 synced days"),
      execute: async (input) => {
        const refused = await gate("revenuePerAdSpend");
        if (refused) return refused;
        const period = await adsRange(input);
        if (!("range" in period)) return period;
        const { range, periodNote } = period;
        const { live, notes: leftOut, readingNote } = await adPlatforms();
        const { ratio, currency, why, staleRateFrom, days } = await shopRevenueOverSpend(scope, range, live);
        const { unreadNote: ordersMissing } = days ? await unreadNote(days) : {};
        const notes = [
          ...periodNote,
          ...readingNote,
          ...(days && days.from !== range.from ? [`Counted from ${days.from}, as every ad account's spend is held from that day on.`] : []),
          ...(ordersMissing && ratio !== null ? ["Orders may be missing for some of these days while their ad spend is counted, so no ratio is given."] : []),
          ...(currency ? [`Shop net sales without VAT ÷ ad spend converted to ${currency} at the ECB daily rates.`] : []),
          "Shopify days and ad account days may differ by a few hours.",
          ...(staleRateFrom ? [`Uses a rate from ${staleRateFrom}.`] : []),
          ...(why ? [RATIO_WHY[why]] : []),
          ...leftOut,
        ];
        return { ...(days ?? range), ratio: ordersMissing ? null : ratio, currency, why, staleRateFrom, notes };
      },
    }),

    // Posts and Search Console: read-only, from our own PostMetric and SearchDay rows; analytics.read, like the
    // Performance tabs. Titles and page URLs are typed by people, so they go through cleanTitle.
    // ponytail: postsWithMetrics reads at most the top 500 posts by reach; a brand posting more than 500 in the range
    // gets a note, and its totals cover those 500.
    postPerformance: tool({
      description:
        "How the brand's Instagram, Facebook and Threads posts and Instagram stories did in a period (brand-local days, default the last 30): per-channel totals (without reach: each post's reach counts its own people), then the top posts and the top stories ranked by one metric (reach, views, likes, comments, shares, saves or interactions).",
      inputSchema: rangeInput("leave both out for the last 30 days").extend({
        rankBy: z.enum(POST_METRICS).default("reach"),
        channel: z.nativeEnum(ContentChannel).optional(),
        limit: z.number().int().min(1).max(25).default(10),
      }),
      execute: async ({ rankBy, channel, limit, ...input }) => {
        const refused = await gate("postPerformance");
        if (refused) return refused;
        const range = await rangeOf(input);
        if (!("from" in range)) return range;
        const read = await postsWithMetrics(scope, range, new Date(), { stories: true });
        const all = channel ? read.filter((p) => p.channel === channel) : read;
        // Totals from every row read, before any cap; null while no post gave that number, so unknown never reads as 0.
        // No reach: the same people see several posts, so posts' reach never adds up to people reached.
        const summed = POST_METRICS.filter((m) => m !== "reach");
        const totals = new Map<string, { posts: number; read: number } & Record<(typeof summed)[number], number | null>>();
        for (const p of all) {
          const t = totals.get(p.channel) ?? { posts: 0, read: 0, views: null, likes: null, comments: null, shares: null, saves: null, interactions: null };
          t.posts++;
          if (p.metrics) {
            t.read++;
            for (const m of summed) {
              const v = p.metrics[m];
              if (v != null) t[m] = (t[m] ?? 0) + v;
            }
          }
          totals.set(p.channel, t);
        }
        const posts = rankPosts(all.filter((p) => p.channel !== "INSTAGRAM_STORY"), rankBy);
        const stories = rankPosts(all.filter((p) => p.channel === "INSTAGRAM_STORY"), rankBy);
        const title = (p: PostInsightDto) => cleanTitle(p.title ?? "");
        return {
          ...range,
          rankBy,
          totals: [...totals].map(([ch, t]) => ({ channel: ch, ...t })),
          top: {
            columns: ["title", "channel", "published", "reach", "views", "likes", "comments", "shares", "saves"],
            rows: posts.slice(0, limit).map((p) => [title(p), p.channel, p.publishedAt, p.metrics?.reach ?? null, p.metrics?.views ?? null, p.metrics?.likes ?? null, p.metrics?.comments ?? null, p.metrics?.shares ?? null, p.metrics?.saves ?? null]),
          },
          ...(posts.length > limit && { morePosts: posts.length - limit }),
          stories: {
            // A story's comments are its replies, and its reach is the highest frame's.
            columns: ["title", "published", "reachHighestFrame", "views", "replies", "shares", "navigation"],
            rows: stories.slice(0, limit).map((p) => [title(p), p.publishedAt, p.metrics?.reach ?? null, p.metrics?.views ?? null, p.metrics?.comments ?? null, p.metrics?.shares ?? null, p.metrics?.navigation ?? null]),
          },
          ...(stories.length > limit && { moreStories: stories.length - limit }),
          notes: [...POST_NOTES, ...(read.length >= MAX_POSTS ? [`Only the top ${MAX_POSTS} posts by reach in this period were read.`] : [])],
        };
      },
    }),

    searchPerformance: tool({
      description:
        "Google Search Console results for the brand's site over a period (Google's days, default the last 28 synced days): clicks, impressions, CTR and average position with the previous period, daily rows when 31 days or less, the top pages by clicks or impressions, the top search queries (keywords) with the share of clicks they cover, and the pages currently losing search traffic.",
      inputSchema: rangeInput("leave both out for the last 28 synced days").extend({
        pageSort: z.enum(SEARCH_PAGE_SORTS).default("clicks"),
        pages: z.number().int().min(0).max(25).default(10),
        queries: z.number().int().min(0).max(25).default(10),
      }),
      execute: async ({ pageSort, pages, queries, ...input }) => {
        const refused = await gate("searchPerformance");
        if (refused) return refused;
        const range = await rangeOf(input, async () => (await searchThrough(scope)) ?? NO_SEARCH, 28);
        if (!("from" in range)) return range;
        // manage: false, so the site's URL never reaches the model (only integrations.manage sees it on screen).
        const [summary, top, topQueries, declines, through] = await Promise.all([
          searchSummary(scope, range, { manage: false }),
          searchPages(scope, range, { sort: pageSort, offset: 0 }),
          searchQueries(scope, range, { sort: pageSort, offset: 0 }),
          listSeoAlerts(scope, { open: true }, 10),
          searchThrough(scope),
        ]);
        if (!summary.hasSite) return { ...range, hasSite: false, ...NO_SEARCH };
        // No figures rather than zeros, which would read as a fall.
        if (through && through < range.from) return { ...range, hasSite: true, note: `Google hasn't finished counting these days yet: its figures end on ${through}.` };
        return {
          ...summary.range, // ends on the last day Google has finished counting
          hasSite: true,
          totals: summary.totals,
          previousRange: summary.previousRange,
          // Only when stored history covers the period before (owner 2026-12-08).
          previous: summary.previousCovered ? summary.previous : null,
          ...(!summary.previousCovered && { previousNote: `Search Console data starts ${summary.dataFrom ?? range.from}, so ${!summary.dataFrom || summary.dataFrom <= range.from ? "" : summary.dataFrom > range.to ? "no days of this period are read and " : "the totals cover only the days from then on and "}there's no comparison with the period before.` }),
          ...(rangeDays(range) <= 31 && {
            days: { columns: ["day", "clicks", "impressions", "ctr", "position"], rows: summary.days.map((d) => [d.day, d.clicks, d.impressions, d.ctr, d.position]) },
          }),
          topPages: {
            columns: ["page", "clicks", "impressions", "ctr", "position"],
            rows: top.pages.slice(0, pages).map((p) => [cleanTitle(p.page), p.clicks, p.impressions, p.ctr, p.position]),
          },
          // Query text is what strangers typed: cleaned to one short line before the model sees it.
          topQueries: {
            columns: ["query", "clicks", "impressions", "ctr", "position"],
            rows: topQueries.queries.slice(0, queries).map((q) => [cleanTitle(q.query), q.clicks, q.impressions, q.ctr, q.position]),
          },
          queryCoverage: topQueries.coverage,
          queriesSince: topQueries.since,
          // Paths and figures only (cleaned on the server): no host, no query text.
          decliningPages: {
            columns: ["page", "kind", "now", "before", "firstDay"],
            rows: declines.alerts.map((a) => [a.path === null ? "(whole site)" : cleanTitle(a.path), a.kind, a.values.now ?? null, a.values.before ?? null, a.firstDay]),
          },
          notes: SEARCH_NOTES,
        };
      },
    }),

    // Proposes, never starts: the chat shows a Start button and the person presses it (the Run button's own route).
    // Text injected into a web page or document can steer the model into calling a tool; it can't press a button.
    // (Named startAgent still, so conversations saved before this change keep validating.)
    startAgent: tool({
      description:
        "Offer to start an agent run for this brand (research = re-read the website and redraft the documents; seo = website audit; geo = AI-visibility check; scout = find post ideas; planner = turn the ideas the team shortlisted on the Content calendar into dated post slots, and does nothing without shortlisted ideas; the Brief writer and Creator that draft them are separate runs). The person sees a Start button and starts it themselves; nothing runs until they press it. Only when the person asks for it.",
      inputSchema: z.object({ agentKey: z.enum(RUNNABLE) }),
      execute: async ({ agentKey }) => {
        if (!(await can("agents.run"))) return { proposed: false, reason: "Your role can't run agents. Ask an owner or admin." };
        return { proposed: true, agentKey, note: "A Start button is shown to the person; the agent runs only if they press it." };
      },
    }),
  };
}
