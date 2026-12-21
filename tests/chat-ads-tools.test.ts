import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The ads tools over a stubbed data layer: what they let through, refuse, clean and say. adsDays and liveAds are
// checked against a real Postgres in tests/db/ad-day.db.test.ts and tests/db/ads-platforms.db.test.ts.
const perms = vi.hoisted(() => ({ set: new Set(["ads.read"]) }));
const data = vi.hoisted(() => ({
  liveAds: vi.fn(),
  adsDays: vi.fn(),
  adsCampaigns: vi.fn(),
  adsSummary: vi.fn(),
  syncedWindows: vi.fn(),
  shopRevenueOverSpend: vi.fn(),
  missedDays: vi.fn(),
  listBudgets: vi.fn(),
  listAlerts: vi.fn(),
  salesSummary: vi.fn(async () => ({ currencies: [] })),
}));

vi.mock("@/server/db/prisma", () => ({ prisma: {} }));
vi.mock("@/server/auth/permissions", () => ({ effectivePermissions: vi.fn(async () => perms.set) }));
vi.mock("@/server/services/audit-reports", () => ({ latestAuditReports: vi.fn() }));
vi.mock("@/server/services/context-docs", () => ({ CONTEXT_DOC_KINDS: [{ kind: "brand-voice" }], listContextDocs: vi.fn() }));
vi.mock("@/server/data/sales-read", () => ({ MAX_SALES_DAYS: 366, missedDays: data.missedDays, orderStores: async () => ({}), salesSummary: data.salesSummary }));
vi.mock("@/server/data/sources", async (orig) => ({ ...(await orig<object>()), liveAds: data.liveAds, brandTimeZone: async () => "Europe/Paris" }));
vi.mock("@/server/data/ads-read", async (orig) => ({
  ...(await orig<object>()),
  adsDays: data.adsDays,
  adsCampaigns: data.adsCampaigns,
  adsSummary: data.adsSummary,
  syncedWindows: data.syncedWindows,
  shopRevenueOverSpend: data.shopRevenueOverSpend,
}));
vi.mock("@/server/data/budgets", async (orig) => ({ ...(await orig<object>()), listBudgets: data.listBudgets }));
vi.mock("@/server/ads/alerts", () => ({ listAlerts: data.listAlerts, LAG_DAYS: { META: 3, GOOGLE: 7 } }));

import { chatTools } from "@/server/chat/tools";
import { MAX_DATA_CALLS, MAX_GROUP_CALLS } from "@/server/chat/turn";

const scope = { workspaceId: "w1", brandId: "b1", userId: "u1" };
type AnyTool = { execute?: (input: never, o: never) => unknown; inputSchema: unknown };
const run = (t: AnyTool, input: object) =>
  t.execute!((t.inputSchema as { parse: (v: unknown) => never }).parse(input), {} as never) as Promise<Record<string, unknown>>;
const parse = (t: AnyTool, input: object) => (t.inputSchema as { safeParse: (v: unknown) => { success: boolean } }).safeParse(input).success;
const d = (v: string) => new Prisma.Decimal(v);
const range = { from: "2026-11-01", to: "2026-11-30" };
/** `range` as the ads tools read it: ending on META1's last synced day. */
const held = { from: "2026-11-01", to: "2026-11-24" };
const ADS = ["adsSummary", "adCampaigns", "adBudgets"] as const;
const day = (day: string, currency: string, spend: string, extra: Partial<{ impressions: number; clicks: number; purchases: number; purchaseValue: string; platform: string }> = {}) => ({
  platform: extra.platform ?? "META", day, currency, spend: d(spend), impressions: extra.impressions ?? 100, clicks: extra.clicks ?? 10, purchases: d(String(extra.purchases ?? 1)), purchaseValue: d(extra.purchaseValue ?? "50"),
});
const campaign = (campaignId: string, accountId: string, spend: string, purchases: number, roas: number | null, name = `Campaign ${campaignId}`) => ({
  platform: "META", campaignId, accountId, campaignName: name, currency: "EUR", spend, purchases, purchaseValue: "0", roas, costPerPurchase: null, impressions: 10, clicks: 1,
});

const NONE = { externalIds: [], syncedThrough: null, offCount: 0 };
const META1 = { externalIds: ["act_1"], syncedThrough: "2026-11-24", offCount: 0 };
const ads = (META: object = META1, GOOGLE: object = NONE) => ({ META, GOOGLE });

beforeEach(() => {
  vi.clearAllMocks();
  perms.set = new Set(["ads.read"]);
  data.liveAds.mockResolvedValue(ads());
  data.adsDays.mockResolvedValue([]);
  data.adsCampaigns.mockResolvedValue([]);
  data.syncedWindows.mockResolvedValue({ META: { from: "2026-06-01", through: "2026-11-24" } });
  data.listBudgets.mockResolvedValue({ month: "2026-11", budgets: [], pacing: [], defaultCurrency: "EUR", platforms: ["META"] });
  data.shopRevenueOverSpend.mockResolvedValue({ ratio: 4.2, currency: "EUR", why: null, staleRateFrom: null, days: { from: "2026-11-01", to: "2026-11-24" } });
  data.missedDays.mockResolvedValue([]);
  data.listAlerts.mockResolvedValue({ alerts: [], more: 0 });
});

const reads = () => [data.adsDays, data.adsCampaigns, data.listBudgets, data.shopRevenueOverSpend].some((f) => f.mock.calls.length);

describe("ads tools: access", () => {
  it.each(ADS)("%s refuses without ads.read and reads nothing", async (name) => {
    perms.set = new Set(["crm.read", "analytics.read"]);
    expect(await run(chatTools(scope)[name], {})).toEqual({ error: "Your role can't see ads." });
    expect(reads()).toBe(false);
  });

  it("revenuePerAdSpend needs both ads.read and crm.read", async () => {
    perms.set = new Set(["ads.read"]);
    expect(await run(chatTools(scope).revenuePerAdSpend, {})).toEqual({ error: "Your role can't see sales." });
    perms.set = new Set(["crm.read"]);
    expect(await run(chatTools(scope).revenuePerAdSpend, {})).toEqual({ error: "Your role can't see ads." });
    expect(reads()).toBe(false);
    perms.set = new Set(["ads.read", "crm.read"]);
    expect((await run(chatTools(scope).revenuePerAdSpend, {})).ratio).toBe(4.2);
  });

  it(`runs ${MAX_GROUP_CALLS} sales and 4 ads calls; the ${MAX_DATA_CALLS + 1}th data call is refused with the data limit`, async () => {
    perms.set = new Set(["ads.read", "crm.read"]);
    const tools = chatTools(scope);
    const outs = await Promise.all([
      ...Array.from({ length: MAX_GROUP_CALLS }, () => run(tools.salesSummary, range)),
      ...Array.from({ length: 5 }, () => run(tools.adsSummary, range)),
    ]);
    expect(outs.filter((o) => o.error === "Data tool limit reached for this message.")).toHaveLength(1);
    expect(data.adsDays).toHaveBeenCalledTimes(8); // four adsSummary calls, two reads each
  });

  it("refuses the 9th ads call made in parallel with the ads limit, and a refused call uses up nothing", async () => {
    perms.set = new Set(["ads.read", "crm.read"]);
    const tools = chatTools(scope);
    const outs = await Promise.all(Array.from({ length: MAX_GROUP_CALLS + 2 }, () => run(tools.adCampaigns, range)));
    expect(outs.filter((o) => o.error === "Ads tool limit reached for this message.")).toHaveLength(2);
    expect(data.adsCampaigns).toHaveBeenCalledTimes(MAX_GROUP_CALLS);
    // 8 data calls used: 4 more fit under the total, as the two refused calls used up nothing.
    const sales = await Promise.all(Array.from({ length: 5 }, () => run(tools.salesSummary, range)));
    expect(sales.map((o) => o.error ?? "ran")).toEqual(["ran", "ran", "ran", "ran", "Data tool limit reached for this message."]);
  });
});

describe("adsSummary", () => {
  it("names each platform whose history starts inside or after the period, with its first day", async () => {
    data.liveAds.mockResolvedValue(ads(META1, { ...META1, externalIds: ["1"] }));
    data.syncedWindows.mockResolvedValue({ META: { from: "2026-11-10", through: "2026-11-24" }, GOOGLE: { from: "2026-12-05", through: "2026-12-06" } });
    expect((await run(chatTools(scope).adsSummary, range)).totalsNote).toEqual([
      "Meta Ads: only the days from 2026-11-10 on are read, so its totals leave out the ones before.",
      "Google Ads: no days of this period are read (its data starts 2026-12-05), so it isn't in the totals.",
    ]);
    data.syncedWindows.mockResolvedValue({ META: { from: "2026-06-01", through: "2026-11-24" }, GOOGLE: null });
    expect(await run(chatTools(scope).adsSummary, range)).not.toHaveProperty("totalsNote");
  });

  it("a week Meta never gave: named in the totals it is missing from, and as why nothing is compared", async () => {
    const note = (o: Record<string, unknown>) => [o.totalsNote, o.previous, o.previousNote];
    const gone = "Meta gave no numbers for some of these days or the ones before, so they aren't compared.";
    const w = (from: string, to: string) => ({ META: { from: "2026-06-01", through: "2026-11-24", skipped: [{ from, to }] } });
    data.syncedWindows.mockResolvedValue(w("2026-10-29", "2026-11-04"));
    expect(note(await run(chatTools(scope).adsSummary, range))).toEqual([["Meta Ads: Meta gave no numbers for 2026-11-01 to 2026-11-04, so its totals leave them out."], null, gone]);
    data.syncedWindows.mockResolvedValue(w("2026-10-12", "2026-10-18"));
    expect(note(await run(chatTools(scope).adsSummary, range))).toEqual([undefined, null, gone]);
    data.syncedWindows.mockResolvedValue(w("2026-07-01", "2026-07-07"));
    expect((await run(chatTools(scope).adsSummary, range)).previousNote).toBeUndefined();
  });

  it("never calls the Ads tab's reader, so the shop ratio can't leak in", async () => {
    perms.set = new Set(["ads.read", "crm.read"]);
    const out = await run(chatTools(scope).adsSummary, range);
    expect(data.adsSummary).not.toHaveBeenCalled();
    expect(data.shopRevenueOverSpend).not.toHaveBeenCalled();
    expect(JSON.stringify(out)).not.toContain("shopRevenueOverSpend");
  });

  it("makes two adsDays reads over the live accounts and folds totals per currency, two currencies kept apart", async () => {
    data.adsDays
      .mockResolvedValueOnce([day("2026-11-01", "EUR", "10.00", { purchases: 1, purchaseValue: "40" }), day("2026-11-01", "INR", "900.00"), day("2026-11-02", "EUR", "30.00", { purchases: 2, purchaseValue: "80" })])
      .mockResolvedValueOnce([day("2026-10-05", "EUR", "20.00")]);
    const out = await run(chatTools(scope).adsSummary, range);
    expect(data.adsDays).toHaveBeenNthCalledWith(1, scope, held, { META: META1 });
    expect(data.adsDays).toHaveBeenNthCalledWith(2, scope, { from: "2026-10-08", to: "2026-10-31" }, { META: META1 });
    expect(out.totals).toEqual([
      { currency: "EUR", spend: "40.00", purchases: 3, purchaseValue: "120.00", roas: 3, costPerPurchase: "13.33", impressions: 200, clicks: 20, ctr: 0.1, cpc: "2.00" },
      { currency: "INR", spend: "900.00", purchases: 1, purchaseValue: "50.00", roas: 0.06, costPerPurchase: "900.00", impressions: 100, clicks: 10, ctr: 0.1, cpc: "90.00" },
    ]);
    expect((out.previous as { currency: string }[]).map((t) => t.currency)).toEqual(["EUR"]);
    expect(out.currencyNote).toMatch(/never add currencies/);
    expect(out.alerts).toEqual({ columns: ["kind", "text", "day", "lastSeen", "open"], rows: [] });
    expect(out).not.toHaveProperty("alertsNote");
  });

  it("leaves the previous figures out when the period before starts before the synced history (owner 2026-12-08)", async () => {
    data.liveAds.mockResolvedValue(ads(META1, { externalIds: ["123"], syncedThrough: "2026-11-24", offCount: 0 }));
    data.syncedWindows.mockResolvedValue({ META: { from: "2026-06-01", through: "2026-11-24" }, GOOGLE: { from: "2026-10-20", through: "2026-11-24" } });
    data.adsDays.mockResolvedValueOnce([day("2026-11-01", "EUR", "10.00")]).mockResolvedValueOnce([day("2026-10-05", "EUR", "20.00")]);
    const out = await run(chatTools(scope).adsSummary, range);
    expect(out.previous).toBeNull();
    expect(out.previousNote).toMatch(/aren't compared/);
    const by = out.byPlatform as { platform: string; previous: unknown }[];
    expect(by.find((b) => b.platform === "META")!.previous).toEqual([expect.objectContaining({ currency: "EUR", spend: "20.00" })]);
    expect(by.find((b) => b.platform === "GOOGLE")!.previous).toBeNull();
  });

  it("CTR and cost per click are null at zero", async () => {
    data.adsDays.mockResolvedValueOnce([day("2026-11-01", "EUR", "0", { impressions: 0, clicks: 0, purchases: 0, purchaseValue: "0" })]);
    const [t] = (await run(chatTools(scope).adsSummary, range)).totals as Record<string, unknown>[];
    expect(t).toMatchObject({ ctr: null, cpc: null, roas: null, costPerPurchase: null });
  });

  it("defaults to the 30 days ending at the slowest account's last synced day", async () => {
    data.liveAds.mockResolvedValue(ads({ externalIds: ["act_1", "act_2"], syncedThrough: "2026-11-20", offCount: 0 }));
    const out = await run(chatTools(scope).adsSummary, {});
    expect(out).toMatchObject({ from: "2026-10-22", to: "2026-11-20", syncedThrough: { META: "2026-11-20" } });
    expect(data.adsDays).toHaveBeenNthCalledWith(1, scope, { from: "2026-10-22", to: "2026-11-20" }, { META: { externalIds: ["act_1", "act_2"], syncedThrough: "2026-11-20", offCount: 0 } });
  });

  it("says no ad account is connected when none has synced, also for a period given", async () => {
    data.liveAds.mockResolvedValue(ads(NONE));
    perms.set = new Set(["ads.read", "crm.read"]);
    const t = chatTools(scope);
    for (const name of ["adsSummary", "adCampaigns", "revenuePerAdSpend"] as const) {
      expect(await run(t[name], {})).toEqual({ note: "No ad account (Meta Ads or Google Ads) is connected or has finished its first sync." });
      expect(await run(t[name], range)).toEqual({ note: "No ad account (Meta Ads or Google Ads) is connected or has finished its first sync." });
    }
    expect(reads()).toBe(false);
  });

  it("lists days only up to 31 days", async () => {
    data.adsDays.mockResolvedValue([day("2026-11-01", "EUR", "10.00")]);
    const month = await run(chatTools(scope).adsSummary, { from: "2026-10-25", to: "2026-12-01" });
    expect(month.days).toEqual({ columns: ["day", "platform", "currency", "spend", "impressions", "clicks", "purchases", "roas"], rows: [["2026-11-01", "META", "EUR", "10.00", 100, 10, 1, 5]] });
    expect(await run(chatTools(scope).adsSummary, { from: "2026-10-24", to: "2026-12-02" })).not.toHaveProperty("days");
  });

  it("names the ads maximum (366 days) in a bad-period refusal", async () => {
    expect((await run(chatTools(scope).adsSummary, { from: "2025-01-01", to: "2026-11-01" })).error).toContain("at most 366 days");
  });
});

describe("adsSummary: recent alerts", () => {
  it("lists the brand's alerts seen in the last 7 days, open ones flagged, with the note", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T10:00:00Z"));
    data.listAlerts.mockResolvedValue({
      alerts: [
        { id: "a1", kind: "SPEND_UP", accountId: "act_1", currency: "EUR", firstDay: "2026-11-25", lastDay: "2026-11-25", open: true, text: "Ad spend up 64% on act_1", values: {} },
        { id: "a2", kind: "NO_PURCHASES", accountId: "act_1", currency: "EUR", firstDay: "2026-11-20", lastDay: "2026-11-22", open: true, text: 'Campaign "Spring" spent…', values: {} },
      ],
      more: 3,
    });
    const out = await run(chatTools(scope).adsSummary, range);
    vi.useRealTimers();
    expect(data.listAlerts).toHaveBeenCalledWith({ workspaceId: "w1", brandId: "b1", userId: "u1" }, { recentFrom: "2026-11-19" }, 10);
    expect(out.alerts).toEqual({
      columns: ["kind", "text", "day", "lastSeen", "open"],
      rows: [["SPEND_UP", "Ad spend up 64% on act_1", "2026-11-25", "2026-11-25", true], ["NO_PURCHASES", 'Campaign "Spring" spent…', "2026-11-20", "2026-11-22", true]],
    });
    expect(out.moreAlerts).toBe(3);
    expect(out.alertsNote).toMatch(/3 days back/);
  });

  it("without ads.read the tool is refused and no alert is read", async () => {
    perms.set = new Set(["crm.read"]);
    expect(await run(chatTools(scope).adsSummary, range)).toEqual({ error: "Your role can't see ads." });
    expect(data.listAlerts).not.toHaveBeenCalled();
  });
});

describe("adCampaigns", () => {
  it("reads only the live accounts (the reader clips them) and says switched-off ones are left out", async () => {
    const live = { externalIds: ["act_1"], syncedThrough: "2026-11-24", offCount: 1 };
    data.liveAds.mockResolvedValue(ads(live));
    data.adsCampaigns.mockResolvedValue([campaign("c1", "act_1", "10.00", 1, 2)]);
    const out = await run(chatTools(scope).adCampaigns, range);
    expect(data.adsCampaigns).toHaveBeenCalledWith(scope, held, { META: live });
    expect(out.columns).toEqual(["campaign", "platform", "account", "currency", "spend", "impressions", "clicks", "purchases", "roas", "costPerPurchase"]);
    expect(out.rows).toEqual([["Campaign c1", "META", "act_1", "EUR", "10.00", 10, 1, 1, 2, null]]);
    expect(out.offNote).toBe("Switched-off ad accounts are left out.");
    data.adsDays.mockResolvedValue([]);
    expect((await run(chatTools(scope).adsSummary, range)).offNote).toBe("Switched-off ad accounts are left out.");
  });

  it("caps at 25 rows, counts the rest and cleans campaign names", async () => {
    data.adsCampaigns.mockResolvedValue(Array.from({ length: 70 }, (_, i) => campaign(`c${i}`, "act_1", `${100 - i}.00`, 1, 1, i ? `C${i}` : "Spring\nsale\u202e\u200bpromo")));
    const t = chatTools(scope);
    expect(parse(t.adCampaigns, { limit: 26 })).toBe(false);
    const out = await run(t.adCampaigns, { ...range, limit: 25 });
    expect(out.rows).toHaveLength(25);
    expect(out.moreCampaigns).toBe(45);
    expect((out.rows as unknown[][])[0][0]).toBe("Spring sale promo");
  });

  it("ranks by ROAS with nulls last", async () => {
    data.adsCampaigns.mockResolvedValue([campaign("a", "act_1", "1", 0, null), campaign("b", "act_1", "1", 1, 2), campaign("c", "act_1", "1", 1, 5)]);
    const out = await run(chatTools(scope).adCampaigns, { ...range, rankBy: "roas" });
    expect((out.rows as unknown[][]).map((r) => r[0])).toEqual(["Campaign c", "Campaign b", "Campaign a"]);
  });
});

describe("adBudgets", () => {
  it("refuses month 2026-13 before reading", async () => {
    expect((await run(chatTools(scope).adBudgets, { month: "2026-13" })).error).toMatch(/YYYY-MM/);
    expect(data.listBudgets).not.toHaveBeenCalled();
  });

  it("passes on a stale rate and the no-data state", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T10:00:00Z"));
    data.listBudgets.mockResolvedValue({
      month: "2026-11",
      budgets: [{ platform: "META", month: "2026-11", amount: "1000.00", currency: "EUR", updatedAt: "x" }, { platform: "GOOGLE", month: "2026-11", amount: "1.00", currency: "EUR", updatedAt: "x" }],
      pacing: [
        { platform: "META", state: "ok", through: "2026-11-24", spent: "900.00", expected: "800.00", ratio: 1.13, status: "over", currency: "EUR", staleRateFrom: "2026-11-10" },
        { platform: "GOOGLE", state: "no_data" },
      ],
      defaultCurrency: "EUR",
      platforms: ["META", "GOOGLE"],
    });
    const out = await run(chatTools(scope).adBudgets, {});
    vi.useRealTimers();
    expect(data.listBudgets).toHaveBeenCalledWith(scope, "2026-11", ads());
    expect(data.liveAds).toHaveBeenCalledTimes(1);
    expect(out.notes).toEqual(["Spend converted at ECB rates; uses a rate from 2026-11-10.", "No spend synced for this platform and month yet."]);
    expect(out.budgets).toEqual([{ platform: "META", amount: "1000.00", currency: "EUR" }, { platform: "GOOGLE", amount: "1.00", currency: "EUR" }]);
  });

  it("leaves Google out while Google Ads isn't shown, also when only Google has a budget", async () => {
    data.listBudgets.mockResolvedValue({
      month: "2026-11",
      budgets: [{ platform: "GOOGLE", month: "2026-11", amount: "1.00", currency: "EUR", updatedAt: "x" }],
      pacing: [{ platform: "META", state: "no_budget" }, { platform: "GOOGLE", state: "no_data" }],
      defaultCurrency: "EUR",
      platforms: ["META"],
    });
    const out = await run(chatTools(scope).adBudgets, { month: "2026-11" });
    expect(out).toMatchObject({ budgets: [], pacing: [{ platform: "META" }], note: "No ad budget set for this month." });
    expect(JSON.stringify(out)).not.toMatch(/google/i);
  });
});

describe("revenuePerAdSpend", () => {
  beforeEach(() => {
    perms.set = new Set(["ads.read", "crm.read"]);
  });

  it("explains a missing ratio and a stale rate", async () => {
    data.shopRevenueOverSpend.mockResolvedValue({ ratio: null, currency: "EUR", why: "vat_missing", staleRateFrom: "2026-11-02", days: range });
    const out = await run(chatTools(scope).revenuePerAdSpend, range);
    expect(data.shopRevenueOverSpend).toHaveBeenCalledWith(scope, held, { META: META1 });
    expect(data.liveAds).toHaveBeenCalledTimes(1);
    expect(out.notes).toEqual([
      "Meta Ads is synced only through 2026-11-24, so the period ends there.",
      "Shop net sales without VAT ÷ ad spend converted to EUR at the ECB daily rates.",
      "Shopify days and ad account days may differ by a few hours.",
      "Uses a rate from 2026-11-02.",
      "Some orders' VAT couldn't be read, so revenue would read low; no ratio given.",
    ]);
  });

  it("says the days both sides count, and gives no ratio when some of their orders may be missing", async () => {
    data.shopRevenueOverSpend.mockResolvedValue({ ratio: 4.2, currency: "EUR", why: null, staleRateFrom: null, days: { from: "2026-11-10", to: "2026-11-24" } });
    const out = await run(chatTools(scope).revenuePerAdSpend, range);
    expect(out).toMatchObject({ from: "2026-11-10", to: "2026-11-24", ratio: 4.2 });
    expect(out.notes).toContain("Counted from 2026-11-10, as every ad account's spend is held from that day on.");
    data.missedDays.mockResolvedValue(["2026-11-12"]);
    const missing = await run(chatTools(scope).revenuePerAdSpend, range);
    expect(missing).toMatchObject({ ratio: null });
    expect(String(missing.notes)).toMatch(/Orders may be missing/);
  });
});

describe("Meta and Google Ads together", () => {
  const G = { externalIds: ["1234567890"], syncedThrough: "2026-11-20", offCount: 0 };

  it("Google only: reads Google's accounts, defaults to the 30 days ending at its synced day", async () => {
    data.liveAds.mockResolvedValue(ads(NONE, G));
    data.adsDays.mockResolvedValueOnce([day("2026-11-20", "EUR", "12.00", { platform: "GOOGLE", purchases: 1.5 })]);
    const out = await run(chatTools(scope).adsSummary, {});
    expect(data.adsDays).toHaveBeenNthCalledWith(1, scope, { from: "2026-10-22", to: "2026-11-20" }, { GOOGLE: G });
    expect(out).toMatchObject({ syncedThrough: { GOOGLE: "2026-11-20" }, totals: [{ currency: "EUR", spend: "12.00", purchases: 1.5 }] });
    expect(out).not.toHaveProperty("byPlatform");
    expect(out.attributionNote).toMatch(/Google Ads for up to 30/);
  });

  it("both: per-platform rows beside the per-currency totals, two currencies never added; the range ends on the last day both have synced", async () => {
    data.liveAds.mockResolvedValue(ads(META1, G));
    data.adsDays
      .mockResolvedValueOnce([day("2026-11-20", "EUR", "10.00"), day("2026-11-20", "EUR", "5.00", { platform: "GOOGLE" }), day("2026-11-20", "USD", "7.00", { platform: "GOOGLE" })])
      .mockResolvedValueOnce([]);
    const out = await run(chatTools(scope).adsSummary, {});
    expect(out).toMatchObject({ from: "2026-10-22", to: "2026-11-20", syncedThrough: { META: "2026-11-24", GOOGLE: "2026-11-20" } });
    expect(data.adsDays).toHaveBeenNthCalledWith(1, scope, { from: "2026-10-22", to: "2026-11-20" }, { META: META1, GOOGLE: G });
    expect((out.totals as { currency: string; spend: string }[]).map((t) => [t.currency, t.spend])).toEqual([["EUR", "15.00"], ["USD", "7.00"]]);
    const by = out.byPlatform as { platform: string; totals: { currency: string; spend: string }[] }[];
    expect(by.map((b) => [b.platform, b.totals.map((t) => [t.currency, t.spend])])).toEqual([
      ["META", [["EUR", "10.00"]]],
      ["GOOGLE", [["EUR", "5.00"], ["USD", "7.00"]]],
    ]);
    expect((out.days as { rows: unknown[][] }).rows.map((r) => r[1])).toEqual(["META", "GOOGLE", "GOOGLE"]);
  });

  it("a period past the last synced day ends there; one after it is as asked, not compared, and says so", async () => {
    data.liveAds.mockResolvedValue(ads(META1, G));
    data.syncedWindows.mockResolvedValue({ META: { from: "2026-06-01", through: "2026-11-24" }, GOOGLE: { from: "2026-06-01", through: "2026-11-20" } });
    expect(await run(chatTools(scope).adsSummary, { from: "2026-11-15", to: "2026-11-30" })).toMatchObject({ from: "2026-11-15", to: "2026-11-20", previousRange: { from: "2026-11-09", to: "2026-11-14" } });
    const late = await run(chatTools(scope).adsSummary, { from: "2026-11-23", to: "2026-11-23" });
    expect(late).toMatchObject({ from: "2026-11-23", previous: null, periodNote: ["Google Ads: its data ends 2026-11-20, so its later days aren't here."] });
  });

  it("a period cut short names the platform and day in all three tools; asked about one platform, the other doesn't cut it", async () => {
    perms.set = new Set(["ads.read", "crm.read"]);
    data.liveAds.mockResolvedValue(ads(META1, G));
    const t = chatTools(scope);
    const cut = "Google Ads is synced only through 2026-11-20, so the period ends there for every platform.";
    for (const asked of [{ from: "2026-11-15", to: "2026-11-24" }, {}]) {
      expect(await run(t.adsSummary, asked)).toMatchObject({ to: "2026-11-20", periodNote: [cut] });
      expect(await run(t.adCampaigns, asked)).toMatchObject({ to: "2026-11-20", periodNote: [cut] });
      expect((await run(chatTools(scope).revenuePerAdSpend, asked)).notes).toContain(cut);
    }
    expect(await run(t.adsSummary, { from: "2026-11-15", to: "2026-11-20" })).not.toHaveProperty("periodNote");
    data.adsDays.mockClear();
    const meta = await run(t.adsSummary, { from: "2026-11-15", to: "2026-11-24", platform: "META" });
    expect(meta).toMatchObject({ to: "2026-11-24", syncedThrough: { META: "2026-11-24" } });
    expect(meta).not.toHaveProperty("periodNote");
    expect(data.adsDays).toHaveBeenNthCalledWith(1, scope, { from: "2026-11-15", to: "2026-11-24" }, { META: META1 });
    await run(t.adCampaigns, { from: "2026-11-15", to: "2026-11-30", platform: "META" });
    expect(data.adsCampaigns).toHaveBeenLastCalledWith(scope, { from: "2026-11-15", to: "2026-11-24" }, { META: META1 });
    data.liveAds.mockResolvedValue(ads());
    expect(await run(chatTools(scope).adCampaigns, { platform: "GOOGLE" })).toEqual({ note: "Google Ads isn't connected or hasn't finished its first sync." });
  });

  it("a platform in its first sync is left out and named, before and after its first days are read; alone, it stays", async () => {
    perms.set = new Set(["ads.read", "crm.read"]);
    for (const [google, note] of [
      [{ ...G, syncedThrough: null }, "Google Ads is still being read for the first time, so it is left out."],
      [{ ...G, syncedThrough: "2026-07-20", firstSync: true }, "Google Ads is still being read for the first time (through 2026-07-20 so far), so it is left out."],
    ] as const) {
      data.liveAds.mockResolvedValue(ads(META1, google));
      data.adsDays.mockClear();
      const t = chatTools(scope);
      expect(await run(t.adsSummary, {})).toMatchObject({ to: "2026-11-24", syncedThrough: { META: "2026-11-24" }, leftOut: [note] });
      expect(data.adsDays).toHaveBeenNthCalledWith(1, scope, { from: "2026-10-26", to: "2026-11-24" }, { META: META1 });
      expect(await run(t.adCampaigns, {})).toMatchObject({ to: "2026-11-24", leftOut: [note] });
      const ratio = await run(t.revenuePerAdSpend, {});
      expect(data.shopRevenueOverSpend).toHaveBeenLastCalledWith(scope, { from: "2026-10-26", to: "2026-11-24" }, { META: META1 });
      expect(ratio.notes).toContain(note);
    }
    data.liveAds.mockResolvedValue(ads(NONE, { ...G, syncedThrough: "2026-07-20", firstSync: true }));
    expect(await run(chatTools(scope).adsSummary, {})).toMatchObject({ to: "2026-07-20", readingNote: ["Google Ads is still being read for the first time, through 2026-07-20 so far."] });
  });

  it("Google failing for over 3 days: left out with a note naming it; Meta's last synced day is in the range", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T10:00:00Z"));
    data.liveAds.mockResolvedValue(ads(META1, { ...G, oldestOkAt: "2026-11-21T03:00:00Z" }));
    const out = await run(chatTools(scope).adsSummary, {});
    const camps = await run(chatTools(scope).adCampaigns, {});
    vi.useRealTimers();
    expect(out).toMatchObject({ from: "2026-10-26", to: "2026-11-24", syncedThrough: { META: "2026-11-24" } });
    expect(data.adsDays).toHaveBeenNthCalledWith(1, scope, { from: "2026-10-26", to: "2026-11-24" }, { META: META1 });
    expect(out.leftOut).toEqual(["Google Ads has failed to sync for over 3 days (see Connections), so it is left out; it was synced through 2026-11-20."]);
    expect(camps.leftOut).toEqual(out.leftOut);
    expect(data.adsCampaigns).toHaveBeenCalledWith(scope, { from: "2026-10-26", to: "2026-11-24" }, { META: META1 });
  });

  it("Google in ERROR for under 3 days stays in; only Google, failing for long: the note alone", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T10:00:00Z"));
    data.liveAds.mockResolvedValue(ads(META1, { ...G, oldestOkAt: "2026-11-24T03:00:00Z" }));
    expect(await run(chatTools(scope).adsSummary, {})).not.toHaveProperty("leftOut");
    data.liveAds.mockResolvedValue(ads(NONE, { ...G, oldestOkAt: null }));
    const out = await run(chatTools(scope).adsSummary, {});
    vi.useRealTimers();
    expect(out).toEqual({ note: "Google Ads has failed to sync for over 3 days (see Connections), so it is left out; it was synced through 2026-11-20." });
  });

  it("adBudgets passes every platform's live sources and returns Google pacing as computed", async () => {
    data.liveAds.mockResolvedValue(ads(META1, G));
    const google = { platform: "GOOGLE", state: "ok", through: "2026-11-20", spent: "300.00", expected: "400.00", ratio: 0.75, status: "under", currency: "EUR", staleRateFrom: null };
    data.listBudgets.mockResolvedValue({ month: "2026-11", budgets: [{ platform: "GOOGLE", month: "2026-11", amount: "600.00", currency: "EUR", updatedAt: "x" }], pacing: [google], defaultCurrency: "EUR", platforms: ["META", "GOOGLE"] });
    const out = await run(chatTools(scope).adBudgets, { month: "2026-11" });
    expect(data.listBudgets).toHaveBeenCalledWith(scope, "2026-11", ads(META1, G));
    expect(out.pacing).toEqual([google]);
    expect(out).not.toHaveProperty("notes");
  });
});
