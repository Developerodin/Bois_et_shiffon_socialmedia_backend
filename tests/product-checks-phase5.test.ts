import { describe, expect, it } from "vitest";
import {
  confirmRow, productIdentityRow, productLinkRows, productPresentRow, stockState, type LinkedProduct, type ProductRow,
} from "@/server/content/product-checks";

/** Phase 5's deterministic Quality rows: identity, presence, product links and claims to confirm. */
const now = new Date("2026-12-03T12:00:00Z");
function row(id: string, title: string, url: string | null): ProductRow {
  return {
    id, source: "SHOPIFY", externalId: id, title, url, category: "Sofas", materials: null, dimensions: null, certifications: null, currency: "EUR",
    inStock: true, stockQuantity: null, stockCheckedAt: null, imageUrl: null, archivedAt: null, price: "10.00", compareAtPrice: null,
  };
}
const live = (id: string, title: string, url: string | null = `https://shop.example/products/${id}`): LinkedProduct => {
  const r = row(id, title, url);
  return { id, row: r, group: [r], name: title, state: stockState([r], now) };
};
const gone = (id: string, name: string): LinkedProduct => ({ id, row: null, group: [], name, state: "gone" });

describe("productIdentityRow", () => {
  it("is null outside a manual workflow and when nothing is linked", () => {
    expect(productIdentityRow([live("p1", "Milo")], null)).toBeNull();
    expect(productIdentityRow([], ["p1"])).toBeNull();
  });
  it("passes when every linked product is one the workflow was started with", () => {
    expect(productIdentityRow([live("p1", "Milo"), live("p2", "Oslo")], ["p1", "p2", "p3"])?.status).toBe("pass");
  });
  it("blocks a product outside the chosen set, for a person to fix", () => {
    const r = productIdentityRow([live("p1", "Milo"), live("p9", "Nora")], ["p1"])!;
    expect(r).toMatchObject({ check: "Product identity", status: "blocker", person: true });
    expect(r.note).toContain("Nora");
    expect(r.note).not.toContain("Milo");
    expect(r.fix).toBeTruthy();
  });
});

describe("productPresentRow", () => {
  it("is null for a post that isn't product-focused (a brand post)", () => {
    expect(productPresentRow([], false)).toBeNull();
    expect(productPresentRow([gone("p1", "Milo")], false)).toBeNull();
  });
  it("passes with at least one live product", () => {
    expect(productPresentRow([gone("p1", "Milo"), live("p2", "Oslo")], true)).toMatchObject({ status: "pass", note: "Features Oslo" });
  });
  it("blocks a product-focused post with no product, or only gone ones", () => {
    expect(productPresentRow([], true)).toMatchObject({ status: "blocker", person: true, note: "This post was planned around a product but links none" });
    expect(productPresentRow([gone("p1", "Milo")], true)?.note).toContain("Milo, no longer in the catalogue");
  });
});

describe("productLinkRows", () => {
  const milo = live("p1", "Milo");
  const oslo = { id: "p2", url: "https://shop.example/products/p2", name: "Oslo" };
  it("passes a link to a linked product's page, however it is spelled", () => {
    const rows = productLinkRows([{ url: "https://www.shop.example/products/p1/", pin: false }], [milo], []);
    expect(rows).toEqual([expect.objectContaining({ check: "Product link", status: "pass", productId: "p1" })]);
  });
  it("blocks a link to another catalogue product's page, suggesting the right one", () => {
    const [r] = productLinkRows([{ url: "https://shop.example/products/p2", pin: false }], [milo], [oslo]);
    expect(r).toMatchObject({ status: "blocker", note: expect.stringContaining("page of Oslo") });
    expect(r!.fix).toContain("https://shop.example/products/p1");
    expect(r!.person).toBeUndefined(); // the Creator can take it out of the text
  });
  it("a wrong pin link is the person's to fix", () => {
    const [r] = productLinkRows([{ url: "https://shop.example/products/p2", pin: true }], [milo], [oslo]);
    expect(r).toMatchObject({ status: "blocker", person: true, note: expect.stringContaining("The pin's link") });
  });
  it("gives no row for links that aren't product pages, or aren't https", () => {
    expect(productLinkRows([{ url: "https://shop.example/", pin: false }, { url: "shop.example/products/p2", pin: false }], [milo], [oslo])).toEqual([]);
  });
  it("a link with a query opens the same product's page", () => {
    expect(productLinkRows([{ url: "https://shop.example/products/p1?variant=3", pin: false }], [milo], [])[0]?.status).toBe("pass");
    expect(productLinkRows([{ url: "https://shop.example/products/p2?variant=3", pin: false }], [milo], [oslo])[0]?.status).toBe("blocker");
  });
  it("one row per distinct link", () => {
    expect(productLinkRows([{ url: "https://shop.example/products/p1", pin: false }, { url: "https://shop.example/products/p1.", pin: false }], [milo], [])).toHaveLength(1);
  });
  it("without a linked product to point to, says to take the link out", () => {
    expect(productLinkRows([{ url: oslo.url, pin: false }], [], [oslo])[0]!.fix).toMatch(/^Take the link out/);
  });
});

describe("confirmRow", () => {
  it("is null for none, an empty list, or blank lines", () => {
    expect(confirmRow(undefined)).toBeNull();
    expect(confirmRow([])).toBeNull();
    expect(confirmRow(["  ", 3])).toBeNull();
  });
  it("warns with every claim to confirm", () => {
    expect(confirmRow(["Livré en 48 h", " Bois certifié FSC "])).toMatchObject({ check: "Needs confirmation", status: "warn", note: "Livré en 48 h; Bois certifié FSC" });
  });
});
