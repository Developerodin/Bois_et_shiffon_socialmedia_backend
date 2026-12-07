import { describe, expect, it } from "vitest";
import { adsBackfillPlan, BACKFILL_DAYS, chunks } from "@/server/data/ad-sync";
import { nextBackfillWindow } from "@/server/data/sources";

const NOW = new Date("2026-12-07T10:00:00Z");

describe("adsBackfillPlan", () => {
  it("180 days up to yesterday in the account's zone, in windows of the platform's size", () => {
    expect(adsBackfillPlan("Europe/Paris", 7, NOW)).toEqual({ start: "2026-06-10", end: "2026-12-06", days: 7 });
    expect(adsBackfillPlan("Europe/Paris", 30, NOW)).toEqual({ start: "2026-06-10", end: "2026-12-06", days: 30 });
    // Still the 6th in Los Angeles: yesterday is the 5th.
    expect(adsBackfillPlan("America/Los_Angeles", 30, new Date("2026-12-07T05:00:00Z")).end).toBe("2026-12-05");
  });

  it("a 30-day plan walks in six windows, oldest first; a 7-day one in 26", () => {
    const walk = (days: number) => {
      const plan = adsBackfillPlan("UTC", days, NOW);
      const out: string[] = [];
      for (let w = nextBackfillWindow(null, plan.start, plan.end, days); w; w = nextBackfillWindow(w.to, plan.start, plan.end, days)) out.push(`${w.from}..${w.to}`);
      return out;
    };
    expect(walk(30)).toHaveLength(BACKFILL_DAYS / 30);
    expect(walk(30)[0]).toBe("2026-06-10..2026-07-09");
    expect(walk(30).at(-1)).toBe("2026-11-07..2026-12-06");
    expect(walk(7)).toHaveLength(Math.ceil(BACKFILL_DAYS / 7));
  });
});

describe("chunks", () => {
  const day = (d: string) => ({ day: d, campaigns: [] });
  it("groups consecutive days up to the size and splits at a gap", () => {
    const days = ["2026-11-03", "2026-11-01", "2026-11-02", "2026-11-05"].map(day);
    expect(chunks(days, 2).map((c) => c.map((d) => d.day))).toEqual([["2026-11-01", "2026-11-02"], ["2026-11-03"], ["2026-11-05"]]);
    expect(chunks(days, 30).map((c) => c.length)).toEqual([3, 1]);
  });
});
