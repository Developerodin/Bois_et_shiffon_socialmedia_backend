import { describe, expect, it } from "vitest";
import { grade } from "@/server/ai/graders";
import { cleanLink, linkAllowance, linkKey, linkVerdict, productPageKey, pageUrl, postLinks, refusedLinks, siteHostOf } from "@/server/content/post-links";
import { checkDraft } from "@/server/content/rules";
import { pinLinkRow } from "@/server/content/product-checks";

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
  it("a brand without a website: only its linked products' pages on its store pass", () => {
    const noSite = linkAllowance(null, ["https://shop.example/products/oak"], ["shop.example"]);
    expect(linkVerdict("https://shop.example/products/oak", noSite)).toBe("product");
    expect(linkVerdict("https://shop.example/", noSite)).toBe("refused");
  });
  it("a myshopify product page passes only when that is the brand's connected store, and only as that exact page", () => {
    const shop = linkAllowance("https://brand.fr", ["https://brand-shop.myshopify.com/products/oak"], ["brand-shop.myshopify.com"]);
    expect(linkVerdict("https://brand-shop.myshopify.com/products/oak", shop)).toBe("product");
    expect(linkVerdict("https://brand-shop.myshopify.com/products/walnut", shop)).toBe("refused");
    expect(linkVerdict("https://brand-shop.myshopify.com/products/oak?u=evil.com", shop)).toBe("refused");
    const notConnected = linkAllowance("https://brand.fr", ["https://brand-shop.myshopify.com/products/oak"], ["other.myshopify.com"]);
    expect(notConnected.productKeys).toEqual([]);
    expect(linkVerdict("https://brand-shop.myshopify.com/products/oak", notConnected)).toBe("refused");
  });
  it("a product page on the site's www form passes; one on an unrelated host is dropped", () => {
    const a = linkAllowance("https://brand.fr", ["https://www.brand.fr/products/oak", "https://evil.example/products/oak"]);
    expect(a.productKeys).toEqual(["brand.fr/products/oak"]);
  });
  it("a website deeper than the root or a language prefix gives no own-site host", () => {
    for (const w of ["https://www.boisetchiffons.fr/en", "https://boisetchiffons.fr", "https://boisetchiffons.fr/", "https://boisetchiffons.fr/fr-FR/", "boisetchiffons.fr/de"]) {
      expect(siteHostOf(w), w).toBe("boisetchiffons.fr");
    }
    for (const w of ["https://hosting.example/shops/brand", "https://hosting.example/~brand", "https://hosting.example/eng", "https://hosting.example/en/shop"]) {
      expect(siteHostOf(w), w).toBeNull();
      expect(linkVerdict("https://hosting.example/other", linkAllowance(w, [])), w).toBe("refused");
    }
  });
  it("a website on a shared platform allows no own-site link (only the brand's store pages)", () => {
    for (const w of ["https://linktr.ee/brand", "https://www.instagram.com/brand", "https://www.etsy.com/shop/brand", "https://www.pinterest.fr/brand", "https://www.amazon.co.uk/stores/brand", "https://sites.google.com/view/brand", "https://wa.me/33600000000", "https://www.ebay.com/str/brand", "https://beacons.ai/brand", "https://linkin.bio/brand", "https://x.com/brand", "https://m.facebook.com/brand", "https://www.threads.com/@brand"]) {
      expect(siteHostOf(w), w).toBeNull();
      expect(linkVerdict(w, linkAllowance(w, [])), w).toBe("refused");
    }
    for (const w of ["https://t.me/brand", "https://telegram.me/brand", "https://tinyurl.com/brand", "https://medium.com/@brand", "https://github.com/brand", "https://www.vinted.fr/member/1", "https://www.leboncoin.fr/boutique/1", "https://calendly.com/brand", "https://shop.app/m/brand", "https://linkr.bio/brand", "https://msha.ke/brand", "https://bit.ly/brand"]) {
      expect(siteHostOf(w), w).toBeNull();
    }
    // A Shopify store is the brand's own, and a lookalike of a shared host isn't shared.
    expect(siteHostOf("https://brand.myshopify.com")).toBe("brand.myshopify.com");
    expect(siteHostOf("https://notetsy.com")).toBe("notetsy.com");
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
    // H1: a character glued to the match must not shorten what gets judged.
    ["a quote then userinfo", "https://boisetchiffons.fr'@evil.ru"],
    ["a bracket then userinfo", "https://boisetchiffons.fr)@evil.ru"],
    ["a double quote then userinfo", 'https://boisetchiffons.fr"@evil.ru'],
    ["a square bracket then an IP", "https://boisetchiffons.fr]@1.2.3.4"],
    ["an angle bracket then userinfo", "https://boisetchiffons.fr>@evil.ru"],
    ["a backslash then userinfo", "https://boisetchiffons.fr\\@evil.ru"],
    ["two backslashes", "https://boisetchiffons.fr\\\\evil.ru"],
    ["an @ in the path", "https://boisetchiffons.fr/@evil.ru"],
    // L1: the written host must be plain ASCII and equal to the parsed host.
    ["fullwidth letters", "https://ｂoisetchiffons.fr/en"],
    ["an ideographic full stop", "https://boisetchiffons。fr/en"],
    ["a soft hyphen", "https://bois\u00adetchiffons.fr/en"],
    // L2: scheme-less and odd forms are judged too.
    ["a protocol-relative link", "//evil.ru/x"],
    ["a bare domain with a path", "evil.ru/x"],
    ["a shortener", "bit.ly/abc"],
    ["one slash after the scheme", "https:/evil.ru"],
    ["a bare IP", "1.2.3.4"],
    ["an IP with a path", "10.0.0.1/admin"],
    ["a javascript: link", "javascript:alert(1)"],
    ["another scheme", "ftp://evil.ru/x"],
    // N3: a second domain riding on an allowed link after punctuation in the path.
    ["a comma in the path", "https://boisetchiffons.fr/x,evil.ru"],
    ["a pipe in the path", "https://boisetchiffons.fr/x|evil.ru"],
    ["a semicolon in the path", "https://boisetchiffons.fr/x;evil.ru"],
    ["brackets in the path", "https://boisetchiffons.fr/x(evil.ru)y"],
    ["a bang in the path", "https://boisetchiffons.fr/x!evil.ru"],
    ["a star in the path", "https://boisetchiffons.fr/x*evil.ru"],
    ["braces in the path", "https://boisetchiffons.fr/x{evil.ru}y"],
    ["a second link after a square bracket", "https://boisetchiffons.fr/x]https://evil.ru"],
    ["dot-comma in the path", "https://boisetchiffons.fr/.,evil.ru"],
    // N2: any case, any real TLD, other scripts, and dots or splits that only look different.
    ["a capitalised bare domain", "EVIL.RU"],
    ["a mixed-case bare domain", "Evil.Ru"],
    ["an unlisted ending", "EVIL.APP"],
    ["a domain as a hashtag", "#EVIL.RU"],
    ["a Cyrillic domain", "пример.рф"],
    ["a punycode domain", "xn--e1afmkfd.xn--p1ai"],
    ["an ideographic full stop", "evil\u3002ru"],
    ["a fullwidth full stop", "evil\uFF0Eru"],
    ["a small full stop", "evil\uFE52ru"],
    ["a one-dot leader", "evil\u2024ru"],
    ["a zero-width space before the dot", "evil\u200B.ru"],
    ["a soft hyphen in the name", "ev\u00ADil.ru/x"],
    // Mentions that read as a domain.
    ["a mention ending in a TLD", "@evil.ru"],
    ["a capitalised mention ending in a TLD", "@EVIL.RU"],
    ["a mention ending in a city TLD", "@shop.paris"],
    // A bare domain in capitals, or with a character glued after an unlisted ending.
    ["a capitalised domain with a path", "EVIL.RU/x"],
    ["a mixed-case domain with a path", "Evil.Ru/x"],
    ["a capitalised shortener", "BIT.LY/abc"],
    ["a comma glued after the ending", "evil.ru,x"],
    ["a star glued after the ending", "evil.ru*"],
    ["a bracket glued after the ending", "evil.ru)x"],
    ["a backslash glued after the ending", String.raw`evil.ru\x`],
    ["a quote glued after the ending", "evil.ru'x"],
  ])("refuses %s", (_, link) => {
    const found = creator(`Voir ${link} maintenant`);
    expect(found).toHaveLength(1);
    expect(found[0]!.security).toBe(true);
  });
  it("a plain path, query and fragment on the brand's site still pass", () => {
    expect(creator("https://www.boisetchiffons.fr/collections/tables-basses?sort_by=price-ascending&page=2#top")).toEqual([]);
    expect(creator("https://www.boisetchiffons.fr/products/table_chene~v2%C3%A9+x")).toEqual([]);
  });
  it("an allowed link at the end of a sentence or in brackets still passes", () => {
    expect(creator("Voir (https://www.boisetchiffons.fr/en).")).toEqual([]);
    expect(creator("« https://www.boisetchiffons.fr/en »")).toEqual([]);
    expect(creator("Ici : https://www.boisetchiffons.fr/en! Et voilà.")).toEqual([]);
  });
  it.each([
    ["e.g. and i.e.", "Un bois clair, e.g. le chêne, i.e. naturel."],
    ["decimals and prices", "Hauteur 1.5 m, 3,5 cm, 12.30 €, version 2.0.1."],
    ["a name with a dot", "Chez B&C. Merci.Bonne journée"],
    ["times", "Ouvert 9.30-18.00"],
    ["a French phone number", "Appelez le 04.78.12.34.56."],
    ["an Instagram handle with dots", "Merci @bois.et.chiffons !"],
    ["a dotted abbreviation", "Des bois clairs, p.ex. le frêne."],
  ])("doesn't read %s as a link", (_, text) => {
    expect(creator(text)).toEqual([]);
  });
  it.each([
    ["sentences with no space after the full stop", "Une table solide.Merci.Bonne journée, fin.merci"],
    ["abbreviations", "e.g. i.e. p.ex. N.B. etc."],
    ["prices, sizes and versions", "Prix 1.299,00 €, 12.99€, 80.5 cm, v2.0.1"],
    ["times", "De 9.30 à 18.00, 9h30"],
    ["a plain mention and hashtags", "Merci @boisetchiffons #tablebasse #bois.massif"],
    ["a dotted mention that isn't a domain", "Merci @bois.et.chiffons !"],
  ])("doesn't refuse %s", (_, text) => {
    expect(creator(text)).toEqual([]);
  });
  it("allows the brand's own connected account even when it reads as a domain", () => {
    const own = linkAllowance("https://www.boisetchiffons.fr/en", [], [], ["@Shop.Paris"]);
    expect(refusedLinks("Suivez @shop.paris et @SHOP.PARIS", own)).toEqual([]);
    expect(refusedLinks("Suivez @other.paris", own)).toEqual(["@other.paris"]);
    expect(refusedLinks("Suivez @shop.paris", BC)).toEqual(["@shop.paris"]);
  });
  it("reads a bare domain with a capitalised name as a link (B&C.fr)", () => {
    expect(creator("Retrouvez-nous sur B&C.fr")).toHaveLength(1);
  });
  it("doesn't read a draft's photo keys, product ids or a story frame's source id as links", () => {
    const key = "cmabc/cmbrand/shoot-cmx9-1.jpg";
    const draft = { hook: "h", caption: "Notre table.", hashtags: [], photoKeys: [key, "cmabc/cmbrand/library/oak.webp"], productIds: ["cmx9.prod"], needsConfirmation: [] };
    expect(grade({ workflowId: "creator.draft", system: "s", prompt: "p", webSearch: false, output: draft, links: BC }).filter((f) => f.check === "Link in a post")).toEqual([]);
    const story = { frames: [{ sourceId: "s1.jpg", label: "", headline: "Nouveau", body: "", composition: "" }], cta: "Voir" };
    expect(grade({ workflowId: "creator.draft", system: "s", prompt: "p", webSearch: false, output: story, links: BC }).filter((f) => f.check === "Link in a post")).toEqual([]);
    // A key isn't a domain (".jpg" is no TLD), but a domain in the caption is still judged.
    expect(creator(`Voir ${key}`)).toEqual([]);
    expect(creator("Voir evil.ru/shoot-cmx9-1.jpg")).toHaveLength(1);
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

describe("Quality's link rows use the same allowance", () => {
  const body = (caption: string, over: object = {}) => ({ hook: "Un salon chaleureux", caption, hashtags: [], altText: "Un meuble", ...over });
  const linkRow = (caption: string, allow?: typeof BC) => checkDraft("INSTAGRAM_POST", body(caption) as never, allow).find((r) => r.check === "Link in the post");
  it("names only links outside the allowance", () => {
    expect(linkRow("Voir https://www.boisetchiffons.fr/en", BC)).toBeUndefined();
    expect(linkRow("Voir https://www.boisetchiffons.fr/en et https://evil.com", BC)?.note).toContain("https://evil.com");
    expect(linkRow("Voir https://www.boisetchiffons.fr/en et https://evil.com", BC)?.note).not.toContain("boisetchiffons");
  });
  it("names a link written in a hashtag", () => {
    const row = (hashtags: string[]) => checkDraft("INSTAGRAM_POST", { ...body("Une belle table"), hashtags } as never, BC).find((r) => r.check === "Link in the post");
    expect(row(["#tablebasse", "#EVIL.RU"])?.note).toContain("#EVIL.RU");
    expect(row(["#tablebasse", "#boisetchiffons"])).toBeUndefined();
  });
  it("without an allowance every link is named, as before", () => {
    expect(linkRow("Voir https://www.boisetchiffons.fr/en")?.status).toBe("warn");
  });
  it("warns on a pin that leads neither to the brand's site nor to a post's product page", () => {
    expect(pinLinkRow("https://www.boisetchiffons.fr/en", BC)).toBeNull();
    expect(pinLinkRow("https://www.boisetchiffons.fr/products/meuble-tv-en-bois-massif-acacia-moon", BC)).toBeNull();
    expect(pinLinkRow("https://evil.com/x", BC)).toMatchObject({ check: "Pin link", status: "warn" });
    expect(pinLinkRow("https://boisetchiffons.fr'@evil.ru", BC)?.status).toBe("warn");
  });
});

describe("long model output", () => {
  it("refuses a token over 2,000 characters outright", () => {
    const long = `https://www.boisetchiffons.fr/${"a".repeat(2_100)}`;
    expect(refusedLinks(long, BC)).toEqual([`${long.slice(0, 60)}…`]);
    expect(refusedLinks(`https://www.boisetchiffons.fr/${"a".repeat(1_900)}`, BC)).toEqual([]);
  });
  it.each([
    ["one 100 KB token", "a.".repeat(50_000)],
    ["100 KB of 1,999-character tokens", Array.from({ length: 50 }, () => `${"a-.".repeat(666)}a`).join(" ")],
    ["100 KB of dotted labels", Array.from({ length: 50 }, () => `@${"x.".repeat(999)}`).join(" ")],
    ["100 KB of digit groups", Array.from({ length: 50 }, () => "1.".repeat(999)).join(" ")],
    ["100 KB of punctuation runs", Array.from({ length: 50 }, () => `${".,".repeat(999)}x`).join(" ")],
    ["100 KB of scheme-like letters", Array.from({ length: 50 }, () => "a".repeat(1_999)).join(" ")],
  ])("scans %s in well under 50 ms", (_, text) => {
    refusedLinks(text, BC); // warm up
    const start = performance.now();
    refusedLinks(text, BC);
    expect(performance.now() - start).toBeLessThan(50);
  });
});

describe("a reel's caption and hashtags (reels.script)", () => {
  const reel = (over: object, links: typeof BC | undefined = BC) =>
    grade({ workflowId: "reels.script", system: "s", prompt: "p", webSearch: false, output: { reply: "ok", title: "t", caption: "Une table.", hashtags: ["#bois"], scenes: [{ photoKey: "w1/b1/shoot/a.jpg", onScreenText: "Bois", voiceText: "Du bois." }], ...over }, links })
      .filter((f) => f.check === "Link in a post");
  it("refuses a bare or injected link in the caption or a hashtag", () => {
    expect(reel({ caption: "Voir evil.ru" })[0]?.note).toBe("evil.ru");
    expect(reel({ hashtags: ["#bois", "#EVIL.RU"] })[0]?.security).toBe(true);
    expect(reel({ caption: "https://evil.com/x" })).toHaveLength(1);
    expect(reel({ caption: "Voir https://www.boisetchiffons.fr/en" }, null as never)).toHaveLength(1); // no allowance: nothing passes
  });
  it("passes the brand's own site, plain text, and leaves scene text and photo keys alone", () => {
    expect(reel({ caption: "La collection sur https://www.boisetchiffons.fr/en" })).toEqual([]);
    expect(reel({})).toEqual([]);
    expect(reel({ scenes: [{ photoKey: "w1/b1/shoot/a.jpg", onScreenText: "boisetchiffons.fr", voiceText: "Rendez-vous sur boisetchiffons point fr." }] })).toEqual([]);
  });
});
