import type { CrawledPage } from "@/server/research/crawl";
import { ROBOTS_AGENT, robotsAllows, robotsRules } from "@/server/research/crawl";
import { cleanText } from "@/server/text";
import { urlKey } from "@/shared";

/**
 * Deterministic SEO/GEO checks (no AI): same site in → same findings and score out.
 * Criteria adapted from claude-seo (seo-technical, seo-content, seo-schema, seo-geo; MIT, see NOTICE.md).
 * The AI step only prioritises and explains these; it never invents findings.
 */
export type Severity = "critical" | "high" | "medium" | "low";
export type Finding = {
  /**
   * Never rename one: tasks, cancellations and page history match on it. Prefixes with their own rules in
   * finding-tasks.ts and url-history.ts: content- (AI-worded), links-, pagespeed- and noindex.
   */
  id: string;
  category: string;
  severity: Severity;
  title: string;
  detail: string;
  urls?: string[];
  fix: string;
  /** Set by the AI step: why this matters for this brand. */
  why?: string;
};

/** Order findings as the AI prioritised them (unknown ids ignored, unlisted ones kept at the end). */
export function applyPriorities(findings: Finding[], priorities: { findingId: string; why: string }[]) {
  const byId = new Map(findings.map((f) => [f.id, f]));
  const ordered = priorities.flatMap((p) => {
    const f = byId.get(p.findingId);
    if (!f) return [];
    byId.delete(p.findingId);
    return [{ ...f, why: cleanText(p.why, 2_000) }];
  });
  return [...ordered, ...byId.values()];
}

const WEIGHT: Record<Severity, number> = { critical: 25, high: 10, medium: 5, low: 2 };

/** Worst first; equal ones keep their order. */
export const bySeverity = (findings: Finding[]) => [...findings].sort((a, b) => WEIGHT[b.severity] - WEIGHT[a.severity]);

/** The weighted average of the parts that were measured (null = not measured, never 0). */
export function weightedScore(parts: [value: number | null, weight: number][]) {
  const measured = parts.filter((p): p is [number, number] => p[0] !== null);
  const total = measured.reduce((sum, [, w]) => sum + w, 0);
  return total ? Math.round(measured.reduce((sum, [v, w]) => sum + v * w, 0) / total) : 0;
}

/** 100 minus severity-weighted penalties, floored at 0. */
export const scoreFindings = (findings: Finding[]) =>
  Math.max(0, 100 - findings.reduce((sum, f) => sum + WEIGHT[f.severity], 0));

export type SiteFacts = {
  startUrl: string;
  pages: CrawledPage[];
  robotsTxt: string | null;
  hasSitemap: boolean;
  /** robots.txt, or the sitemap, failed to answer: whether the site has one isn't known. */
  robotsUnavailable?: boolean;
  sitemapUnavailable?: boolean;
  /** robots.txt keeps our crawler off the home page, so nothing was read. */
  robotsBlocked?: boolean;
  /** Product pages were found but robots.txt keeps crawlers off them, so none was read. */
  productPagesBlocked?: boolean;
  /** Addresses that answered 404 or 410. */
  pagesGone?: string[];
};

const pagesWhere = (pages: CrawledPage[], pred: (p: CrawledPage) => boolean) =>
  pages.filter(pred).map((p) => p.url);

const typesOf = (p: CrawledPage) => p.seo?.jsonLdTypes ?? [];
export const isProductUrl = (u: string) => /\/(products?|produits?)\/[^/]/i.test(new URL(u).pathname);
const isCollectionUrl = (u: string) => /\/(collections?|categor(?:y|ies|ie)|product-category|categorie-produit)\/[^/]/i.test(new URL(u).pathname);
const isPrivateUrl = (u: string) => /\/(cart|panier|checkout|account|compte|mon-compte|login|connexion|search|recherche)\b/i.test(new URL(u).pathname);

const isNoindex = (p: CrawledPage) => (p.seo?.robots ?? "").split(",").some((rule) => /^(noindex|none)$/i.test(rule.trim()));
/** "/en/beds", "/en-gb" → "en"; "/us/beds" → "us", a country, which is why the page's own lang goes first. */
const localePrefix = (u: string) => /^\/([a-z]{2})(?:[-_][a-z]{2,4})?(?:\/|$)/i.exec(new URL(u).pathname)?.[1]?.toLowerCase();
const langOf = (p: CrawledPage) => p.seo?.lang?.split(/[-_]/)[0]?.toLowerCase() || localePrefix(p.url);

/** A noindex page that should clearly be in search: the home page, or a product or collection in the home page's language. */
function isMainNoindex(p: CrawledPage, home: CrawledPage) {
  if (!isNoindex(p)) return false;
  if (p === home) return true;
  const [lang, main] = [langOf(p), langOf(home)];
  const translation = !!lang && !!main && lang !== main;
  return !translation && !isPrivateUrl(p.url) && (isProductUrl(p.url) || isCollectionUrl(p.url) || typesOf(p).includes("Product"));
}

/**
 * Pages read whose on-page checks were left out although they matter: cut short, or a main page marked noindex by what
 * is probably a mistake. Their open on-page tasks stay open (finding-tasks.ts).
 */
export const skippedPages = (pages: CrawledPage[]) => pagesWhere(pages, (p) => !!p.truncated || isMainNoindex(p, pages[0]!));

/** Whether robots.txt keeps Google off the site: its home page, or everything else ("Disallow: /" with "Allow: /$"). */
function blocksGoogle(robotsTxt: string) {
  const rules = robotsRules(robotsTxt, "Googlebot");
  return !robotsAllows(rules, "/") || (!robotsAllows(rules, "/products/x") && !robotsAllows(rules, "/any-page"));
}

const BLOCKS_AUDIT = "robots.txt blocks this audit";
/** The ids of robotsBlockFinding's two findings. */
export const ROBOTS_BLOCKS = ["robots-blocks-all", "robots-blocks-audit"];
/** Only our own crawler is kept out. By title too: it was stored as robots-blocks-all before it had its own id. */
export const blocksAuditOnly = (f: { id: string; title: string }) => f.id === "robots-blocks-audit" || f.title === BLOCKS_AUDIT;

/** robots.txt blocks the site: for Google, or (when the audit itself was refused) at least for our own crawler. */
export function robotsBlockFinding(robotsTxt: string | null, auditRefused = false): Finding | null {
  if (robotsTxt !== null && blocksGoogle(robotsTxt)) {
    return { id: "robots-blocks-all", category: "Crawlability", severity: "critical", title: "robots.txt blocks search engines", detail: "Its rules tell Google not to crawl the site, so its pages can drop out of search.", fix: "Remove `Disallow: /` for `User-agent: *` and `User-agent: Googlebot` (keep blocks only for private paths like /cart)." };
  }
  if (!auditRefused) return null;
  return { id: "robots-blocks-audit", category: "Crawlability", severity: "critical", title: BLOCKS_AUDIT, detail: "Its rules keep our crawler off the home page, so nothing on the site could be checked.", fix: `Allow \`User-agent: ${ROBOTS_AGENT}\` in robots.txt so the site can be audited.` };
}

const ORGANIZATION_TYPES = ["Organization", "LocalBusiness", "Store", "OnlineStore", "OnlineBusiness", "Corporation", "FurnitureStore", "HomeGoodsStore", "ClothingStore"];

/** `skipped` collects the ids of site-wide checks that couldn't be made, so their open tasks aren't closed. */
export function seoChecks({ startUrl, pages, robotsTxt, hasSitemap, robotsUnavailable, sitemapUnavailable }: SiteFacts, skipped: string[] = []): Finding[] {
  const out: Finding[] = [];
  const add = (f: Finding) => out.push(f);
  const seo = (p: CrawledPage) => p.seo!;
  const home = pages[0];

  // The address that answered, not the one typed: http:// that redirects to https:// is fine.
  if (!(home?.url ?? startUrl).startsWith("https://")) {
    add({ id: "https", category: "Security", severity: "critical", title: "Site is not served over HTTPS", detail: "Browsers mark it as not secure and Google uses HTTPS as a ranking signal.", fix: "Install a TLS certificate and redirect all http:// traffic to https://." });
  }
  if (robotsUnavailable) {
    skipped.push("robots-missing", ...ROBOTS_BLOCKS);
  } else if (robotsTxt === null) {
    add({ id: "robots-missing", category: "Crawlability", severity: "low", title: "No robots.txt", detail: "Crawlers fall back to defaults; you can't point them to your sitemap.", fix: "Add /robots.txt with a Sitemap: line." });
  } else {
    const blocked = robotsBlockFinding(robotsTxt);
    if (blocked) add(blocked);
  }
  if (!hasSitemap && (robotsUnavailable || sitemapUnavailable)) skipped.push("sitemap-missing");
  else if (!hasSitemap) {
    add({ id: "sitemap-missing", category: "Crawlability", severity: "medium", title: "No XML sitemap found", detail: "Neither /sitemap.xml nor a Sitemap: line in robots.txt was found.", fix: "Publish /sitemap.xml listing every indexable page and reference it in robots.txt." });
  }

  const noindex = pagesWhere(pages, (p) => isMainNoindex(p, home!));
  if (noindex.length) add({ id: "noindex", category: "Indexability", severity: "high", title: "Pages marked noindex", detail: "These are main pages of the site, and they ask search engines not to show them.", urls: noindex, fix: "Remove `noindex` from these pages (the robots meta tag or the X-Robots-Tag header) so they can appear in search." });
  const otherNoindex = pagesWhere(pages, (p) => isNoindex(p) && !isMainNoindex(p, home!));
  if (otherNoindex.length) add({ id: "noindex-other", category: "Indexability", severity: "low", title: "Other pages marked noindex: check this is on purpose", detail: "Search engines don't show these pages. That is normal for a cart, account or search page, and sometimes chosen for a translation.", urls: otherNoindex, fix: "If a page should be in search, remove its `noindex`. If it was left out on purpose, cancel its task and it won't come back." });

  // A noindex page's title or description doesn't matter to search, and a page cut short may hold what looks missing.
  const all = pages;
  pages = all.filter((p) => !isNoindex(p) && !p.truncated);
  const withSeo = pages.filter((p) => p.seo);

  const noTitle = pagesWhere(pages, (p) => !p.title);
  if (noTitle.length) add({ id: "title-missing", category: "On-page", severity: "high", title: "Pages without a title", detail: "The title is the clickable headline in search results.", urls: noTitle, fix: "Give each page a unique, descriptive <title> (about 50–60 characters)." });
  const badTitle = pagesWhere(pages, (p) => !!p.title && (p.title.length > 60 || p.title.length < 15));
  if (badTitle.length) add({ id: "title-length", category: "On-page", severity: "low", title: "Titles too long or too short", detail: "Titles over ~60 characters get cut off; very short ones waste the space.", urls: badTitle, fix: "Aim for 15–60 characters, main keyword first, brand last." });

  // One product under two addresses with the same canonical is one page.
  const canonicalKey = (p: CrawledPage) => {
    const raw = p.seo?.canonical ?? "";
    return (URL.canParse(raw, p.url) && urlKey(new URL(raw, p.url).href)) || p.url;
  };
  const titles = new Map<string, CrawledPage[]>();
  for (const p of pages) if (p.title) titles.set(p.title, [...(titles.get(p.title) ?? []), p]);
  const dupTitles = [...titles.values()].filter((same) => new Set(same.map(canonicalKey)).size > 1).flat().map((p) => p.url);
  if (dupTitles.length) add({ id: "title-duplicate", category: "On-page", severity: "medium", title: "Duplicate page titles", detail: "Several pages share the same title, so search engines can't tell them apart.", urls: dupTitles, fix: "Make every title unique to its page's content." });

  const noDesc = pagesWhere(pages, (p) => !p.description);
  if (noDesc.length) add({ id: "description-missing", category: "On-page", severity: "medium", title: "Pages without a meta description", detail: "Search engines then pick a snippet themselves, often a poor one.", urls: noDesc, fix: "Write a 120–155 character description per page with a clear benefit and call to action." });

  const noH1 = pagesWhere(withSeo, (p) => seo(p).h1Count === 0);
  if (noH1.length) add({ id: "h1-missing", category: "On-page", severity: "medium", title: "Pages without an H1 heading", detail: "The H1 tells search engines and AI what the page is about.", urls: noH1, fix: "Add exactly one H1 per page describing its main topic." });
  const multiH1 = pagesWhere(withSeo, (p) => seo(p).h1Count > 1);
  if (multiH1.length) add({ id: "h1-multiple", category: "On-page", severity: "low", title: "Pages with several H1 headings", detail: "Multiple H1s blur the page's main topic.", urls: multiH1, fix: "Keep one H1; turn the others into H2s." });

  const noCanonical = pagesWhere(withSeo, (p) => !seo(p).canonical);
  if (noCanonical.length) add({ id: "canonical-missing", category: "Indexability", severity: "low", title: "Pages without a canonical tag", detail: "Without it, URL variants (filters, tracking parameters) can be indexed as duplicates.", urls: noCanonical, fix: "Add a self-referencing <link rel=\"canonical\"> in the server-rendered HTML." });

  const noLang = pagesWhere(withSeo, (p) => !seo(p).lang);
  if (noLang.length) add({ id: "lang-missing", category: "International", severity: "medium", title: "Language not declared", detail: "`<html lang>` is missing, so search engines must guess the page language.", urls: noLang, fix: "Set <html lang=\"fr\"> (or the page's language) on every page." });
  const hreflangNoDefault = pagesWhere(withSeo, (p) => seo(p).hreflang.length > 0 && !seo(p).hreflang.includes("x-default"));
  if (hreflangNoDefault.length) add({ id: "hreflang-xdefault", category: "International", severity: "low", title: "hreflang without x-default", detail: "Language alternates are declared but there's no fallback for other visitors.", urls: hreflangNoDefault, fix: "Add <link rel=\"alternate\" hreflang=\"x-default\"> pointing to the default version." });

  const noViewport = pagesWhere(withSeo, (p) => !seo(p).viewport);
  if (noViewport.length) add({ id: "viewport-missing", category: "Mobile", severity: "high", title: "Not set up for mobile", detail: "No viewport meta tag. Google indexes the mobile version of every site.", urls: noViewport, fix: "Add <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">." });

  const missingAlt = withSeo.reduce((n, p) => n + seo(p).imagesMissingAlt, 0);
  if (missingAlt > 0) add({ id: "img-alt", category: "Images", severity: missingAlt > 10 ? "medium" : "low", title: `${missingAlt} image(s) without alt text`, detail: "Alt text helps image search, accessibility and AI understanding of product photos.", urls: pagesWhere(withSeo, (p) => seo(p).imagesMissingAlt > 0), fix: "Describe each product image, e.g. \"Solid oak dining table, 6 seats, natural finish\"." });

  const thin = pagesWhere(withSeo, (p) => p !== home && seo(p).wordCount < 250);
  if (thin.length) add({ id: "thin-content", category: "Content", severity: "low", title: "Thin pages", detail: "These pages have under ~250 words of server-rendered text.", urls: thin, fix: "Add useful copy: materials, dimensions, care, delivery, FAQs." });

  const types = new Set(all.flatMap(typesOf));
  if (!ORGANIZATION_TYPES.some((t) => types.has(t))) {
    if (all.some((p) => p.truncated)) skipped.push("schema-org");
    else add({ id: "schema-org", category: "Structured data", severity: "medium", title: "No Organization structured data", detail: "Search engines and AI assistants use it to recognise the brand as an entity.", fix: "Add Organization JSON-LD (name, logo, url, sameAs links to social profiles)." });
  }
  if (!types.has("Product")) {
    // Only a product page read in full can show that the markup is missing.
    if (!all.some((p) => isProductUrl(p.url) && !p.truncated)) skipped.push("schema-product");
    else add({ id: "schema-product", category: "Structured data", severity: "medium", title: "No Product structured data on the pages read", detail: "Product markup enables price and availability in search results.", fix: "Add Product JSON-LD with name, image, offers (price, currency, availability) on product pages." });
  }
  const partProduct = withSeo.filter((p) => seo(p).productGaps?.length);
  if (partProduct.length) {
    const label: Record<string, string> = { offer: "an offer with price, currency and availability" };
    const gaps = [...new Set(partProduct.flatMap((p) => seo(p).productGaps!))].map((g) => label[g] ?? g);
    add({ id: "product-data-incomplete", category: "Structured data", severity: "medium", title: "Product structured data is incomplete", detail: `Without all of it, search results can't show price and availability. Missing on one or more of these pages: ${gaps.join("; ")}.`, urls: partProduct.map((p) => p.url), fix: "Complete the Product JSON-LD: name, image, and offers with price, priceCurrency and availability." });
  }
  const noCrumbs = pagesWhere(withSeo, (p) => isProductUrl(p.url) && !typesOf(p).includes("BreadcrumbList"));
  if (noCrumbs.length) add({ id: "breadcrumb-missing", category: "Structured data", severity: "low", title: "Product pages without breadcrumb data", detail: "Breadcrumb data lets search results show where a product sits in the shop instead of a bare address.", urls: noCrumbs, fix: "Add BreadcrumbList JSON-LD to product pages (home, collection, product)." });

  const noOg = pagesWhere(withSeo, (p) => !seo(p).ogImage);
  if (noOg.length) add({ id: "og-image", category: "Social", severity: "low", title: "No social preview image", detail: "Links shared on Facebook, Pinterest or WhatsApp show no image.", urls: noOg, fix: "Add <meta property=\"og:image\"> with a 1200×630 image per page." });

  return out;
}

/**
 * AI crawlers: "search" ones decide what AI search can find, "user" ones fetch a page because a person asked (and may
 * not follow robots.txt), "training" ones only collect training data.
 */
export const AI_CRAWLERS = [
  { ua: "OAI-SearchBot", owner: "OpenAI", purpose: "search" },
  { ua: "PerplexityBot", owner: "Perplexity", purpose: "search" },
  { ua: "Claude-SearchBot", owner: "Anthropic", purpose: "search" },
  { ua: "ChatGPT-User", owner: "OpenAI", purpose: "user" },
  { ua: "Claude-User", owner: "Anthropic", purpose: "user" },
  { ua: "GPTBot", owner: "OpenAI", purpose: "training" },
  { ua: "ClaudeBot", owner: "Anthropic", purpose: "training" },
  { ua: "Google-Extended", owner: "Google", purpose: "training" },
  { ua: "CCBot", owner: "Common Crawl", purpose: "training" },
] as const;

// The home page alone proves little: "Disallow: /" with "Allow: /$" opens only that.
const SHOP_PATHS = ["/", "/products/x"];

/** Whether each AI crawler may fetch the home page and product pages (its own group wins over `*`). */
export function aiCrawlerAccess(robotsTxt: string | null, paths: string[] = []) {
  return AI_CRAWLERS.map((c) => {
    const rules = robotsRules(robotsTxt ?? "", c.ua);
    return { ...c, allowed: [...SHOP_PATHS, ...paths].every((p) => robotsAllows(rules, p)) };
  });
}

/** aiCrawlerAccess for a site that was read, its product pages included; [] when robots.txt didn't answer. */
export const siteCrawlerAccess = ({ robotsTxt, robotsUnavailable, pages }: SiteFacts) =>
  robotsUnavailable ? [] : aiCrawlerAccess(robotsTxt, pages.filter((p) => isProductUrl(p.url)).map((p) => new URL(p.url).pathname));

/** `skipped`: as in seoChecks. Missing Organization markup is reported by the SEO audit only. */
export function geoTechnicalChecks(facts: SiteFacts, skipped: string[] = []): Finding[] {
  const out: Finding[] = [];
  const search = siteCrawlerAccess(facts).filter((a) => a.purpose === "search");
  const blocked = search.filter((a) => !a.allowed);
  if (facts.robotsUnavailable) skipped.push("ai-search-blocked", ...ROBOTS_BLOCKS);
  // Google can be blocked while we aren't: the SEO audit reports that, so its absence here says nothing.
  else if (robotsBlockFinding(facts.robotsTxt)) skipped.push("robots-blocks-all");
  if (blocked.length) {
    out.push({ id: "ai-search-blocked", category: "AI access", severity: blocked.length === search.length ? "critical" : "high", title: `AI search crawlers blocked: ${blocked.map((b) => b.ua).join(", ")}`, detail: "These bots build the search results that ChatGPT, Perplexity and Claude answer from. robots.txt keeps them off the home page or product pages, which keeps the brand out of those answers.", fix: "Allow these user-agents in robots.txt. You can still block training-only bots such as GPTBot, ClaudeBot or CCBot." });
  }
  const home = facts.pages[0];
  if (home?.truncated) skipped.push("js-rendered");
  else if (home?.seo && home.seo.wordCount < 120) {
    out.push({ id: "js-rendered", category: "AI access", severity: "high", title: "Homepage text may need JavaScript", detail: `Only ${home.seo.wordCount} words are in the server HTML. AI crawlers don't run JavaScript, so they may see an almost empty page.`, fix: "Render key content (headings, product names, descriptions) on the server." });
  }
  return out;
}
