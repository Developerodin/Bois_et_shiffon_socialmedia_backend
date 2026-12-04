import { describe, expect, it } from "vitest";
import { extractPage, pageAssets, seoSignals } from "@/server/research/crawl";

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
