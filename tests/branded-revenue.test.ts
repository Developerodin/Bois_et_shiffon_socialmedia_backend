import { describe, expect, it } from "vitest";
import { splitRevenue } from "@/server/services/branded-revenue";

const page = (path: string, branded: number, non: number) => [{ page: `https://www.x.fr${path}`, branded: true, clicks: branded }, { page: `https://www.x.fr${path}`, branded: false, clicks: non }];
const land = (p: string, revenue: number, purchases = 1, sessions = 10) => ({ page: p, revenue, purchases, sessions });
const total = (revenue: number, purchases: number) => ({ revenue, purchases, sessions: 100 });

describe("splitRevenue", () => {
  it("gives a page's whole revenue to the kind that finds it, and leaves the rest as can't tell", () => {
    const r = splitRevenue(
      [...page("/", 90, 10), ...page("/products/table%C3%A9/", 2, 98), ...page("/mixed", 50, 50), ...page("/few", 5, 0)],
      { total: total(1000.1, 7), rows: [land("/", 300.05), land("/products/tableé", 200, 2), land("/mixed", 100), land("/few", 50), land("(not set)", 40)], hosts: ["x.fr"] },
    );
    expect(r).toEqual({
      total: { revenue: 1000.1, purchases: 7 },
      branded: { revenue: 300.05, purchases: 1, pages: 1 },
      nonBranded: { revenue: 200, purchases: 2, pages: 1 },
      unknown: { revenue: 500.05, purchases: 4, pages: 2 },
    });
    expect(r!.branded.revenue + r!.nonBranded.revenue + r!.unknown.revenue).toBeCloseTo(r!.total.revenue, 2);
  });
  it("takes exactly 80% as branded and 20% as not", () => {
    const r = splitRevenue([...page("/a", 8, 2), ...page("/b", 2, 8)], { total: total(30, 2), rows: [land("/a", 10), land("/b", 20)], hosts: ["x.fr"] });
    expect([r?.branded.revenue, r?.nonBranded.revenue, r?.unknown.revenue]).toEqual([10, 20, 0]);
  });
  it("answers nothing when only the home page's path is the same, on another host", () => {
    expect(splitRevenue(page("/", 90, 0), { total: total(10, 1), rows: [land("/", 10)], hosts: ["other.fr"] })).toBeNull();
  });
  it("can't tell a path two of the site's hosts have, and counts www and bare as one", () => {
    const blog = [{ page: "https://blog.x.fr/", branded: false, clicks: 500 }];
    const at = (hosts: string[]) => splitRevenue([...page("/", 90, 0), ...blog], { total: total(50, 1), rows: [land("/", 50)], hosts });
    expect(at(["www.x.fr", "blog.x.fr"])?.unknown.revenue).toBe(50);
    expect(at(["x.fr"])?.branded.revenue).toBe(50);
  });
  it("leaves no cents over from rounding", () => {
    const r = splitRevenue([...page("/a", 90, 0), ...page("/b", 90, 0)], { total: total(20.008, 2), rows: [land("/a", 10.004), land("/b", 10.004)], hosts: ["x.fr"] });
    expect(r?.unknown).toEqual({ revenue: 0, purchases: 0, pages: 0 });
  });
  it("answers nothing when the pages are another website's", () => {
    expect(splitRevenue(page("/a", 90, 0), { total: total(10, 1), rows: [land("/other", 10)], hosts: ["x.fr"] })).toBeNull();
  });
});
