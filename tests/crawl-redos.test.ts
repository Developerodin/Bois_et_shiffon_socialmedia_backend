import { describe, expect, it } from "vitest";
import { extractPage, filterAllowed, pageAssets, robotsAllows, seoSignals } from "@/server/research/crawl";
import { aiCrawlerAccess } from "@/server/seo/checks";
import { crawlableLinks } from "@/server/seo/site-crawl";

/**
 * M2: a hostile page of thousands of unclosed openings must parse in linear time. The lazy `[\s\S]*?` regexes these
 * replaced took about 0.5 s per regex at 200 KB and many seconds at 1 MB, blocking the API's event loop.
 */
const MB = 1_000_000;
const pages: [string, string][] = [
  ["<title", "<title>"],
  ["<svg", "<svg>"],
  ["<symbol", '<symbol id="logo">'],
  ["<script ld+json", '<script type="application/ld+json">'],
  ["<style", "<style>"],
  ["<script", "<script x"],
  ["< unclosed", "<a "],
].map(([label, unit]) => [label, unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB)]);
// An unclosed "@type" array, again and again, inside one JSON-LD block.
const ldOpen = "<script type=\"application/ld+json\">";
pages.push(["@type [ in JSON-LD", ldOpen + "\"@type\":[".repeat(Math.floor((MB - 40) / 9)) + "</script>"]);

/**
 * Per call. Linear parsing takes up to about 90 ms on the slowest page (@type [) on an idle machine, and has gone past
 * 100 ms when the machine is busy (a build running beside the tests). The quadratic regexes took seconds per call at
 * 1 MB (about 20 s for the @type [ page), so 1 s still fails any of them coming back, with room for a loaded machine.
 */
const LIMIT_MS = 1000;

describe("crawler parsing on 1 MB adversarial pages", () => {
  for (const [label, html] of pages) {
    it(`${label}: extractPage, seoSignals and pageAssets stay linear (under ${LIMIT_MS} ms each)`, () => {
      const base = new URL("https://example.com/");
      for (const run of [() => extractPage(html, base), () => seoSignals(html), () => pageAssets(html, base)]) {
        const started = performance.now();
        run();
        expect(performance.now() - started).toBeLessThan(LIMIT_MS);
      }
    });
  }

  it("still finds the title, JSON-LD types and an inline logo on a normal page", () => {
    const html = `<html><head><title> Shop &amp; Co </title><script type="application/ld+json">{"@type":"Organization"}</script></head>
      <body><svg style="display:none"><symbol id="logo-mark" viewBox="0 0 10 10"><path d="M0 0h10v10z"/></symbol></svg>
      <a href="/"><svg aria-label="logo"><use href="#logo-mark"/></svg></a><p>Hello world</p></body></html>`;
    const page = extractPage(html, new URL("https://shop.example/"));
    expect(page.title).toBe("Shop & Co");
    expect(page.seo.jsonLdTypes).toEqual(["Organization"]);
    expect(page.seo.wordCount).toBeGreaterThan(0);
  });
});

/** Best of three runs, so one pause of a busy machine doesn't count. */
const timed = (run: () => unknown) =>
  Math.min(...[0, 1, 2].map(() => {
    const started = performance.now();
    run();
    return performance.now() - started;
  }));
const base = new URL("https://example.com/");
const ld = (data: unknown) => `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
const times = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length));

/**
 * Growth, not exact time: four times the input may take about four times as long; quadratic parsing takes sixteen.
 * The floor (ms) keeps timer noise on fast inputs from counting as growth.
 */
describe("hostile input costs time in proportion to its size", () => {
  const inputs: [string, number, (n: number) => () => unknown][] = [
    ["--color repeated", 50_000, (n) => { const html = times("--color", n); return () => extractPage(html, base); }],
    ["a theme-like stylesheet address", 50_000, (n) => { const html = `<link rel=stylesheet href="/assets/${times("-base", n)}"><link rel=stylesheet href="/assets/x.css">`; return () => extractPage(html, base); }],
    ["<use repeated in SVGs", 24_000, (n) => { const html = `<svg>${times("<use ", n)}</svg>`.repeat(10); return () => extractPage(html, base); }],
    ["robots.txt: many agents, many rules", 2_000, (n) => { const txt = Array.from({ length: n }, (_, i) => `User-agent: a${i}\n`).join("") + times("Disallow: /x\n", 13 * Math.min(1000, n / 8)); return () => aiCrawlerAccess(txt); }],
    ["robots.txt: one agent repeated", 2_000, (n) => { const txt = "User-agent: a\n".repeat(n) + times("Disallow: /x\n", 13 * Math.min(1000, n / 8)); return () => aiCrawlerAccess(txt); }],
    ["tags with an unclosed quoted value", 200_000, (n) => { const html = times(`<meta content=">`, n); return () => extractPage(html, base); }],
    ["one tag with many > in its values", 200_000, (n) => { const html = `<meta ${times(`a=">" `, n)}>`; return () => extractPage(html, base); }],
    ["one tag that never ends", 200_000, (n) => { const html = `<meta ${times(` ="`, n)}`; return () => extractPage(html, base); }],
    ["products sharing one list of offers", 4_000, (n) => { const html = `<script type="application/ld+json">${JSON.stringify([{ "@id": "#o", offers: Array(n).fill({}) }, ...Array(n).fill({ "@type": "Product", offers: { "@id": "#o" } })])}</script>`; return () => extractPage(html, base); }],
    ["products sharing nested offers and price specifications by @id", 500, (n) => {
      const refs = (id: string) => Array(n).fill({ "@id": id });
      const nodes = Array.from({ length: n }, (_, i) => ({ "@id": `#o${i}`, offers: Array.from({ length: 50 }, (_, j) => ({ "@id": `#o${(i + j) % n}` })), priceSpecification: refs("#p").slice(0, 50) }));
      const html = ld([...nodes, { "@id": "#p", price: Array(50).fill(null) }, ...Array.from({ length: n }, (_, i) => ({ "@type": "Product", offers: Array.from({ length: 50 }, (_, j) => ({ "@id": `#o${(i * 7 + j) % n}` })) }))]);
      return () => extractPage(html, base);
    }],
    ["offers and price specifications that refer to themselves", 5_000, (n) => {
      const self = Array(n).fill({ "@id": "#o" });
      const html = ld([{ "@id": "#o", offers: self, priceSpecification: self }, ...Array(n).fill({ "@type": "Product", offers: { "@id": "#o" } })]);
      return () => extractPage(html, base);
    }],
    ["variants sharing their group's long lists of nulls", 10_000, (n) => {
      const nulls = Array(n).fill(null);
      const html = ld({ "@type": "ProductGroup", name: nulls, image: nulls, offers: nulls, hasVariant: Array(n).fill({ "@type": "Product" }) });
      return () => extractPage(html, base);
    }],
    ["robots.txt rules of 512 characters that nearly match, on long paths", 475, (n) => {
      const rules = { allow: [], disallow: Array.from({ length: 1000 }, (_, i) => `/${`*${"a".repeat(45)}`.repeat(10)}b${i}`), crawlDelay: null };
      return () => { for (let i = 0; i < 20; i++) robotsAllows(rules, `/${"a".repeat(n)}${i}`); };
    }],
    ["unclosed comments", 200_000, (n) => { const html = times("<!-- ", n); return () => extractPage(html, base); }],
  ];
  it.each(inputs)("%s", (_label, n, make) => {
    const small = timed(make(n));
    expect(timed(make(4 * n))).toBeLessThan(Math.max(60, small * 9));
  });
});

it("the link check takes at most 5,000 links from a page and counts the rest as left out", async () => {
  const page = (n: number) => Array.from({ length: n }, (_, i) => `<a href="/p${i}">x</a>`).join("");
  const links = async (n: number, disallow: string[] = []) => {
    const r = await crawlableLinks(page(n), base, "example.com", { allow: [], disallow, crawlDelay: null });
    return [r.links.length, r.left];
  };
  expect(await links(12_000)).toEqual([5_000, 7_000]);
  expect(await links(5_000)).toEqual([5_000, 0]);
  expect(await links(30, ["/p1"])).toEqual([19, 0]);
});

it("a long list checked against heavy rules gives other work a turn, and stops when the run does", async () => {
  const rules = { allow: [], disallow: Array.from({ length: 1000 }, (_, i) => `/${`*${"a".repeat(45)}`.repeat(10)}b${i}`), crawlDelay: null };
  const paths = Array.from({ length: 1_000 }, (_, i) => `/${"a".repeat(1_900)}${i}`);
  const stop = new AbortController();
  let turns = 0;
  const other = setInterval(() => ++turns === 3 && stop.abort(), 1);
  const { allowed, left } = await filterAllowed(rules, paths, (p) => p, stop.signal);
  clearInterval(other);
  expect(turns).toBeGreaterThanOrEqual(3);
  expect(left).toBeGreaterThan(0);
  expect(allowed.length + left).toBe(1_000);
});

it("a robots.txt rule costs no more for having 240 wildcards than for having 10", () => {
  const cost = (stars: number) => {
    const list = Array.from({ length: 1000 }, (_, i) => `/${"*a".repeat(stars)}*b${i}`);
    const rules = { allow: list, disallow: list, crawlDelay: null };
    return timed(() => { for (let i = 0; i < 100; i++) robotsAllows(rules, `/${"a".repeat(1_900)}${i}`); });
  };
  expect(cost(240)).toBeLessThan(Math.max(60, cost(9) * 3));
});
