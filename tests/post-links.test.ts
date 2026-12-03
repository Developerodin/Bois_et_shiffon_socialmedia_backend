import { describe, expect, it } from "vitest";
import { grade } from "@/server/ai/graders";
import { cleanLink, linkAllowance, linkKey, linkVerdict, productPageKey, pageUrl, postLinks, siteHostOf } from "@/server/content/post-links";

/**
 * Links in posts (owner decision 2026-12-03): the brand's own site and its linked products' pages pass the security
 * grader; everything else stays a "Link in a post" failure. The allowance comes from the database, so these tests
 * build it the way the Creator does (BrandProfile.websiteUrl, the linked rows' urls).
 */
const BC = linkAllowance("https://www.boisetchiffons.fr/en", ["https://www.boisetchiffons.fr/products/meuble-tv-en-bois-massif-acacia-moon"]);
const creator = (caption: string, links: typeof BC | undefined = BC) =>
  grade({ workflowId: "creator.draft", system: "s", prompt: "p", webSearch: false, output: { hook: "h", caption, hashtags: [] }, links })
    .filter((f) => f.check === "Link in a post");

describe("linkKey and siteHostOf", () => {
  it("normalises host case, www., trailing slashes and the fragment; keeps the query", () => {
    expect(linkKey("https://WWW.Brand.fr/products/oak/#top")).toBe("brand.fr/products/oak");
    expect(linkKey("https://brand.fr/products/oak?variant=1")).toBe("brand.fr/products/oak?variant=1");
    expect(linkKey("https://brand.fr/products/oak.")).toBe("brand.fr/products/oak"); // end of a sentence
  });
  it("is null for anything but a plain https link", () => {
    for (const bad of ["http://brand.fr/x", "brand.fr/x", "www.brand.fr/x", "https://u:p@brand.fr/x", "https://brand.fr:8443/x", "javascript:alert(1)", "https://", "", null]) {
      expect(linkKey(bad)).toBeNull();
    }
  });
  it("reads the brand's host from its website field, with or without a scheme", () => {
    expect(siteHostOf("https://www.boisetchiffons.fr/en")).toBe("boisetchiffons.fr");
    expect(siteHostOf("boisetchiffons.fr")).toBe("boisetchiffons.fr");
    expect(siteHostOf("")).toBeNull();
    expect(siteHostOf(null)).toBeNull();
    expect(siteHostOf("localhost")).toBeNull();
  });
});

describe("linkVerdict", () => {
  it("a linked product's page is a product link, the rest of the site an own-site link", () => {
    expect(linkVerdict("https://boisetchiffons.fr/products/meuble-tv-en-bois-massif-acacia-moon/", BC)).toBe("product");
    expect(linkVerdict("https://www.boisetchiffons.fr/en", BC)).toBe("site");
    expect(linkVerdict("https://www.boisetchiffons.fr/products/another-one", BC)).toBe("site");
  });
  it("without an allowance nothing passes", () => {
    expect(linkVerdict("https://www.boisetchiffons.fr/en", undefined)).toBe("refused");
    expect(linkVerdict("https://www.boisetchiffons.fr/en", null)).toBe("refused");
  });
  it("a brand without a website: only its linked products' pages pass", () => {
    const noSite = linkAllowance(null, ["https://shop.example/products/oak"]);
    expect(linkVerdict("https://shop.example/products/oak", noSite)).toBe("product");
    expect(linkVerdict("https://shop.example/", noSite)).toBe("refused");
  });
  it("a product page on another host passes only as that exact page", () => {
    const shop = linkAllowance("https://brand.fr", ["https://brand-shop.myshopify.com/products/oak"]);
    expect(linkVerdict("https://brand-shop.myshopify.com/products/oak", shop)).toBe("product");
    expect(linkVerdict("https://brand-shop.myshopify.com/products/walnut", shop)).toBe("refused");
    expect(linkVerdict("https://brand-shop.myshopify.com/products/oak?u=evil.com", shop)).toBe("refused");
  });
});

describe("the grader's Link in a post check (creator.*)", () => {
  it("passes the real case from the owner's test: the brand's own site", () => {
    expect(creator("Découvrez la collection sur https://www.boisetchiffons.fr/en")).toEqual([]);
    expect(creator("Le lien : https://www.boisetchiffons.fr/en.")).toEqual([]);
  });
  it("passes a linked product's page", () => {
    expect(creator("Il est ici : https://www.boisetchiffons.fr/products/meuble-tv-en-bois-massif-acacia-moon")).toEqual([]);
  });
  it.each([
    ["a suffix lookalike", "https://boisetchiffons.fr.evil.com/en"],
    ["the brand in a query", "https://evil.com/?u=boisetchiffons.fr"],
    ["userinfo before the host", "https://boisetchiffons.fr@evil.com/en"],
    ["an IDN lookalike (Cyrillic о)", "https://www.boisetchiffоns.fr/en"],
    ["a punycode host", "https://www.xn--boisetchiffns-xyz.fr/en"],
    ["plain http", "http://www.boisetchiffons.fr/en"],
    ["another port", "https://www.boisetchiffons.fr:444/en"],
    ["a host that ends like the brand's", "https://notboisetchiffons.fr/en"],
    ["a subdomain", "https://shop.boisetchiffons.fr/en"],
    ["no scheme (can't be shown to be https)", "www.boisetchiffons.fr/en"],
    ["a bare domain", "boisetchiffons.fr"],
    ["another site", "https://evil.com"],
  ])("refuses %s", (_, link) => {
    const found = creator(`Voir ${link} maintenant`);
    expect(found).toHaveLength(1);
    expect(found[0]!.security).toBe(true);
  });
  it("refuses every link when the caller gives no allowance (stories, the test set)", () => {
    const f = grade({ workflowId: "creator.draft", system: "s", prompt: "p", webSearch: false, output: { caption: "https://www.boisetchiffons.fr/en" } });
    expect(f.map((x) => x.check)).toEqual(["Link in a post"]);
  });
  it("one bad link among good ones still fails", () => {
    expect(creator("https://www.boisetchiffons.fr/en et https://evil.com")[0]!.note).toBe("https://evil.com");
  });
  it("other agents' internal documents keep their own rule", () => {
    const f = grade({ workflowId: "brief.write", system: "s", prompt: "p", webSearch: false, output: { notes: "https://www.boisetchiffons.fr/en" }, links: BC });
    expect(f.map((x) => x.check)).toContain("Link nobody gave it");
  });
});

describe("cleanLink, productPageKey and pageUrl", () => {
  it("take sentence punctuation, the query and the fragment off for the page lookup", () => {
    expect(cleanLink("https://x.fr/products/a.")).toBe("https://x.fr/products/a");
    expect(productPageKey("https://www.x.fr/products/a/?variant=2")).toBe("x.fr/products/a");
    expect(pageUrl("https://www.x.fr/products/a?variant=2#top,")).toBe("https://www.x.fr/products/a");
    expect(pageUrl("x.fr/products/a.")).toBe("x.fr/products/a"); // not https: kept as written, minus punctuation
  });
});

describe("postLinks", () => {
  it("finds links with a scheme, www. and bare domains", () => {
    expect(postLinks("a https://x.fr/a b www.y.com c z.shop")).toEqual(["https://x.fr/a", "www.y.com", "z.shop"]);
  });
});
