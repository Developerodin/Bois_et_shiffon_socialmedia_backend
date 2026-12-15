import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/db/prisma", () => ({ prisma: {} }));

import { previousRange } from "@/server/data/sources";
import { figure, overviewRange, spendRange } from "@/server/services/platform-overview";

const TODAY = "2026-12-15";
const range = (q: string) => overviewRange(new URLSearchParams(q), TODAY);

describe("a figure against the period before", () => {
  it.each([
    [112, 100, 12],
    [75, 100, -25],
    [1, 3, -66.7],
    [5, 5, 0],
    [0, 4, -100],
    [3, 0, "new"],
    [0, 0, 0],
  ])("%d after %d changed by %s", (value, previous, changePct) => {
    expect(figure(value, previous)).toEqual({ value, previous, changePct });
  });
});

describe("Usage & Spend's range", () => {
  const spend = (q: string) => spendRange(new URLSearchParams(q), TODAY);
  it("takes the period switch as whole days with today included, and all time", () => {
    expect(spend("")).toEqual({ from: "2026-11-16", to: TODAY });
    expect(spend("days=7")).toEqual({ from: "2026-12-09", to: TODAY });
    expect(spend("days=all")).toBe("all");
    expect(spend("days=12")).toEqual(spend(""));
  });

  it("puts typed dates first, by the Overview's rules", () => {
    expect(spend("days=all&from=2026-12-01&to=2026-12-02")).toEqual({ from: "2026-12-01", to: "2026-12-02" });
    for (const q of ["from=2026-12-01", "from=2026-12-02&to=2026-12-01", "from=2026-12-01&to=2026-12-16"]) expect(spend(q)).toBeNull();
  });
});

describe("the Overview's range", () => {
  it("is the last 30 days, today included, when none is given", () => {
    expect(range("")).toEqual({ from: "2026-11-16", to: TODAY });
    expect(range("from=&to=")).toEqual({ from: "2026-11-16", to: TODAY });
  });

  it("compares with as many days right before it", () => {
    expect(previousRange(range("from=2026-12-09&to=2026-12-15")!)).toEqual({ from: "2026-12-02", to: "2026-12-08" });
    expect(previousRange(range("from=2026-12-15&to=2026-12-15")!)).toEqual({ from: "2026-12-14", to: "2026-12-14" });
  });

  it("takes 366 days and no more", () => {
    expect(range("from=2025-12-15&to=2026-12-15")).not.toBeNull();
    expect(range("from=2025-12-14&to=2026-12-15")).toBeNull();
  });

  it.each(["from=2026-12-01", "to=2026-12-01", "from=2026-12-02&to=2026-12-01", "from=2026-12-01&to=2026-12-16", "from=2026-02-30&to=2026-03-05", "from=2026-13-01&to=2026-13-02", "from=x&to=y"])("refuses %s", (q) => {
    expect(range(q)).toBeNull();
  });
});
