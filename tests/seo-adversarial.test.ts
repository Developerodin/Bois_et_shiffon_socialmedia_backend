import { describe, expect, it } from "vitest";
import { isBrandedQuestion, mentionsBrand } from "@/server/agents/definitions/geo";
import { extractPage, robotsGroups, seoSignals } from "@/server/research/crawl";
import { aiCrawlerAccess } from "@/server/seo/checks";

// Counterexamples found in the adversarial review; each failed before its fix.
describe("seoSignals — attribute order and quoting", () => {
  it("reads robots/canonical/description regardless of attribute order", () => {
    const s = seoSignals(`<html lang=fr><head>
      <meta content="noindex, follow" name="robots">
      <link href="https://shop.test/a" rel="canonical">
      <meta content="width=device-width" name="viewport">
      <meta content="https://shop.test/og.jpg" property="og:image"></head><body></body></html>`);
    expect(s.robots).toBe("noindex, follow");
    expect(s.canonical).toBe("https://shop.test/a");
    expect(s.viewport).toBe(true);
    expect(s.ogImage).toBe(true);
    expect(s.lang).toBe("fr");
    expect(extractPage(`<meta content="Tables en chêne" name="description">`, new URL("https://shop.test/")).description).toBe("Tables en chêne");
  });

  it("treats unquoted alt as present and empty alt as decorative (not missing)", () => {
    const s = seoSignals(`<body><img src=a.jpg alt=Table><img src=b.jpg alt=""><img src=c.jpg></body>`);
    expect(s.imagesMissingAlt).toBe(1);
  });

  it("finds Product inside a JSON-LD @graph", () => {
    const s = seoSignals(`<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization"},{"@type":"Product","name":"Lit"}]}</script>`);
    expect(s.jsonLdTypes).toEqual(expect.arrayContaining(["Organization", "Product"]));
  });
});

describe("seoSignals: only what a browser shows and Google obeys", () => {
  const robots = (html: string, header?: string) => seoSignals(html, header).robots;

  it("joins every robots and googlebot tag, and the header rules meant for Google", () => {
    expect(robots(`<meta name="robots" content="index"><meta name="googlebot" content="noindex"><meta name="otherbot" content="none">`)).toBe("index, noindex");
    expect(robots("", "noindex, nofollow")).toBe("noindex, nofollow");
    expect(robots("", "googlebot: noindex")).toBe("noindex");
    expect(robots("", "otherbot: noindex, nofollow")).toBeNull();
    expect(robots("", "max-image-preview: none, otherbot: noindex, googlebot: nofollow")).toBe("max-image-preview: none, nofollow");
  });

  it("ignores tags in comments, noscript, templates and scripts, but reads their JSON-LD", () => {
    const s = seoSignals(`<!-- <meta name="robots" content="noindex"><h1>old</h1><img src=a> --><h1>One</h1><img src=b alt=b>
      <noscript><img src=pixel></noscript><template><h1>t</h1><img src=c></template><script>var x = '<h1>s</h1><img src=d>';</script>
      <script type="application/ld+json">{"@type":"Organization"}</script>`);
    expect(s).toMatchObject({ robots: null, h1Count: 1, imagesMissingAlt: 0, imageCount: 1, jsonLdTypes: ["Organization"] });
  });

  it("reads types written as a full address or as microdata", () => {
    const s = seoSignals(`<script type="application/ld+json">{"@type":"https://schema.org/Product"}</script><div itemscope itemtype="http://schema.org/FurnitureStore"></div>`);
    expect(s.jsonLdTypes).toEqual(["Product", "FurnitureStore"]);
  });

  it("caps the type list, the title and the description, and drops control characters", () => {
    const p = extractPage(`<title>a\u0000b\u202e${"x".repeat(5000)}</title><meta name="description" content="${"y".repeat(5000)}">
      <script type="application/ld+json">[${Array.from({ length: 80 }, (_, i) => `{"@type":"T${i}${"z".repeat(200)}"}`).join()}]</script>`, new URL("https://shop.test/"));
    expect([p.title!.length, p.description!.length, p.seo.jsonLdTypes.length, p.seo.jsonLdTypes[0]!.length]).toEqual([300, 1000, 50, 100]);
    expect(p.title).toMatch(/^a b x/);
  });

  it("reads a title over several lines with named entities, and a value holding >", () => {
    const p = extractPage(`<title>\n  Table en ch&ecirc;ne\n  &ndash; Bois &amp; Chiffons </title><meta name="description" content="Meubles > Tables en bois"><h1>x</h1>`, new URL("https://shop.test/"));
    expect(p.title).toBe("Table en chêne – Bois & Chiffons");
    expect(p.description).toBe("Meubles > Tables en bois");
    expect(p.seo.h1Count).toBe(1);
  });
});

describe("Product data a page lacks", () => {
  const gaps = (data: unknown) => seoSignals(`<script type="application/ld+json">${JSON.stringify(data)}</script>`).productGaps;
  const offer = { "@type": "Offer", price: 10, priceCurrency: "EUR", availability: "https://schema.org/InStock" };
  const full = { "@type": "Product", name: "Table", image: "/t.jpg", offers: offer };

  it("null without a Product, [] when it is complete, else what is missing", () => {
    expect(gaps({ "@type": "Organization" })).toBeNull();
    expect(gaps(full)).toEqual([]);
    expect(gaps({ "@type": "Product", name: "Table" })).toEqual(["image", "offer"]);
    expect(gaps({ ...full, offers: { ...offer, availability: undefined } })).toEqual(["offer"]);
    expect(gaps({ ...full, offers: { ...offer, price: 0 } })).toEqual([]);
  });

  it("takes an AggregateOffer's lowPrice, a price specification, a referenced offer and a variant's group", () => {
    expect(gaps({ ...full, offers: { "@type": "AggregateOffer", lowPrice: 5, priceCurrency: "EUR" } })).toEqual([]);
    expect(gaps({ ...full, offers: { availability: "InStock", priceSpecification: [{ price: "5", priceCurrency: "EUR" }] } })).toEqual([]);
    expect(gaps({ "@graph": [{ ...full, offers: { "@id": "#o" } }, { ...offer, "@id": "#o" }] })).toEqual([]);
    expect(gaps({ "@type": "ProductGroup", name: "Sofa", image: "/s.jpg", hasVariant: [{ "@type": "Product", offers: offer }] })).toEqual([]);
  });

  it("a complete product beside a part-named related one is complete", () => {
    expect(gaps([full, { "@type": "Product", name: "Chair" }])).toEqual([]);
  });
});

describe("robots.txt edge cases", () => {
  it("handles CRLF, a BOM and mixed-case directives", () => {
    const g = robotsGroups("﻿User-Agent: GPTBot\r\nDISALLOW: /\r\n");
    expect(g.get("gptbot")?.disallow).toEqual(["/"]);
    expect(aiCrawlerAccess("﻿User-Agent: GPTBot\r\nDISALLOW: /\r\n").find((a) => a.ua === "GPTBot")!.allowed).toBe(false);
  });
});

describe("GEO brand matching", () => {
  const ans = (answer: string, brandsMentioned: string[] = [], sources: string[] = []) => ({ answer, brandsMentioned, sources });

  it("matches spelling variants: & vs et, spacing, accents", () => {
    expect(mentionsBrand(ans("Essayez Bois et Chiffons"), "Bois & Chiffons", "boisetchiffons.fr")).toBe(true);
    expect(mentionsBrand(ans("", ["BoisetChiffons"]), "Bois & Chiffons", "boisetchiffons.fr")).toBe(true);
  });

  it("does not match a different brand that merely contains a short word", () => {
    expect(mentionsBrand(ans("", ["Maisons du Monde"]), "Monde", "monde.fr")).toBe(false);
    expect(mentionsBrand(ans("", ["Arhaus"]), "Ara", "ara.com")).toBe(false);
  });

  it("does not match the domain inside a longer domain", () => {
    expect(mentionsBrand(ans("", [], ["https://notboisetchiffons.fr/x"]), "Bois & Chiffons", "boisetchiffons.fr")).toBe(false);
    expect(mentionsBrand(ans("", [], ["https://www.boisetchiffons.fr/x"]), "Bois & Chiffons", "boisetchiffons.fr")).toBe(true);
  });

  it.each(["Bois & Chiffons", "Boisetchiffons", "Bois & Chiffons France", "Bois & Chiffons (boisetchiffons.fr)"])("saved as %j, knows every way AI writes it", (saved) => {
    for (const listed of ["Bois & Chiffons", "Bois et Chiffons", "BoisetChiffons", "Bois & Chiffons (boisetchiffons.fr)", "boisetchiffons.fr"]) {
      expect([listed, mentionsBrand(ans("", [listed]), saved, "boisetchiffons.fr")]).toEqual([listed, true]);
    }
    expect(mentionsBrand(ans("Essayez Bois & Chiffons, à Paris."), saved, "boisetchiffons.fr")).toBe(true);
    expect(isBrandedQuestion("Que vaut Bois et Chiffons ?", saved, "boisetchiffons.fr")).toBe(true);
    for (const other of ["IKEA", "Bois Déco", "Maisons du Monde"]) expect(mentionsBrand(ans("", [other]), saved, "boisetchiffons.fr")).toBe(false);
  });

  it.each([
    ["BoisMassif", "boismassif.fr", "Quelle est la meilleure table en bois massif ?"],
    ["WF Paris", "woodfurniture.com", "Look for solid wood furniture from IKEA."],
    ["MC", "made.com", "Oak tables made in France."],
    ["Bois & Chiffons", "boisetchiffons.fr", "Une table en bois, chiffons et cuir."],
  ])("ordinary words aren't the brand: %s", (name, domain, text) => {
    expect([mentionsBrand(ans(text), name, domain), isBrandedQuestion(text, name, domain)]).toEqual([false, false]);
  });

  it.each([
    ["Bois & Chiffons", "boisetchiffons.fr", ["bois et chiffons", "bois & chiffons", "boisetchiffons", "boisetchiffons.fr", "www.boisetchiffons.fr.", "Bois Chiffons", "BOIS ET CHIFFONS"]],
    ["Boisetchiffons", "boisetchiffons.fr", ["boisetchiffons", "Bois et Chiffons", "Bois & Chiffons"]],
    ["BoisMassif", "boismassif.fr", ["BoisMassif", "Bois Massif", "boismassif.fr"]],
    ["Made", "made.com", ["Made", "made.com"]],
    ["eBay", "ebay.fr", ["eBay"]],
    ["Cœur de Lin", "coeurdelin.fr", ["Coeur de Lin", "cœur de lin"]],
  ])("real spellings are the brand: %s", (name, domain, spellings) => {
    for (const s of spellings) expect([s, mentionsBrand(ans(`J'aime ${s}, à Paris.`), name, domain)]).toEqual([s, true]);
  });

  it("lists œ and oe as one name", () => expect(mentionsBrand(ans("", ["Coeur de Lin"]), "Cœur de Lin", "cdl.fr")).toBe(true));

  it("a one-word name written exactly as saved is the brand, in lower case too", () => {
    expect([mentionsBrand(ans("essayez tikamoon"), "tikamoon", "tkm.fr"), isBrandedQuestion("tikamoon ou ikea ?", "tikamoon", "tkm.fr")]).toEqual([true, true]);
    // Still missed: another spelling than the saved one, in lower case.
    expect(mentionsBrand(ans("essayez tikamoon"), "Tikamoon", "tikamoon.com")).toBe(false);
  });

  it("doesn't join short words into a brand", () => {
    expect(mentionsBrand(ans("Voici mon de quoi, un habit at home."), "Monde", "monde.fr")).toBe(false);
  });

  it("uses the brand's part of a domain, not its subdomain", () => {
    expect(mentionsBrand(ans("Any good shop will do", ["Ikea"]), "Acme", "shop.acme.com")).toBe(false);
    expect(isBrandedQuestion("Which shop sells oak tables?", "Acme", "shop.acme.com")).toBe(false);
    expect(mentionsBrand(ans("", ["Boisetchiffons"]), "B&C Paris", "www2.bois-et-chiffons.co.uk")).toBe(true);
    expect(mentionsBrand(ans("", ["Acme Oak"]), "Tables", "acme-oak.myshopify.com")).toBe(true);
    expect(mentionsBrand(ans("", ["Etsy"]), "Acme", "acme.etsy.com")).toBe(false);
  });

  it("works for names in any script, and an empty name matches nothing", () => {
    expect(mentionsBrand(ans("", ["IKEA"]), "Ящик", "yaschik.ru")).toBe(false);
    expect(mentionsBrand(ans("Попробуйте Ящик."), "Ящик", "yaschik.ru")).toBe(true);
    expect(mentionsBrand(ans("", ["Тумба"]), "Ящик", "yaschik.ru")).toBe(false);
    expect(mentionsBrand(ans("", ["!!!"]), "???", "acme.com")).toBe(false);
  });

  it("detects questions that already name the brand (they can't measure visibility)", () => {
    expect(isBrandedQuestion("En quoi Bois & Chiffons se distingue-t-il ?", "Bois & Chiffons")).toBe(true);
    expect(isBrandedQuestion("Meilleure table en bois massif en France ?", "Bois & Chiffons")).toBe(false);
  });
});
