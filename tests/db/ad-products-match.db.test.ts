import { beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db/prisma";
import { matchProducts, productCandidates, type MatchKey } from "@/server/data/ad-products-match";

/** The match's one read against Postgres: scoped by the source row, archived rows never, keys bound as arrays. */
let ws: string;
const scopeA = () => ({ workspaceId: ws, brandId: "apm-a" });
const H = "https://bois-chiffons.example";
const match = async (keys: MatchKey[]) => matchProducts(keys, await productCandidates(scopeA(), keys));

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ad-products-match" } })).id;
  for (const id of ["apm-a", "apm-b"]) await prisma.brand.create({ data: { id, workspaceId: ws, slug: id, displayName: id } });
  const p = (brandId: string, source: "SHOPIFY" | "WEBSITE" | "IMPORT" | "SITE", externalId: string, o: { sku?: string; url?: string; archivedAt?: Date } = {}) =>
    prisma.product.create({ data: { id: `${brandId}-${externalId}`, workspaceId: ws, brandId, source, externalId, title: externalId, sku: o.sku ?? null, url: o.url ?? null, archivedAt: o.archivedAt ?? null } });
  await p("apm-a", "SHOPIFY", "gid://shopify/ProductVariant/2001", { url: `${H}/products/oslo-chair`, sku: "OAK-1" });
  await p("apm-a", "SHOPIFY", "gid://shopify/ProductVariant/2002", { url: `${H}/products/oslo-chair`, archivedAt: new Date() });
  await p("apm-a", "SHOPIFY", "gid://shopify/ProductVariant/3001", { sku: "a_b", url: `${H}/products/ab` });
  await p("apm-a", "IMPORT", "imp-1", { sku: "imp-sku" });
  await p("apm-b", "SHOPIFY", "gid://shopify/ProductVariant/9999", { sku: "ONLY-B", url: `${H}/products/b-thing` });
});

describe("productCandidates", () => {
  it("is one $queryRaw call", async () => {
    const spy = vi.spyOn(prisma, "$queryRaw");
    await productCandidates(scopeA(), [{ source: "SHOPPING", itemKey: "oak-1" }, { source: "URL", itemKey: "oslo-chair" }]);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("never returns archived rows or another brand's, even with the same SKU", async () => {
    const rows = await productCandidates(scopeA(), [{ source: "SHOPPING", itemKey: "shopify_fr_1_2002" }, { source: "SHOPPING", itemKey: "only-b" }, { source: "URL", itemKey: "x" }]);
    expect(rows.map((r) => r.id).sort()).toEqual(["apm-a-gid://shopify/ProductVariant/2001", "apm-a-gid://shopify/ProductVariant/3001"]);
    const matched = await match([{ source: "SHOPPING", itemKey: "shopify_fr_1_2002" }, { source: "SHOPPING", itemKey: "only-b" }]);
    expect([...matched.matches.values()]).toEqual([null, null]);
  });

  it("keys with SQL or wildcards match nothing and throw nothing; a SKU a_b matches only a_b", async () => {
    const keys = [`x'); DROP TABLE "Product";--`, "a%", "a_b", "a_c", "%"].map((itemKey) => ({ source: "SHOPPING" as const, itemKey }));
    const r = await match(keys);
    expect(Object.fromEntries([...r.matches].map(([k, v]) => [k.split("\u0000")[1], v]))).toEqual({
      [`x'); DROP TABLE "Product";--`]: null, "a%": null, a_b: "apm-a-gid://shopify/ProductVariant/3001", a_c: null, "%": null,
    });
    expect(await prisma.product.count()).toBe(5);
  });

  it("matches a Shopify channel id, a SKU and an own-host page in one go; a foreign host never", async () => {
    const r = await match([
      { source: "SHOPPING", itemKey: "shopify_fr_1001_2001" }, { source: "SHOPPING", itemKey: "oak-1" },
      { source: "URL", itemKey: "oslo-chair" }, { source: "URL", itemKey: "other.example/products/oslo-chair" },
    ]);
    expect([...r.matches.values()]).toEqual(["apm-a-gid://shopify/ProductVariant/2001", "apm-a-gid://shopify/ProductVariant/2001", "apm-a-gid://shopify/ProductVariant/2001", null]);
  });
});
