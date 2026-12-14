import { describe, expect, it } from "vitest";
import { brandHostsOf, candidateKeys, matchProducts, urlItemKey, type CandidateRow, type MatchKey } from "@/server/data/ad-products-match";

/** The pure match rules: Shopify channel ids, bare digits, SKUs by tier, product page handles. */
let n = 0;
const row = (source: CandidateRow["source"], o: Partial<CandidateRow> = {}): CandidateRow => ({ id: `p${++n}`, source, externalId: null, sku: null, url: null, ...o });
const shop = (key: string): MatchKey => ({ source: "SHOPPING", itemKey: key });
const page = (key: string): MatchKey => ({ source: "URL", itemKey: key });
const one = (key: MatchKey, rows: CandidateRow[]) => matchProducts([key], rows).matches.get(`${key.source}\u0000${key.itemKey}`) ?? null;
const H = "https://bois-chiffons.example";

describe("rule 1: Shopify channel ids", () => {
  it("match a SHOPIFY variant gid and a WEBSITE numeric id", () => {
    const gid = row("SHOPIFY", { externalId: "gid://shopify/ProductVariant/2001" });
    expect(one(shop("shopify_fr_1001_2001"), [gid])).toBe(gid.id);
    const web = row("WEBSITE", { externalId: "2001" });
    expect(one(shop("shopify_fr_1001_2001"), [web])).toBe(web.id);
  });

  it("with no variant row are unmatched: the channel id is never tried as a SKU", () => {
    expect(one(shop("shopify_fr_1001_2001"), [row("SHOPIFY", { sku: "shopify_fr_1001_2001", externalId: "gid://shopify/ProductVariant/9" })])).toBeNull();
  });

  it("an IMPORT or MANUAL row whose externalId happens to equal the variant id is not matched by the variant rule", () => {
    expect(one(shop("shopify_fr_1001_2001"), [row("IMPORT", { externalId: "2001" }), row("MANUAL", { externalId: "2001" })])).toBeNull();
    expect(one(shop("88001234"), [row("IMPORT", { externalId: "88001234" })])).toBeNull();
  });
});

describe("rule 2: bare digits", () => {
  it("a numeric key that is a variant id takes the variant, even when another row has it as its SKU", () => {
    const variant = row("WEBSITE", { externalId: "88001234", url: `${H}/products/a` });
    const bySku = row("WEBSITE", { externalId: "5", sku: "88001234", url: `${H}/products/b` });
    expect(one(shop("88001234"), [bySku, variant])).toBe(variant.id);
  });

  it("a numeric SKU that isn't a variant id falls through to the SKU rule", () => {
    const r = row("SHOPIFY", { externalId: "gid://shopify/ProductVariant/1", sku: "88001234" });
    expect(one(shop("88001234"), [r])).toBe(r.id);
  });

  it("five digits are not a variant id: SKU only", () => {
    const v = row("WEBSITE", { externalId: "12345" });
    expect(one(shop("12345"), [v])).toBeNull();
  });
});

describe("rule 3: SKUs, by tier", () => {
  it("one row: that row, case-blind", () => {
    const r = row("SITE", { externalId: "x", sku: "OSLO-OAK" });
    expect(one(shop("oslo-oak"), [r])).toBe(r.id);
  });

  it("two variants of one handle: the group's representative (first by externalId)", () => {
    const b = row("SHOPIFY", { externalId: "gid://shopify/ProductVariant/20", sku: "SAME", url: `${H}/products/oslo` });
    const a = row("SHOPIFY", { externalId: "gid://shopify/ProductVariant/3", sku: "same", url: `${H}/products/oslo` });
    expect(one(shop("same"), [b, a])).toBe(a.id);
  });

  it("two handles in one tier: unmatched and counted as ambiguous", () => {
    const rows = [row("SHOPIFY", { externalId: "1", sku: "dup", url: `${H}/products/a` }), row("SHOPIFY", { externalId: "2", sku: "dup", url: `${H}/products/b` })];
    const r = matchProducts([shop("dup")], rows);
    expect(r.matches.get("SHOPPING\u0000dup")).toBeNull();
    expect(r.ambiguous).toBe(1);
  });

  it("the same SKU on a SHOPIFY row and an IMPORT row gives the SHOPIFY one; IMPORT only when no automatic row matches, then MANUAL", () => {
    const imp = row("IMPORT", { externalId: "i1", sku: "S1" });
    const sh = row("SHOPIFY", { externalId: "gid://shopify/ProductVariant/7", sku: "s1" });
    const man = row("MANUAL", { sku: "s1" });
    expect(one(shop("s1"), [imp, man, sh])).toBe(sh.id);
    expect(one(shop("s1"), [man, imp])).toBe(imp.id);
    expect(one(shop("s1"), [man])).toBe(man.id);
  });

  it("an ambiguous automatic tier doesn't fall to IMPORT", () => {
    const rows = [row("SITE", { externalId: "a", sku: "z", url: `${H}/products/a` }), row("SITE", { externalId: "b", sku: "z", url: `${H}/products/b` }), row("IMPORT", { externalId: "c", sku: "z" })];
    expect(one(shop("z"), rows)).toBeNull();
  });

  it("URL rows never match by SKU, and SHOPPING keys never by page", () => {
    const r = row("SHOPIFY", { externalId: "1", sku: "oslo-chair", url: `${H}/products/oslo-chair` });
    expect(one(page("oslo-chair"), [r])).toBe(r.id);
    expect(one(shop("oslo-chair"), [r])).toBe(r.id); // by SKU
    expect(one(page("nope"), [row("SHOPIFY", { sku: "nope" })])).toBeNull();
  });
});

describe("rule 4: product pages", () => {
  it("the own-host handle matches, decoded and case-blind; the first row of the tier by externalId wins", () => {
    const b = row("SHOPIFY", { externalId: "gid://shopify/ProductVariant/9", url: `${H}/products/Chaise-%C3%A9t%C3%A9` });
    const a = row("SHOPIFY", { externalId: "gid://shopify/ProductVariant/10", url: `https://www.bois-chiffons.example/products/chaise-été?variant=1` });
    expect(one(page("chaise-été"), [a, b])).toBe(b.id);
  });

  it("a foreign host's key never matches", () => {
    expect(one(page("other-shop.example/products/oslo-chair"), [row("SHOPIFY", { url: `https://other-shop.example/products/oslo-chair` })])).toBeNull();
  });

  it("urlItemKey: the handle on the brand's own host (www aside), host/products/handle elsewhere", () => {
    const hosts = brandHostsOf([row("SHOPIFY", { url: "https://www.Bois-Chiffons.example/products/x" }), row("MANUAL", { url: null }), row("SITE", { url: "nonsense" })]);
    expect([...hosts]).toEqual(["bois-chiffons.example"]);
    expect(urlItemKey({ host: "bois-chiffons.example", handle: "oslo" }, hosts)).toBe("oslo");
    expect(urlItemKey({ host: "other-shop.example", handle: "oslo" }, hosts)).toBe("other-shop.example/products/oslo");
  });
});

describe("candidateKeys: what the one read binds", () => {
  it("variant ids in both spellings, SKUs lowercased (bare digits included, channel ids not), and whether pages are needed", () => {
    expect(candidateKeys([shop("shopify_fr_1_2001"), shop("88001234"), shop("Oslo-Oak"), page("oslo")])).toEqual({
      variantKeys: ["gid://shopify/ProductVariant/2001", "2001", "gid://shopify/ProductVariant/88001234", "88001234"],
      skus: ["88001234", "oslo-oak"],
      pages: true,
    });
    expect(candidateKeys([shop("x")]).pages).toBe(false);
  });
});

describe("size", () => {
  // Rows are grouped by pushing into each key's list; copying the list per row made 50,000 rows sharing one SKU take
  // seconds (quadratic). The bound is loose so load doesn't trip it; the quadratic version is far past it.
  it("50,000 candidate rows sharing a SKU match in well under 2 s", () => {
    const rows = Array.from({ length: 50_000 }, (_, i) => row("IMPORT", { externalId: `x-${i}`, sku: "same", url: `${H}/products/same` }));
    const t = performance.now();
    matchProducts([shop("same"), page("same")], rows);
    expect(performance.now() - t).toBeLessThan(2_000);
  });
});
