import { describe, expect, it } from "vitest";
import { extractPage, robotsGroups } from "@/server/research/crawl";
import { aiCrawlerAccess, bySeverity, geoTechnicalChecks, robotsBlockFinding, scoreFindings, seoChecks, skippedPages, weightedScore, type SiteFacts } from "@/server/seo/checks";

const page = (url: string, html: string) => {
  const p = extractPage(html, new URL(url));
  return { url, title: p.title, description: p.description, text: p.text, seo: p.seo };
};

const GOOD = `<html lang="fr"><head><title>Table en chêne massif | Bois & Chiffons</title>
<meta name="description" content="Table en chêne massif fabriquée en France, livrée chez vous.">
<meta name="viewport" content="width=device-width"><link rel="canonical" href="https://shop.test/table">
<meta property="og:image" content="https://shop.test/t.jpg">
<script type="application/ld+json">{"@context":"https://schema.org","@type":["Organization","Store"]}</script>
<script type="application/ld+json">{"@type":"Product","name":"Table","image":"/t.jpg","offers":{"@type":"AggregateOffer","lowPrice":10,"priceCurrency":"EUR"}}</script></head>
<body><h1>Table</h1><img src="a.jpg" alt="Table en chêne">${"mot ".repeat(300)}</body></html>`;

describe("robots groups", () => {
  it("shares rules across consecutive user-agents and falls back to *", () => {
    const g = robotsGroups("User-agent: GPTBot\nUser-agent: CCBot\nDisallow: /\n\nUser-agent: *\nDisallow: /cart\n");
    expect(g.get("gptbot")?.disallow).toEqual(["/"]);
    expect(g.get("ccbot")?.disallow).toEqual(["/"]);
    const access = aiCrawlerAccess("User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /cart\n");
    expect(access.find((a) => a.ua === "GPTBot")!.allowed).toBe(false);
    expect(access.find((a) => a.ua === "OAI-SearchBot")!.allowed).toBe(true);
  });
});

describe("SEO checks", () => {
  it("a well-built page has no findings and scores 100", () => {
    const f = seoChecks({ startUrl: "https://shop.test/", pages: [page("https://shop.test/", GOOD)], robotsTxt: "User-agent: *\nDisallow: /cart", hasSitemap: true });
    expect(f).toEqual([]);
    expect(scoreFindings(f)).toBe(100);
  });

  it("flags blocked crawling, missing basics and lowers the score", () => {
    const f = seoChecks({ startUrl: "http://shop.test/", pages: [page("http://shop.test/", "<html><body><img src=x></body></html>")], robotsTxt: "User-agent: *\nDisallow: /", hasSitemap: false });
    const ids = f.map((x) => x.id);
    expect(ids).toEqual(expect.arrayContaining(["https", "robots-blocks-all", "sitemap-missing", "title-missing", "description-missing", "h1-missing", "viewport-missing", "img-alt"]));
    expect(scoreFindings(f)).toBe(0);
  });

  it("GEO flags blocked AI search bots and JS-only homepages", () => {
    const f = geoTechnicalChecks({ startUrl: "https://shop.test/", pages: [page("https://shop.test/", "<html><body><div id=root></div></body></html>")], robotsTxt: "User-agent: PerplexityBot\nDisallow: /", hasSitemap: true });
    expect(f.map((x) => x.id)).toEqual(expect.arrayContaining(["ai-search-blocked", "js-rendered"]));
  });
});

const facts = (o: Partial<SiteFacts> = {}): SiteFacts => ({ startUrl: "https://shop.test/", pages: [page("https://shop.test/", GOOD)], robotsTxt: "User-agent: *\nDisallow: /cart", hasSitemap: true, ...o });
const ids = (o: Partial<SiteFacts>, skipped?: string[]) => seoChecks(facts(o), skipped).map((f) => f.id);

describe("robots.txt against shop pages", () => {
  const blocked = (txt: string) => aiCrawlerAccess(txt).filter((c) => !c.allowed).length;

  it.each([
    ["Disallow: /*", 9],
    ["Disallow: /\nAllow: /", 0],
    ["Disallow: /\nAllow: /$", 9],
    ["Disallow: /products/\nDisallow: /collections/", 9],
    ["Disallow: /collections/", 0],
    ["Disallow: /cart", 0],
  ])("%j blocks %i of 9 AI crawlers", (rules, n) => expect(blocked(`User-agent: *\n${rules}`)).toBe(n));

  it("Google's own group decides whether search engines are blocked", () => {
    expect(ids({ robotsTxt: "User-agent: *\nDisallow: /\n\nUser-agent: Googlebot\nAllow: /" })).toEqual([]);
    expect(ids({ robotsTxt: "User-agent: Googlebot\nDisallow: /" })).toEqual(["robots-blocks-all"]);
    expect(ids({ robotsTxt: "User-agent: *\nDisallow: /\nAllow: /$" })).toEqual(["robots-blocks-all"]);
    expect(ids({ robotsTxt: "User-agent: *\nDisallow: /products/" })).toEqual([]);
    expect(robotsBlockFinding("User-agent: BrandpilotResearchBot\nDisallow: /", true)).toMatchObject({ id: "robots-blocks-audit", severity: "critical", title: "robots.txt blocks this audit", detail: expect.not.stringContaining("Google") });
  });

  it("blocked AI search crawlers: critical when all are, high when some are; training and user fetchers don't count", () => {
    const geo = (robotsTxt: string) => geoTechnicalChecks(facts({ robotsTxt })).map((f) => [f.id, f.severity]);
    expect(geo("User-agent: *\nDisallow: /")).toEqual([["ai-search-blocked", "critical"]]);
    expect(geo("User-agent: Claude-SearchBot\nDisallow: /")).toEqual([["ai-search-blocked", "high"]]);
    expect(geo("User-agent: ClaudeBot\nUser-agent: ChatGPT-User\nUser-agent: Claude-User\nDisallow: /")).toEqual([]);
  });

  it("a product page read that a crawler may not fetch counts as blocked", () => {
    const pages = [page("https://shop.test/", GOOD), page("https://shop.test/produit/table", GOOD)];
    expect(geoTechnicalChecks(facts({ pages, robotsTxt: "User-agent: OAI-SearchBot\nDisallow: /produit/" })).map((f) => f.id)).toEqual(["ai-search-blocked"]);
  });
});

describe("checks that couldn't be made are skipped, not failed", () => {
  it("robots.txt or the sitemap not answering", () => {
    const skipped: string[] = [];
    expect(ids({ robotsTxt: null, robotsUnavailable: true, hasSitemap: false }, skipped)).toEqual([]);
    expect(skipped).toEqual(["robots-missing", "robots-blocks-all", "robots-blocks-audit", "sitemap-missing"]);
    const geo: string[] = [];
    expect(geoTechnicalChecks(facts({ robotsTxt: null, robotsUnavailable: true }), geo)).toEqual([]);
    // Google is blocked but we aren't: SEO reports it, so GEO not listing it doesn't mean it's gone.
    const google: string[] = [];
    geoTechnicalChecks(facts({ robotsTxt: "User-agent: Googlebot\nDisallow: /" }), google);
    expect(google).toEqual(["robots-blocks-all"]);
    expect(geo).toEqual(["ai-search-blocked", "robots-blocks-all", "robots-blocks-audit"]);
    expect(ids({ hasSitemap: false, sitemapUnavailable: true })).toEqual([]);
    expect(ids({ hasSitemap: false })).toEqual(["sitemap-missing"]);
  });

  it("Product markup with no product page read", () => {
    const bare = GOOD.replace(/<script type="application\/ld\+json">\{"@type":"Product".*?<\/script>/, "");
    const skipped: string[] = [];
    expect(ids({ pages: [page("https://shop.test/", bare)] }, skipped)).toEqual([]);
    expect(skipped).toEqual(["schema-product"]);
    const product = page("https://shop.test/products/a", bare.replace("Table en chêne massif", "Autre table en bois").replace("https://shop.test/table", "/products/a"));
    expect(ids({ pages: [page("https://shop.test/", bare), product] })).toEqual(["schema-product", "breadcrumb-missing"]);
  });

  it("a page cut short", () => {
    const cut = { ...page("https://shop.test/", "<title>x</title>"), truncated: true as const };
    const skipped: string[] = [];
    expect(ids({ pages: [cut] }, skipped)).toEqual([]);
    expect(skipped).toEqual(["schema-org", "schema-product"]);
    expect(skippedPages([cut])).toEqual(["https://shop.test/"]);
  });
});

describe("noindex", () => {
  const hidden = (url: string, lang = "fr", robots = "noindex") => page(url, `<html lang="${lang}"><head><meta name="robots" content="${robots}"></head><body></body></html>`);
  const home = page("https://shop.test/", GOOD);
  const found = (...pages: ReturnType<typeof page>[]) => seoChecks(facts({ pages: [home, ...pages] })).map((f) => [f.id, f.severity, f.urls]);

  it("high for a main page, low for translations, the cart and other pages, and nothing else about any of them", () => {
    expect(found(
      hidden("https://shop.test/collections/lits"), hidden("https://shop.test/en/collections/beds", "en"), hidden("https://shop.test/en/products/bed", ""),
      hidden("https://shop.test/collections/beds-uk", "en"), hidden("https://shop.test/cart"), hidden("https://shop.test/pages/a"),
    )).toEqual([
      ["noindex", "high", ["https://shop.test/collections/lits"]],
      ["noindex-other", "low", ["https://shop.test/en/collections/beds", "https://shop.test/en/products/bed", "https://shop.test/collections/beds-uk", "https://shop.test/cart", "https://shop.test/pages/a"]],
    ]);
  });

  it("a country prefix or an unknown home language doesn't make a page a translation", () => {
    const at = (home: string, p: ReturnType<typeof page>) => seoChecks(facts({ pages: [page("https://shop.test/", GOOD.replace('lang="fr"', home)), p] })).map((f) => f.id).filter((id) => id.startsWith("noindex"));
    expect(at('lang="en"', hidden("https://shop.test/us/products/a", "en-US"))).toEqual(["noindex"]);
    expect(at("", hidden("https://shop.test/fr/products/a", "fr"))).toEqual(["noindex"]);
    expect(at('lang="fr"', hidden("https://shop.test/en/products/a", "en"))).toEqual(["noindex-other"]);
  });

  it("the low one says cancelling its task is what keeps it away", () => {
    expect(seoChecks(facts({ pages: [home, hidden("https://shop.test/cart")] }))[0]!.fix).toMatch(/cancel its task/);
  });

  it("reads none and a list, but not max-image-preview: none", () => {
    expect(found(hidden("https://shop.test/products/a", "fr", "follow, NONE")).map(([id]) => id)).toEqual(["noindex"]);
    expect(found(hidden("https://shop.test/products/a", "fr", "max-image-preview: none")).map(([id]) => id)).not.toContain("noindex");
  });

  it("keeps the on-page tasks of a main page only", () => {
    expect(skippedPages([home, hidden("https://shop.test/products/a"), hidden("https://shop.test/cart")])).toEqual(["https://shop.test/products/a"]);
  });
});

describe("other checks", () => {
  it("https is judged by the address that answered", () => {
    expect(ids({ startUrl: "http://shop.test" })).toEqual([]);
    expect(ids({ pages: [page("http://shop.test/", GOOD)] })).toEqual(["https"]);
  });

  it("one product under two addresses isn't a duplicate title", () => {
    const at = (url: string, canonical = "/table") => page(url, GOOD.replace("https://shop.test/table", canonical));
    expect(ids({ pages: [at("https://shop.test/a"), at("https://shop.test/b")] })).toEqual([]);
    expect(ids({ pages: [at("https://shop.test/a", "/a"), at("https://shop.test/b", "/b")] })).toEqual(["title-duplicate"]);
  });

  it("incomplete product data names what is missing", () => {
    const html = GOOD.replace('"image":"/t.jpg",', "");
    const [f] = seoChecks(facts({ pages: [page("https://shop.test/", html)] }));
    expect(f).toMatchObject({ id: "product-data-incomplete", severity: "medium", urls: ["https://shop.test/"] });
    expect(f!.detail).toMatch(/pages: image\.$/);
  });

  it("the score is made of the measured parts, and findings sort worst first", () => {
    expect(weightedScore([[null, 0.4], [50, 0.3], [100, 0.3]])).toBe(75);
    expect(weightedScore([[0, 0.4], [50, 0.3], [100, 0.3]])).toBe(45);
    const f = (id: string, severity: "low" | "high" | "critical") => ({ id, severity, category: "c", title: "t", detail: "d", fix: "f" });
    expect(bySeverity([f("a", "low"), f("b", "high"), f("c", "critical"), f("d", "high")]).map((x) => x.id)).toEqual(["c", "b", "d", "a"]);
  });
});
