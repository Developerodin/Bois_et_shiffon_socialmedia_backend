import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db/prisma";
import { adsCampaigns, adsDays, adsExportRows, adsSummary, EXPORT_COLUMNS, shopRevenueOverSpend } from "@/server/data/ads-read";
import { listBudgets } from "@/server/data/budgets";
import { saveRates } from "@/server/data/fx";
import { askedAds, listDataSources, liveAds } from "@/server/data/sources";

/** Meta and Google Ads side by side in AdDay: per-platform reads, export, budgets and pacing (Google Ads plan, Task 6). */
let ws: string;
const scope = () => ({ workspaceId: ws, brandId: "pl-a" });
const GOOGLE_ID = "1234567890";
const MONTH = "2026-10";

async function source(kind: "META_ADS" | "GOOGLE_ADS", externalId: string, syncedThrough: string | null, currency = "EUR", brandId = "pl-a") {
  return prisma.dataSource.create({
    data: { workspaceId: ws, brandId, kind, externalId, settings: { currency }, syncedThrough: syncedThrough ? new Date(`${syncedThrough}T00:00:00Z`) : null },
  });
}
async function day(platform: "META" | "GOOGLE", d: string, spend: string, extra: { currency?: string; campaignId?: string; purchases?: string; value?: string; brandId?: string } = {}) {
  const { currency = "EUR", campaignId = "c1", purchases = "0", value = "0", brandId = "pl-a" } = extra;
  await prisma.adDay.create({
    data: {
      workspaceId: ws, brandId, platform, accountId: platform === "META" ? "act_1" : GOOGLE_ID, campaignId: `${platform}-${campaignId}`, campaignName: `${platform} ${campaignId}`,
      day: new Date(`${d}T00:00:00Z`), currency, spend, impressions: 10, clicks: 2, purchases, purchaseValue: value,
    },
  });
}
const budget = (platform: "META" | "GOOGLE", amount: string, currency = "EUR") =>
  prisma.adBudget.create({ data: { workspaceId: ws, brandId: "pl-a", platform, month: new Date(`${MONTH}-01T00:00:00Z`), amount, currency, updatedByUserId: "u1" } });

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ads-platforms" } })).id;
  for (const id of ["pl-a", "pl-b"]) {
    await prisma.brand.create({ data: { id, workspaceId: ws, slug: id, displayName: id } });
    await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: id, websiteUrl: `https://${id}.test`, timeZone: "UTC" } });
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
  await prisma.adBudget.deleteMany({});
  await prisma.adDay.deleteMany({});
  await prisma.dataSource.deleteMany({});
  await prisma.shopOrder.deleteMany({});
  await prisma.fxRate.deleteMany({});
});

describe("ads reads over both platforms", () => {
  it("one platform asked for: its figures only, both without one, none for an unknown one", async () => {
    await day("META", "2026-11-01", "10.00");
    await day("GOOGLE", "2026-11-01", "5.50");
    await source("META_ADS", "act_1", "2026-11-30");
    await source("GOOGLE_ADS", GOOGLE_ID, "2026-11-30");
    const all = await liveAds(scope());
    const spend = async (q: string) => (await adsSummary(scope(), { from: "2026-11-01", to: "2026-11-01" }, { live: askedAds(all, new URLSearchParams(q)), ratioLive: all })).totals[0]?.spend;
    expect([await spend("platform=META"), await spend("platform=GOOGLE"), await spend(""), await spend("platform=TIKTOK")]).toEqual(["10.00", "5.50", "15.50", undefined]);
  });

  it("summary: totals add the platforms within a currency, byPlatform splits them, two currencies never added, other brands never", async () => {
    await day("META", "2026-11-01", "10.00", { purchases: "2", value: "40" });
    await day("GOOGLE", "2026-11-01", "5.50", { purchases: "1.50", value: "20" });
    await day("GOOGLE", "2026-11-02", "3.00", { currency: "USD", campaignId: "c2" });
    await day("GOOGLE", "2026-10-31", "7.00"); // the previous period
    await day("GOOGLE", "2026-11-01", "999.00", { brandId: "pl-b" });
    await source("META_ADS", "act_1", "2026-11-30");
    await source("GOOGLE_ADS", GOOGLE_ID, "2026-11-30");
    const out = await adsSummary(scope(), { from: "2026-11-01", to: "2026-11-02" }, { live: await liveAds(scope()) });
    expect(out.totals).toEqual([
      { currency: "EUR", spend: "15.50", purchases: 3.5, purchaseValue: "60.00", roas: 3.87, costPerPurchase: "4.43" },
      { currency: "USD", spend: "3.00", purchases: 0, purchaseValue: "0.00", roas: 0, costPerPurchase: null },
    ]);
    expect(out.previous).toEqual([{ currency: "EUR", spend: "7.00", purchases: 0, purchaseValue: "0.00", roas: 0, costPerPurchase: null }]);
    expect(out.byPlatform).toEqual([
      { platform: "META", totals: [{ currency: "EUR", spend: "10.00", purchases: 2, purchaseValue: "40.00", roas: 4, costPerPurchase: "5.00" }], previous: [], previousCovered: false },
      {
        platform: "GOOGLE",
        totals: [
          { currency: "EUR", spend: "5.50", purchases: 1.5, purchaseValue: "20.00", roas: 3.64, costPerPurchase: "3.67" },
          { currency: "USD", spend: "3.00", purchases: 0, purchaseValue: "0.00", roas: 0, costPerPurchase: null },
        ],
        previous: [{ currency: "EUR", spend: "7.00", purchases: 0, purchaseValue: "0.00", roas: 0, costPerPurchase: null }],
        previousCovered: false,
      },
    ]);
  });

  it("summary: a range past the last synced day ends there, and is compared with as many days", async () => {
    for (const d of ["2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07", "2026-11-08", "2026-11-09", "2026-11-10", "2026-11-11"]) await day("META", d, "10.00");
    await source("META_ADS", "act_1", "2026-11-11");
    // Asked for 8 to 14: 4 days are there, so 4 days before them, not 7.
    const out = await adsSummary(scope(), { from: "2026-11-08", to: "2026-11-14" }, { live: await liveAds(scope()) });
    expect(out).toMatchObject({ previousRange: { from: "2026-11-04", to: "2026-11-07" }, totals: [{ spend: "40.00" }], previous: [{ spend: "40.00" }] });
  });

  it("campaigns carry their platform; the export names the platform in its last column", async () => {
    await day("META", "2026-11-01", "10.00");
    await day("GOOGLE", "2026-11-01", "20.00");
    await source("META_ADS", "act_1", "2026-11-30");
    await source("GOOGLE_ADS", GOOGLE_ID, "2026-11-30");
    const live = await liveAds(scope());
    expect((await adsCampaigns(scope(), { from: "2026-11-01", to: "2026-11-01" }, live)).map((c) => [c.platform, c.accountId, c.spend])).toEqual([
      ["GOOGLE", GOOGLE_ID, "20.00"],
      ["META", "act_1", "10.00"],
    ]);
    expect(EXPORT_COLUMNS.at(-1)!.key).toBe("platform");
    const rows = await adsExportRows(scope(), { from: "2026-11-01", to: "2026-11-01" }, live);
    expect(rows.map((r) => [r.account, r.platform])).toEqual([["123-456-7890", "Google Ads"], ["act_1", "Meta Ads"]]);
  });

  it("adsDays: each platform clipped to its own synced day, so a stalled Google source doesn't cut Meta's days", async () => {
    for (const d of ["2026-11-01", "2026-11-02", "2026-11-03"]) {
      await day("META", d, "1.00");
      await day("GOOGLE", d, "2.00");
    }
    await source("META_ADS", "act_1", "2026-11-03");
    await source("GOOGLE_ADS", GOOGLE_ID, "2026-11-01");
    const range = { from: "2026-11-01", to: "2026-11-03" };
    const rows = await adsDays(scope(), range, await liveAds(scope()));
    expect(rows.map((r) => [r.day, r.platform])).toEqual([
      ["2026-11-01", "META"], ["2026-11-01", "GOOGLE"], ["2026-11-02", "META"], ["2026-11-03", "META"],
    ]);
    // Google not synced yet: no Google days, Meta's all there; nothing live at all: no rows, no query.
    await prisma.dataSource.updateMany({ where: { kind: "GOOGLE_ADS" }, data: { syncedThrough: null } });
    expect((await adsDays(scope(), range, await liveAds(scope()))).map((r) => r.platform)).toEqual(["META", "META", "META"]);
    expect(await adsDays(scope(), range, {})).toEqual([]);
  });

  it("campaigns with live sources (the chat): only live accounts, each platform clipped to its own synced day", async () => {
    for (const d of ["2026-11-01", "2026-11-02"]) {
      await day("META", d, "1.00");
      await day("GOOGLE", d, "2.00");
    }
    await prisma.adDay.create({
      data: { workspaceId: ws, brandId: "pl-a", platform: "META", accountId: "act_off", campaignId: "off", campaignName: "Off", day: new Date("2026-11-01T00:00:00Z"),
        currency: "EUR", spend: "50", impressions: 1, clicks: 1, purchases: "0", purchaseValue: "0" },
    });
    await source("META_ADS", "act_1", "2026-11-02");
    await source("GOOGLE_ADS", GOOGLE_ID, "2026-11-01");
    const range = { from: "2026-11-01", to: "2026-11-02" };
    const rows = await adsCampaigns(scope(), range, await liveAds(scope()));
    expect(rows.map((c) => [c.platform, c.accountId, c.spend])).toEqual([["GOOGLE", GOOGLE_ID, "2.00"], ["META", "act_1", "2.00"]]); // a spend tie: by account id
    expect(await adsCampaigns(scope(), range, {})).toEqual([]);
  });

  it("liveAds: the oldest last good sync of the live sources, whatever their status; none yet (first backfill) gives nothing; one in ERROR that never synced gives null", async () => {
    await source("META_ADS", "act_1", "2026-11-02");
    const g = await source("GOOGLE_ADS", GOOGLE_ID, "2026-11-01");
    expect(await liveAds(scope())).toEqual({
      META: { externalIds: ["act_1"], syncedThrough: "2026-11-02", offCount: 0 },
      GOOGLE: { externalIds: [GOOGLE_ID], syncedThrough: "2026-11-01", offCount: 0 },
    });
    await prisma.dataSource.update({ where: { id: g.id }, data: { lastResult: { at: "2026-11-05T03:00:00Z", okAt: "2026-11-02T03:00:00Z", reason: "rate_limited", count: 0, error: "x" } } });
    expect((await liveAds(scope())).GOOGLE.oldestOkAt).toBe("2026-11-02T03:00:00Z"); // not in ERROR, still counted
    await prisma.dataSource.update({ where: { id: g.id }, data: { status: "ERROR", lastResult: { at: "2026-11-05T03:00:00Z", okAt: null, reason: "reconnect", count: 0, error: "x" } } });
    expect((await liveAds(scope())).GOOGLE.oldestOkAt).toBeNull();
    expect((await liveAds(scope())).META).not.toHaveProperty("oldestOkAt");
  });

  it("shop revenue ÷ spend: both sides over the days every platform holds, else none", async () => {
    const order = (d: string) => prisma.shopOrder.create({
      data: { workspaceId: ws, brandId: "pl-a", connectionId: "c", shopifyId: `o-${d}`, name: "#1", processedAt: new Date(`${d}T10:00:00Z`), test: false,
        currency: "EUR", netSales: "600", discounts: "0", shipping: "0", taxes: "0", taxesIncluded: false, total: "600", refunded: "0", shopifyUpdatedAt: new Date(`${d}T10:00:00Z`) },
    });
    // Meta's stored days start on the 3rd, Google's end on the 5th.
    for (const d of ["2026-10-01", "2026-10-03", "2026-10-06"]) await order(d);
    for (const d of ["2026-10-03", "2026-10-06"]) await day("META", d, "100");
    await day("GOOGLE", "2026-10-01", "100");
    const meta = await source("META_ADS", "act_1", "2026-10-10");
    await prisma.dataSource.update({ where: { id: meta.id }, data: { settings: { currency: "EUR", history: { through: "2026-10-03" } } } });
    const google = await source("GOOGLE_ADS", GOOGLE_ID, "2026-10-05");
    const range = { from: "2026-10-01", to: "2026-10-10" };
    expect(await shopRevenueOverSpend(scope(), range)).toMatchObject({ ratio: 6, days: { from: "2026-10-03", to: "2026-10-05" } });
    // Days Meta never gave: their orders would count without their spend, so both sides start after them.
    const skipped = (from: string, to: string) => prisma.dataSource.update({ where: { id: meta.id }, data: { settings: { currency: "EUR", history: { through: "2026-09-01", start: "2026-09-01", skipped: [{ from, to }] } } } });
    await skipped("2026-09-28", "2026-10-02");
    expect(await shopRevenueOverSpend(scope(), range)).toMatchObject({ ratio: 6, days: { from: "2026-10-03", to: "2026-10-05" } });
    await skipped("2026-10-03", "2026-10-09");
    expect(await shopRevenueOverSpend(scope(), range)).toMatchObject({ ratio: null, why: "not_synced", days: null });
    await skipped("2026-09-01", "2026-09-07");
    expect(await shopRevenueOverSpend(scope(), range)).toMatchObject({ days: { from: "2026-10-01", to: "2026-10-05" } });
    await prisma.dataSource.update({ where: { id: meta.id }, data: { settings: { currency: "EUR", history: { through: "2026-10-03" } } } });
    expect(await shopRevenueOverSpend(scope(), { from: "2026-10-06", to: "2026-10-10" })).toMatchObject({ ratio: null, why: "not_synced", days: null });
    await prisma.dataSource.update({ where: { id: google.id }, data: { syncedThrough: null } }); // its first sync still running
    expect(await shopRevenueOverSpend(scope(), range)).toMatchObject({ ratio: null, why: "not_synced" });
  });

  it("shop revenue ÷ spend counts both platforms' live spend", async () => {
    await source("META_ADS", "act_1", "2026-10-10");
    await source("GOOGLE_ADS", GOOGLE_ID, "2026-10-10");
    await day("META", "2026-10-03", "100");
    await day("GOOGLE", "2026-10-03", "100");
    await prisma.shopOrder.create({
      data: { workspaceId: ws, brandId: "pl-a", connectionId: "c", shopifyId: "o-1", name: "#1", processedAt: new Date("2026-10-03T10:00:00Z"), test: false,
        currency: "EUR", netSales: "600", discounts: "0", shipping: "0", taxes: "0", taxesIncluded: false, total: "600", refunded: "0", shopifyUpdatedAt: new Date("2026-10-03T10:00:00Z") },
    });
    expect(await shopRevenueOverSpend(scope(), { from: "2026-10-01", to: "2026-10-10" })).toMatchObject({ ratio: 3, currency: "EUR" });
  });
});

describe("Google Ads switched off", () => {
  it("hides the stored Google rows everywhere people read them; Meta's stay", async () => {
    vi.stubEnv("GOOGLE_ADS_ENABLED", "");
    await source("META_ADS", "act_1", "2026-11-02");
    await source("GOOGLE_ADS", GOOGLE_ID, "2026-11-02", "GBP");
    await day("META", "2026-11-01", "10.00");
    await day("GOOGLE", "2026-11-01", "20.00");
    const range = { from: "2026-11-01", to: "2026-11-02" };
    const live = await liveAds(scope());
    const sum = await adsSummary(scope(), range, { live });
    expect(sum.totals.map((t) => t.spend)).toEqual(["10.00"]);
    expect(sum.byPlatform.map((b) => b.platform)).toEqual(["META"]);
    expect((await adsCampaigns(scope(), range, live)).map((c) => c.platform)).toEqual(["META"]);
    expect((await adsExportRows(scope(), range, live)).map((r) => r.platform)).toEqual(["Meta Ads"]);
    expect(live.GOOGLE).toEqual({ externalIds: [], syncedThrough: null, offCount: 0 });
    expect((await adsDays(scope(), range, live)).map((r) => r.platform)).toEqual(["META"]);
    expect((await listDataSources(scope(), new Set(["ads.read"]))).map((s) => s.kind)).toEqual(["META_ADS"]);
    await prisma.dataSource.deleteMany({ where: { kind: "META_ADS" } });
    expect((await listBudgets(scope(), MONTH)).defaultCurrency).toBe("EUR"); // not the hidden Google account's GBP
  });

  it("budgets list only Meta as a platform to show, so the web hides Google's budget box; on again → both", async () => {
    vi.stubEnv("GOOGLE_ADS_ENABLED", "");
    expect((await listBudgets(scope(), MONTH)).platforms).toEqual(["META"]);
    vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
    expect((await listBudgets(scope(), MONTH)).platforms).toEqual(["META", "GOOGLE"]);
  });
});

describe("budgets per platform", () => {
  // October: 31 days. 3,100 a month = 100 a day.
  it("Google pacing from Google's own spend and synced day; Meta's numbers unchanged beside it", async () => {
    await source("META_ADS", "act_1", "2026-10-10");
    await source("GOOGLE_ADS", GOOGLE_ID, "2026-10-05");
    await day("META", "2026-10-04", "1000");
    await day("GOOGLE", "2026-10-04", "250");
    await day("GOOGLE", "2026-10-08", "999"); // after Google's synced day: not counted
    await budget("META", "3100");
    await budget("GOOGLE", "3100");
    const { pacing } = await listBudgets(scope(), MONTH);
    expect(pacing).toEqual([
      { platform: "META", state: "ok", through: "2026-10-10", spent: "1000.00", expected: "1000.00", ratio: 1, status: "on", currency: "EUR", staleRateFrom: null },
      { platform: "GOOGLE", state: "ok", through: "2026-10-05", spent: "250.00", expected: "500.00", ratio: 0.5, status: "under", currency: "EUR", staleRateFrom: null },
    ]);
  });

  it("a Google currency with no rate → Google no_rate, Meta still ok; Google unsynced → no_data", async () => {
    await source("META_ADS", "act_1", "2026-10-10");
    const g = await source("GOOGLE_ADS", GOOGLE_ID, "2026-10-10", "GBP");
    await day("META", "2026-10-04", "1000");
    await day("GOOGLE", "2026-10-04", "100", { currency: "GBP" });
    await budget("META", "3100");
    await budget("GOOGLE", "3100");
    expect((await listBudgets(scope(), MONTH)).pacing.map((p) => [p.platform, p.state])).toEqual([["META", "ok"], ["GOOGLE", "no_rate"]]);
    await saveRates("GBP", [{ day: "2026-10-01", perEur: "0.5" }]);
    expect((await listBudgets(scope(), MONTH)).pacing[1]).toMatchObject({ platform: "GOOGLE", state: "ok", spent: "200.00" });
    await prisma.dataSource.update({ where: { id: g.id }, data: { syncedThrough: null } });
    expect((await listBudgets(scope(), MONTH)).pacing[1]).toEqual({ platform: "GOOGLE", state: "no_data" });
  });

  it("platforms: only the asked platform's pacing is computed (the alert job's own)", async () => {
    await source("META_ADS", "act_1", "2026-10-10");
    await budget("META", "3100");
    await budget("GOOGLE", "3100");
    const out = await listBudgets(scope(), MONTH, undefined, { platforms: ["META"] });
    expect(out.budgets.map((b) => b.platform)).toEqual(["META", "GOOGLE"]);
    expect(out.pacing.map((p) => p.platform)).toEqual(["META"]);
  });

  it("default currency: the Meta account's, else the Google one's", async () => {
    await source("GOOGLE_ADS", GOOGLE_ID, null, "GBP");
    expect((await listBudgets(scope(), MONTH)).defaultCurrency).toBe("GBP");
    await source("META_ADS", "act_1", null, "INR");
    expect((await listBudgets(scope(), MONTH)).defaultCurrency).toBe("INR");
  });
});
