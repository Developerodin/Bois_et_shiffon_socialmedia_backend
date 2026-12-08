import { describe, expect, it } from "vitest";
import { D, efficiencyOf, foldAdsDays, type AdsDayRow } from "@/server/data/ads-read";

/** CTR, CPC and CPM in one place (plan B, Task 2): the chat, the campaign rows and the day grid all use these. */
describe("efficiencyOf", () => {
  it("CTR a ratio to 4 places, CPC and CPM money strings to 2 places", () => {
    expect(efficiencyOf(D("12.00"), 4000, 30)).toEqual({ ctr: 0.0075, cpc: "0.40", cpm: "3.00" });
    expect(efficiencyOf(D("1244.50"), 3000, 7)).toEqual({ ctr: 0.0023, cpc: "177.79", cpm: "414.83" });
  });
  it("null on a zero divisor", () => {
    expect(efficiencyOf(D("5.00"), 0, 0)).toEqual({ ctr: null, cpc: null, cpm: null });
    expect(efficiencyOf(D("0"), 100, 0)).toEqual({ ctr: 0, cpc: null, cpm: "0.00" });
  });
});

describe("foldAdsDays", () => {
  const row = (currency: string, spend: string, impressions: number, clicks: number, purchases = "0", value = "0"): AdsDayRow => ({
    platform: "META", currency, day: "2026-11-01", spend: D(spend), impressions, clicks, purchases: D(purchases), purchaseValue: D(value),
  });
  it("sums per currency, never across, with the totals and the ratios from the sums", () => {
    expect(foldAdsDays([row("USD", "3.00", 100, 1), row("EUR", "10.00", 1000, 10, "1", "30"), row("EUR", "5.00", 1000, 20, "1.5", "0")])).toEqual([
      { currency: "EUR", spend: "15.00", purchases: 2.5, purchaseValue: "30.00", roas: 2, costPerPurchase: "6.00", impressions: 2000, clicks: 30, ctr: 0.015, cpc: "0.50", cpm: "7.50" },
      { currency: "USD", spend: "3.00", purchases: 0, purchaseValue: "0.00", roas: 0, costPerPurchase: null, impressions: 100, clicks: 1, ctr: 0.01, cpc: "3.00", cpm: "30.00" },
    ]);
    expect(foldAdsDays([])).toEqual([]);
  });
});
