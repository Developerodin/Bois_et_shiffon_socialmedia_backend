import { describe, expect, it } from "vitest";
import { parseProductParam } from "@/server/content/product-filter";
import { MAX_FILTER_PRODUCTS } from "@/shared";

describe("parseProductParam (GET content?product=)", () => {
  it("absent or blank is no filter", () => {
    expect(parseProductParam(null)).toBeNull();
    expect(parseProductParam("")).toBeNull();
    expect(parseProductParam(" , ")).toBeNull();
  });

  it("splits on commas, trims and drops repeats, in order", () => {
    expect(parseProductParam("p1, p2,p1,,p3")).toEqual(["p1", "p2", "p3"]);
  });

  it("refuses ids that aren't id-shaped", () => {
    for (const bad of ["p1,a b", "p1;drop", "x".repeat(65), "p1,ü"]) expect(parseProductParam(bad)).toBe("invalid");
  });

  it(`refuses more than ${MAX_FILTER_PRODUCTS} products (after repeats are dropped)`, () => {
    const ids = Array.from({ length: MAX_FILTER_PRODUCTS }, (_, i) => `p${i}`);
    expect(parseProductParam([...ids, ids[0]].join(","))).toEqual(ids);
    expect(parseProductParam([...ids, "extra"].join(","))).toBe("invalid");
  });
});
