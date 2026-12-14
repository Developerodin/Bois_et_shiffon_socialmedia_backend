import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db/prisma";
import { adsSummary } from "@/server/data/ads-read";
import { saveRates } from "@/server/data/fx";
import { liveAds } from "@/server/data/sources";

/**
 * The /ads summary's report (plan 2026-12-14 ads report redesign, R2 Task 5): both periods in euros from one per-day
 * groupBy, the no-rate days of each, and the campaign counts. Without `report` the object is the one the weekly digest
 * has always had.
 */
let ws: string;
const scope = () => ({ workspaceId: ws, brandId: "sr-a" });
const GOOGLE_ID = "1234567890";
const RANGE = { from: "2026-11-09", to: "2026-11-15" };

async function source(kind: "META_ADS" | "GOOGLE_ADS", externalId: string, currency: string, syncedThrough = "2026-11-30") {
  return prisma.dataSource.create({
    data: { workspaceId: ws, brandId: "sr-a", kind, externalId, settings: { currency }, syncedThrough: new Date(`${syncedThrough}T00:00:00Z`) },
  });
}
async function day(platform: "META" | "GOOGLE", d: string, currency: string, spend: string, extra: { campaignId?: string; clicks?: number; purchases?: string; value?: string; accountId?: string } = {}) {
  const { campaignId = "c1", clicks = 2, purchases = "0", value = "0", accountId = platform === "META" ? "act_1" : GOOGLE_ID } = extra;
  await prisma.adDay.create({
    data: {
      workspaceId: ws, brandId: "sr-a", platform, accountId, campaignId, campaignName: `Campaign ${campaignId}`,
      day: new Date(`${d}T00:00:00Z`), currency, spend, impressions: 10, clicks, purchases, purchaseValue: value,
    },
  });
}

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ads-summary-report" } })).id;
  await prisma.brand.create({ data: { id: "sr-a", workspaceId: ws, slug: "sr-a", displayName: "sr-a" } });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
beforeEach(async () => {
  vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
  await prisma.adDay.deleteMany({});
  await prisma.adCampaign.deleteMany({});
  await prisma.dataSource.deleteMany({});
  await prisma.fxRate.deleteMany({});
});

/** INR Meta and EUR Google over both periods. */
async function seed() {
  await saveRates("INR", [{ day: "2026-11-02", perEur: "100" }, { day: "2026-11-09", perEur: "50" }]);
  await source("META_ADS", "act_1", "INR");
  await source("GOOGLE_ADS", GOOGLE_ID, "EUR");
  await day("META", "2026-11-03", "INR", "1000.00", { purchases: "1", value: "3000" });
  await day("META", "2026-11-10", "INR", "1000.00", { purchases: "2", value: "4000" });
  await day("META", "2026-11-10", "INR", "500.00", { campaignId: "c2", clicks: 3 });
  await day("GOOGLE", "2026-11-04", "EUR", "5.00");
  await day("GOOGLE", "2026-11-11", "EUR", "7.50", { purchases: "1.5", value: "30" });
}

describe("adsSummary report", () => {
  it("both periods in euros from one per-day groupBy, EUR first, with the counts", async () => {
    await seed();
    const spy = vi.spyOn(prisma.adDay, "groupBy");
    const out = await adsSummary(scope(), RANGE, { live: await liveAds(scope()), report: true });
    // One groupBy of figures over both periods (syncedWindows' first-day groupBy is not one).
    const figureReads = spy.mock.calls.filter(([a]) => (a as { by: string[] }).by.includes("currency"));
    expect(figureReads).toHaveLength(1);
    expect((figureReads[0][0] as { where: { day: unknown } }).where.day).toEqual({ gte: new Date("2026-11-02T00:00:00Z"), lte: new Date("2026-11-15T00:00:00Z") });
    expect(out.report).toEqual({
      now: [{ currency: "EUR", spend: "37.50", purchases: 3.5, purchaseValue: "110.00", roas: 2.93, costPerPurchase: "10.71", impressions: 30, clicks: 7, ctr: 0.2333, cpc: "5.36", cpm: "1250.00" }],
      previous: [{ currency: "EUR", spend: "15.00", purchases: 1, purchaseValue: "30.00", roas: 2, costPerPurchase: "15.00", impressions: 20, clicks: 4, ctr: 0.2, cpc: "3.75", cpm: "750.00" }],
      counts: { now: { campaigns: 3, active: 0 }, previous: { campaigns: 2, active: 0 } },
      noRate: { now: [], previous: [] },
      staleRateFrom: null,
    });
  });

  it("keeps the account-currency fields exactly as without report", async () => {
    await seed();
    const live = await liveAds(scope());
    const plain = await adsSummary(scope(), RANGE, { live });
    const { report, ...rest } = await adsSummary(scope(), RANGE, { live, report: true });
    expect(report).toBeDefined();
    expect(rest).toEqual(plain);
  });

  it("lists each period's no-rate days and leaves their rows out", async () => {
    await saveRates("INR", [{ day: "2026-11-10", perEur: "50" }]);
    await source("META_ADS", "act_1", "INR");
    await day("META", "2026-11-03", "INR", "1000.00"); // previous period, before the oldest rate
    await day("META", "2026-11-09", "INR", "1000.00"); // this period, before the oldest rate
    await day("META", "2026-11-10", "INR", "1000.00");
    const out = await adsSummary(scope(), RANGE, { live: await liveAds(scope()), report: true });
    expect(out.report!.noRate).toEqual({ now: ["2026-11-09"], previous: ["2026-11-03"] });
    expect(out.report!.now.map((f) => [f.currency, f.spend, f.clicks])).toEqual([["EUR", "20.00", 2]]);
    expect(out.report!.previous).toEqual([]);
  });

  it("names a stale rate from either period", async () => {
    await saveRates("INR", [{ day: "2026-10-30", perEur: "100" }]);
    await source("META_ADS", "act_1", "INR");
    await day("META", "2026-11-12", "INR", "1000.00");
    const out = await adsSummary(scope(), RANGE, { live: await liveAds(scope()), report: true });
    expect(out.report!.staleRateFrom).toBe("2026-10-30");
  });

  it("a currency the ECB doesn't publish is its own entry after EUR", async () => {
    await source("META_ADS", "act_1", "XAF");
    await source("GOOGLE_ADS", GOOGLE_ID, "EUR");
    await day("META", "2026-11-10", "XAF", "700.00");
    await day("GOOGLE", "2026-11-10", "EUR", "5.00");
    const out = await adsSummary(scope(), RANGE, { live: await liveAds(scope()), report: true });
    expect(out.report!.now.map((f) => [f.currency, f.spend])).toEqual([["EUR", "5.00"], ["XAF", "700.00"]]);
  });
});

describe("adsSummary counts", () => {
  it("a campaign that spent only in the previous period counts there only; zero spend never counts", async () => {
    await source("META_ADS", "act_1", "EUR");
    await day("META", "2026-11-03", "EUR", "5.00", { campaignId: "old" });
    await day("META", "2026-11-10", "EUR", "5.00", { campaignId: "new" });
    await day("META", "2026-11-11", "EUR", "0.00", { campaignId: "idle" });
    const out = await adsSummary(scope(), RANGE, { live: await liveAds(scope()), report: true });
    expect(out.report!.counts).toEqual({ now: { campaigns: 1, active: 0 }, previous: { campaigns: 1, active: 0 } });
  });

  it("active: spent on each platform's own last day held in the period", async () => {
    await source("META_ADS", "act_1", "EUR", "2026-11-15");
    await source("GOOGLE_ADS", GOOGLE_ID, "EUR", "2026-11-12"); // Google lags: its last day held is the 12th
    await day("META", "2026-11-15", "EUR", "5.00", { campaignId: "m1" });
    await day("META", "2026-11-12", "EUR", "5.00", { campaignId: "m2" }); // not Meta's last day
    await day("GOOGLE", "2026-11-12", "EUR", "5.00", { campaignId: "g1" });
    await day("GOOGLE", "2026-11-12", "EUR", "5.00", { campaignId: "g2" });
    await day("META", "2026-11-08", "EUR", "5.00", { campaignId: "m1" }); // the previous period's last day
    const out = await adsSummary(scope(), RANGE, { live: await liveAds(scope()), report: true });
    expect(out.report!.counts.now).toEqual({ campaigns: 4, active: 3 });
    expect(out.report!.counts.previous).toEqual({ campaigns: 1, active: 1 });
  });

  it("active is null when every platform's last day held is before the period", async () => {
    await source("META_ADS", "act_1", "EUR", "2026-11-05");
    await day("META", "2026-11-05", "EUR", "5.00");
    const out = await adsSummary(scope(), RANGE, { live: await liveAds(scope()), report: true });
    expect(out.report!.counts).toEqual({ now: { campaigns: 0, active: null }, previous: { campaigns: 1, active: 1 } });
  });

  it("a REMOVED campaign that spent counts", async () => {
    await source("META_ADS", "act_1", "EUR", "2026-11-15");
    await day("META", "2026-11-15", "EUR", "5.00", { campaignId: "gone" });
    await prisma.adCampaign.create({ data: { workspaceId: ws, brandId: "sr-a", platform: "META", accountId: "act_1", campaignId: "gone", name: "Gone", status: "REMOVED", platformStatus: "DELETED", readAt: new Date() } });
    const out = await adsSummary(scope(), RANGE, { live: await liveAds(scope()), report: true });
    expect(out.report!.counts.now).toEqual({ campaigns: 1, active: 1 });
  });

  it("a switched-off account's campaigns don't count", async () => {
    await source("META_ADS", "act_1", "EUR", "2026-11-15");
    await prisma.dataSource.updateMany({ data: { status: "OFF" } });
    await day("META", "2026-11-15", "EUR", "5.00");
    const out = await adsSummary(scope(), RANGE, { live: await liveAds(scope()), report: true });
    expect(out.report!.counts).toEqual({ now: { campaigns: 0, active: null }, previous: { campaigns: 0, active: null } });
  });
});

describe("adsSummary without report (the weekly digest's object)", () => {
  it("deep-equals the object from before the report", async () => {
    await seed();
    const out = await adsSummary(scope(), RANGE, { live: await liveAds(scope()) });
    expect(out).toEqual(DIGEST_FIXTURE);
  });
});

// Recorded from adsSummary at ad66e87 (before R2) over seed() and RANGE.
const DIGEST_FIXTURE = {
  totals: [
    { currency: "EUR", spend: "7.50", purchases: 1.5, purchaseValue: "30.00", roas: 4, costPerPurchase: "5.00" },
    { currency: "INR", spend: "1500.00", purchases: 2, purchaseValue: "4000.00", roas: 2.67, costPerPurchase: "750.00" },
  ],
  previous: [
    { currency: "EUR", spend: "5.00", purchases: 0, purchaseValue: "0.00", roas: 0, costPerPurchase: null },
    { currency: "INR", spend: "1000.00", purchases: 1, purchaseValue: "3000.00", roas: 3, costPerPurchase: "1000.00" },
  ],
  previousRange: { from: "2026-11-02", to: "2026-11-08" },
  byPlatform: [
    {
      platform: "META",
      totals: [{ currency: "INR", spend: "1500.00", purchases: 2, purchaseValue: "4000.00", roas: 2.67, costPerPurchase: "750.00" }],
      previous: [{ currency: "INR", spend: "1000.00", purchases: 1, purchaseValue: "3000.00", roas: 3, costPerPurchase: "1000.00" }],
      previousCovered: false,
    },
    {
      platform: "GOOGLE",
      totals: [{ currency: "EUR", spend: "7.50", purchases: 1.5, purchaseValue: "30.00", roas: 4, costPerPurchase: "5.00" }],
      previous: [{ currency: "EUR", spend: "5.00", purchases: 0, purchaseValue: "0.00", roas: 0, costPerPurchase: null }],
      previousCovered: false,
    },
  ],
  previousCovered: false,
};
