// Shapes recorded 2026-12-11 from /act_…/insights (numbers changed)
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchAdBreakdown } from "@/server/data/meta-ads";

const TOKEN = "EAAB-secret";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const base = { spend: "1000.50", impressions: "9000", inline_link_clicks: "300", account_currency: "INR" };
const bought = { actions: [{ action_type: "omni_purchase", value: "4" }, { action_type: "purchase", value: "9" }], action_values: [{ action_type: "omni_purchase", value: "8000.25" }] };
const range = { from: "2026-11-13", to: "2026-12-10" };
const stub = (answer: (breakdowns: string | null, url: URL) => Response) => {
  const f = vi.fn(async (...[url]: [string, RequestInit?]) => answer(new URL(url).searchParams.get("breakdowns"), new URL(url)));
  vi.stubGlobal("fetch", f);
  return f;
};
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("fetchAdBreakdown", () => {
  it("reads totals and three breakdowns, purchases counted the way the daily figures are", async () => {
    const f = stub((b) => json(200, { data:
      b === null ? [{ ...base, ...bought, reach: "5000", frequency: "1.8", actions: [...bought.actions, { action_type: "landing_page_view", value: "200" }, { action_type: "omni_add_to_cart", value: "20" }] }]
      : b === "country" ? [{ ...base, ...bought, country: "FR" }, { ...base, country: "IN" }]
      : b === "age,gender" ? [{ ...base, ...bought, age: "25-34", gender: "female" }]
      : [{ ...base, ...bought, publisher_platform: "instagram", platform_position: "instagram_reels" }] }));
    const r = await fetchAdBreakdown(TOKEN, "123", range, new Date("2026-12-11T08:00:00Z"));
    expect(f).toHaveBeenCalledTimes(4);
    for (const [url, init] of f.mock.calls) {
      expect(url).not.toContain(TOKEN);
      expect(url).toContain("use_account_attribution_setting=true");
      expect((init!.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    }
    expect(r).toMatchObject({ currency: "INR", reach: 5000, frequency: 1.8 });
    expect(r.steps).toEqual([
      { step: "link_click", count: 300 }, { step: "landing_page_view", count: 200 }, { step: "add_to_cart", count: 20 }, { step: "initiate_checkout", count: 0 }, { step: "purchase", count: 4 },
    ]);
    expect(r.placements).toEqual([{ platform: "instagram", position: "instagram_reels", spend: "1000.50", impressions: 9000, linkClicks: 300, purchases: 4, purchaseValue: "8000.25" }]);
    expect(r.people[0]).toMatchObject({ age: "25-34", gender: "female" });
    expect(r.countries[1]).toMatchObject({ country: "IN", purchases: 0, purchaseValue: "0" });
  });

  it("an account with no ads in the range has no reach and zero steps", async () => {
    stub(() => json(200, { data: [] }));
    const r = await fetchAdBreakdown(TOKEN, "123", range);
    expect(r).toMatchObject({ currency: null, reach: null, frequency: null, placements: [], countries: [] });
    expect(r.steps.every((s) => s.count === 0)).toBe(true);
  });

  it("a server error isn't tried again: someone is waiting", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = stub(() => json(500, {}));
    await expect(fetchAdBreakdown(TOKEN, "123", range)).rejects.toMatchObject({ reason: "failed" });
    expect(f).toHaveBeenCalledTimes(4);
  });

  it.each([[400, 190, "reconnect", "meta-access-ended"], [403, 200, "permission", "meta-permission"], [400, 17, "rate_limited", undefined], [400, 100, "failed", undefined]])("%i code %i is %s, without Meta's text", async (status, code, reason, problem) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    stub(() => json(status, { error: { code, message: `private ${TOKEN}` } }));
    await expect(fetchAdBreakdown(TOKEN, "123", range)).rejects.toMatchObject({ reason, problem, message: `Meta Ads ${reason}` });
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
  });
});
