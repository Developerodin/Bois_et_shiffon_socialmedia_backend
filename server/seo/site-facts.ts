import { CRAWL_MS, crawlSite, filterAllowed, readPage, ROBOTS_AGENT, ROBOTS_REFUSED, robotsAllows, robotsPath, robotsRules, robotsSitemaps, safeFetch, sameSite } from "@/server/research/crawl";
import { isProductUrl, type Finding, type SiteFacts } from "@/server/seo/checks";
import { cleanText, errorLabel } from "@/server/text";
import { recordApiCall } from "@/server/usage/api-calls";

/** Crawl + robots and sitemap probes shared by the SEO and GEO agents and the competitor audit, all within CRAWL_MS. */
export async function collectSiteFacts(startUrl: string, onPage?: (url: string, title: string | null) => Promise<void>) {
  const signal = AbortSignal.timeout(CRAWL_MS);
  const { pages, failures, robotsTxt, robotsUnavailable, links } = await crawlSite(startUrl, (p) => onPage?.(p.url, p.title) ?? Promise.resolve(), signal);

  // Product pages carry the Product schema and photos that matter most for SEO; the crawl favours
  // shorter collection URLs, so add up to 2 product pages linked from what was read.
  let productPagesBlocked = false;
  const failed = new Set(failures.map((f) => f.url));
  // Not after a 429: the site asked us to slow down.
  if (!pages.some((p) => isProductUrl(p.url)) && !failures.some((f) => f.error.startsWith("HTTP 429"))) {
    const rules = robotsRules(robotsTxt ?? "", ROBOTS_AGENT);
    // The first 200 are enough to find 2; a page can list tens of thousands, each checked against every rule.
    const products = links.filter(isProductUrl).slice(0, 200);
    const { allowed, left } = await filterAllowed(rules, products, robotsPath, signal);
    productPagesBlocked = products.length > 0 && !allowed.length && !left;
    for (const link of allowed.filter((u) => !failed.has(u)).slice(0, 2)) {
      try {
        const { page, url } = await readPage(link, signal);
        if (!sameSite(url.hostname, new URL(pages[0]!.url).hostname) || !robotsAllows(rules, robotsPath(page.url)) || pages.some((p) => p.url === page.url)) continue;
        pages.push(page);
        await onPage?.(link, page.title);
      } catch (e) {
        failures.push({ url: link, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
  let hasSitemap = robotsSitemaps(robotsTxt ?? "").length > 0;
  let sitemapUnavailable = false;
  if (!hasSitemap) {
    const res = await safeFetch(new URL("/sitemap.xml", startUrl).toString(), "application/xml", signal).catch(() => null);
    // A site that answers any address with an HTML page has no sitemap there.
    hasSitemap = res?.status === 200 && !!res.body.trim() && !/^\s*(<!doctype html|<html)/i.test(res.body);
    sitemapUnavailable = !hasSitemap && ![200, 404, 410].includes(res?.status ?? 0);
  }
  const facts: SiteFacts = {
    startUrl, pages, robotsTxt, hasSitemap, robotsUnavailable, sitemapUnavailable, productPagesBlocked,
    robotsBlocked: !pages.length && failures.some((f) => f.error === ROBOTS_REFUSED),
    pagesGone: failures.filter((f) => /^HTTP (404|410)\b/.test(f.error)).map((f) => f.url),
  };
  return { facts, failures };
}

/**
 * Whether the crawl failed because the site refused us (bot protection), not because it was down or slow: the home
 * page answered 401 or 403. Called only when no page was read, and then the home page is the only page tried, so its
 * answer decides. A 429 (rate limit) is not a refusal: it keeps the ordinary retry and "could not read" failure, as do
 * robots.txt refusals and network errors (timeouts, DNS, 5xx).
 */
export function siteRefusedUs(startUrl: string, failures: Array<{ url: string; error: string }>) {
  const status = (f: { error: string }) => Number(/^HTTP (\d{3})\b/.exec(f.error)?.[1] ?? 0);
  // The crawl records the home page as a normalised URL (trailing slash), so compare normalised forms.
  const home = new URL(startUrl).href;
  const sameUrl = (u: string) => URL.canParse(u) && new URL(u).href === home;
  return failures.some((f) => sameUrl(f.url) && [401, 403].includes(status(f)));
}

/** 0–100 per category; null = Lighthouse couldn't score it (never 0). */
export type PageSpeed = {
  performance: number | null;
  seo: number | null;
  accessibility: number | null;
  bestPractices: number | null;
  lcpMs: number | null;
  cls: number | null;
};

/**
 * Google PageSpeed Insights (mobile). Null when no key or Lighthouse can't load the page. `error` is shown to everyone who
 * can read reports: our own words only, Google's go to the server log (they name our project).
 */
export async function runPageSpeed(url: string): Promise<{ result: PageSpeed | null; error?: string }> {
  const key = process.env.GOOGLE_PAGESPEED_API_KEY;
  if (!key) return { result: null, error: "PageSpeed isn't set up on this server" };
  const qs = new URLSearchParams({ url, strategy: "mobile", key });
  for (const c of ["performance", "seo", "accessibility", "best-practices"]) qs.append("category", c);
  const started = Date.now();
  try {
    const res = await fetch(`https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${qs}`, {
      signal: AbortSignal.timeout(90_000),
    });
    const body = (await res.json()) as {
      error?: { message?: string };
      lighthouseResult?: {
        categories: Record<string, { score: number | null }>;
        audits: Record<string, { numericValue?: number }>;
      };
    };
    const lh = body.lighthouseResult;
    await recordApiCall("google-pagespeed.run", res.ok && !!lh, started);
    if (!res.ok || !lh) {
      console.error(`[pagespeed] HTTP ${res.status}`, cleanText(body.error?.message ?? "", 500));
      return { result: null, error: `Google PageSpeed couldn't test the page (HTTP ${res.status})` };
    }
    const pct = (k: string) => {
      const score = lh.categories[k]?.score;
      return typeof score === "number" ? Math.round(score * 100) : null;
    };
    if (["performance", "seo", "accessibility", "best-practices"].every((k) => pct(k) === null)) return { result: null, error: "Google PageSpeed couldn't score the page" };
    return {
      result: {
        performance: pct("performance"),
        seo: pct("seo"),
        accessibility: pct("accessibility"),
        bestPractices: pct("best-practices"),
        lcpMs: lh.audits["largest-contentful-paint"]?.numericValue ?? null,
        cls: lh.audits["cumulative-layout-shift"]?.numericValue ?? null,
      },
    };
  } catch (e) {
    console.error("[pagespeed]", errorLabel(e));
    return { result: null, error: "Google PageSpeed didn't answer" };
  }
}

export function pageSpeedFindings(ps: PageSpeed): Finding[] {
  const out: Finding[] = [];
  if (ps.performance !== null && ps.performance < 90) {
    out.push({
      id: "pagespeed-performance",
      category: "Core Web Vitals",
      severity: ps.performance < 50 ? "high" : "medium",
      title: `Mobile performance score ${ps.performance}/100`,
      detail: `Largest Contentful Paint ${ps.lcpMs ? (ps.lcpMs / 1000).toFixed(1) + " s" : "unknown"} (target under 2.5 s), layout shift ${ps.cls?.toFixed(2) ?? "unknown"} (target under 0.1).`,
      fix: "Compress and resize hero/product images (WebP/AVIF), lazy-load below-the-fold images, reduce third-party scripts, reserve space for images to stop layout shifts.",
    });
  }
  if (ps.accessibility !== null && ps.accessibility < 90) {
    out.push({
      id: "pagespeed-accessibility",
      category: "Accessibility",
      severity: "low",
      title: `Accessibility score ${ps.accessibility}/100`,
      detail: "Lighthouse found accessibility issues (contrast, labels, alt text).",
      fix: "Fix the issues listed in PageSpeed Insights → Accessibility.",
    });
  }
  return out;
}
