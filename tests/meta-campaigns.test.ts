// Mocks from tests/fixtures/meta-ads (shape from Meta's docs); never the real API.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "./fixtures/meta-ads/campaigns.json";
import { fetchAdWindow, fetchMetaCampaigns, USAGE_STOP_PCT } from "@/server/data/meta-ads";

const TOKEN = "EAAB.secret-token-value";
type Reply = [number, unknown, Record<string, string>?];
let urls: string[];
function stub(replies: Reply[]) {
  urls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    urls.push(url);
    const [status, json, headers] = replies.shift() ?? [500, {}];
    return Response.json(json, { status, headers });
  }));
}
const more = (after: string) => ({ cursors: { before: "b", after }, next: `https://graph.facebook.com/x?access_token=${TOKEN}&after=${after}` });
const page = (data: unknown[], after?: string): Reply => [200, { data, paging: after ? more(after) : { cursors: { before: "b", after: "z" } } }];

beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("fetchMetaCampaigns", () => {
  it("reads statuses, budgets in major units and times from the documented shape", async () => {
    stub([page(fixture.data)]);
    const r = await fetchMetaCampaigns(TOKEN, "123", "EUR");
    expect(r.stoppedReason).toBeUndefined();
    const u = new URL(urls[0]);
    expect(u.pathname).toMatch(/\/act_123\/campaigns$/);
    expect(u.searchParams.get("effective_status")).toBeNull(); // Meta's default leaves archived and deleted out
    expect(u.searchParams.get("fields")).toContain("lifetime_budget");
    expect(urls[0]).not.toContain(TOKEN);
    const [a, b, c] = r.campaigns!;
    expect(a).toMatchObject({ campaignId: "120200000000000001", status: "ACTIVE", platformStatus: "ACTIVE", budget: "25.00", budgetPeriod: "DAILY", endAt: null });
    expect(a.startAt!.toISOString()).toBe("2026-12-01T09:00:00.000Z");
    expect(b).toMatchObject({ status: "PAUSED", budget: "1000.00", budgetPeriod: "LIFETIME" });
    expect(b.endAt!.toISOString()).toBe("2026-11-30T22:59:00.000Z");
    expect(c).toMatchObject({ status: "ACTIVE", platformStatus: "WITH_ISSUES", budget: null, budgetPeriod: null }); // "0": set per ad set
    expect(c.startAt!.toISOString()).toBe("2026-10-01T14:00:00.000Z");
  });

  it("uses whole units for offset-1 currencies", async () => {
    stub([page([{ id: "1", name: "x", effective_status: "ACTIVE", daily_budget: "5000" }])]);
    expect((await fetchMetaCampaigns(TOKEN, "123", "JPY")).campaigns![0].budget).toBe("5000.00");
  });

  it("walks every page from the after cursor", async () => {
    stub([page([fixture.data[0]], "c1"), page([fixture.data[1]])]);
    const r = await fetchMetaCampaigns(TOKEN, "123", "EUR");
    expect(r.campaigns).toHaveLength(2);
    expect(new URL(urls[1]).searchParams.get("after")).toBe("c1");
  });

  it("returns nothing on a partial or unreadable read", async () => {
    stub([[200, { data: [fixture.data[0]], paging: more("c1") }, { "x-ad-account-usage": JSON.stringify({ acc_id_util_pct: USAGE_STOP_PCT }) }]]);
    expect(await fetchMetaCampaigns(TOKEN, "123", "EUR")).toEqual({ campaigns: null, stoppedReason: "rate_limited" });
    stub([[200, { error: { message: "x", code: 17 } }]]);
    expect(await fetchMetaCampaigns(TOKEN, "123", "EUR")).toEqual({ campaigns: null, stoppedReason: "rate_limited" });
    stub([[200, { paging: {} }]]); // no data array: never a complete empty list
    expect(await fetchMetaCampaigns(TOKEN, "123", "EUR")).toEqual({ campaigns: null, stoppedReason: "failed" });
    stub([page([{ id: "1", name: "x", effective_status: "SOMETHING_NEW" }])]); // unknown status never marks others removed
    expect(await fetchMetaCampaigns(TOKEN, "123", "EUR")).toEqual({ campaigns: null, stoppedReason: "failed" });
    stub([page([{ id: "1", name: "x", effective_status: "ACTIVE", daily_budget: "12.5" }])]);
    expect(await fetchMetaCampaigns(TOKEN, "123", "EUR")).toEqual({ campaigns: null, stoppedReason: "failed" });
    stub([[200, { data: [fixture.data[0]], paging: { next: "https://graph.facebook.com/x?offset=500" } }]]); // next without a cursor
    expect(await fetchMetaCampaigns(TOKEN, "123", "EUR")).toEqual({ campaigns: null, stoppedReason: "failed" });
    stub([[401, { error: { message: "x", code: 190 } }]]);
    expect(await fetchMetaCampaigns(TOKEN, "123", "EUR")).toEqual({ campaigns: null, stoppedReason: "reconnect" });
  });
});

describe("fetchAdWindow through the shared pager", () => {
  it("still reads an insights page without a data array as empty", async () => {
    stub([[200, { id: "act_1", currency: "EUR", timezone_name: "Europe/Paris", account_status: 1 }], [200, { paging: {} }], [200, { paging: {} }]]);
    const r = await fetchAdWindow(TOKEN, "1", "2026-12-01", "2026-12-01");
    expect(r.stoppedReason).toBeUndefined();
    expect(r.days).toEqual([{ day: "2026-12-01", campaigns: [], adSets: [] }]);
  });
});
