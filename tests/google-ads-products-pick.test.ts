import { describe, expect, it } from "vitest";
import type { GoogleProductRow, ProductFigures } from "@/server/data/google-ads";
import { pickPerCampaign } from "@/server/data/google-ads-products";

const figures = (cost: string): ProductFigures => ({ cost, clicks: 1, impressions: 1, conversions: "0.00", conversionValue: "0.00" });

describe("pickPerCampaign: size", () => {
  // Rows are grouped per campaign by pushing into its list; copying the list per row made the reader's 100,000-row
  // ceiling in one campaign take seconds (quadratic). The bound is loose so load doesn't trip it.
  it("100,000 rows of one campaign are grouped, summed and capped in well under 3 s", () => {
    const rows: GoogleProductRow[] = Array.from({ length: 100_000 }, (_, i) => ({
      campaignId: "222", source: "SHOPPING", key: `item-${i % 1_000}`, host: null, title: null, last30: figures("1.00"), last7: figures("0.00"),
    }));
    const t = performance.now();
    const out = pickPerCampaign(rows, new Set());
    expect(performance.now() - t).toBeLessThan(3_000);
    expect(out).toHaveLength(200);
    expect(out[0].last30.cost).toBe("100.00");
  });
});
