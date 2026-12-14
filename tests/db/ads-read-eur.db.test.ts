import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/server/db/prisma";
import { adsCampaigns, adsDays, adsDaysInEur, eurList, foldAdsDays, toEur } from "@/server/data/ads-read";
import { saveRates } from "@/server/data/fx";
import { liveAds } from "@/server/data/sources";

/**
 * The /ads report in euros (plan 2026-12-14 ads report redesign, R2 Task 4, with the owner's change the same day:
 * admin-set rates, not the ECB's). eurList gives one entry per currency and day from CurrencyRate (the latest
 * effectiveFrom on or before the day), toEur converts adsDays rows with it, eurJoin does the same inside the campaign
 * SQL. EUR is always in the list at 1; a row with no rate stays in its own currency.
 */
let ws: string;
const scope = () => ({ workspaceId: ws, brandId: "eur-a" });

const rate = (currency: string, perEur: string, effectiveFrom: string) =>
  prisma.currencyRate.create({ data: { currency, perEur, effectiveFrom: new Date(`${effectiveFrom}T00:00:00Z`) } });
async function source(externalId: string, currency: string, syncedThrough = "2026-11-30") {
  return prisma.dataSource.create({
    data: { workspaceId: ws, brandId: "eur-a", kind: "META_ADS", externalId, settings: { currency }, syncedThrough: new Date(`${syncedThrough}T00:00:00Z`) },
  });
}
async function day(accountId: string, d: string, currency: string, spend: string, extra: { campaignId?: string; clicks?: number; impressions?: number; purchases?: string; value?: string } = {}) {
  const { campaignId = "c1", clicks = 2, impressions = 10, purchases = "0", value = "0" } = extra;
  await prisma.adDay.create({
    data: {
      workspaceId: ws, brandId: "eur-a", platform: "META", accountId, campaignId, campaignName: `Campaign ${campaignId}`,
      day: new Date(`${d}T00:00:00Z`), currency, spend, impressions, clicks, purchases, purchaseValue: value,
    },
  });
}

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ads-eur" } })).id;
  await prisma.brand.create({ data: { id: "eur-a", workspaceId: ws, slug: "eur-a", displayName: "eur-a" } });
});
beforeEach(async () => {
  await prisma.adDay.deleteMany({});
  await prisma.adCampaign.deleteMany({});
  await prisma.dataSource.deleteMany({});
  await prisma.fxRate.deleteMany({});
  await prisma.currencyRate.deleteMany({});
});

describe("eurList", () => {
  it("EUR at 1 every day; a currency from its effective day on, the latest change winning; none before the first or for a currency without one", async () => {
    await rate("INR", "98", "2026-11-07");
    await rate("INR", "90", "2026-11-09");
    const list = await eurList(["INR", "EUR", "USD"], { from: "2026-11-06", to: "2026-11-10" });
    const of = (c: string) => list.filter((e) => e.currency === c).map((e) => [e.day, e.perEur, e.rateDay]);
    expect(of("EUR").map(([d, p, r]) => [d, p, r])).toEqual(["06", "07", "08", "09", "10"].map((d) => [`2026-11-${d}`, "1", null]));
    // The day before the first effective day has none; each effective day takes its own rate; days after keep it.
    expect(of("INR")).toEqual([
      ["2026-11-07", "98", "2026-11-07"],
      ["2026-11-08", "98", "2026-11-07"],
      ["2026-11-09", "90", "2026-11-09"],
      ["2026-11-10", "90", "2026-11-09"],
    ]);
    expect(of("USD")).toEqual([]);
  });

  it("never asks the ECB table: an ECB rate alone gives no entry", async () => {
    await saveRates("INR", [{ day: "2026-11-09", perEur: "50" }]);
    expect((await eurList(["INR"], { from: "2026-11-09", to: "2026-11-09" })).filter((e) => e.currency === "INR")).toEqual([]);
  });
});

describe("toEur and adsDaysInEur", () => {
  it("a rate change mid-range: earlier days keep the old rate; counts unchanged", async () => {
    await rate("INR", "100", "2000-01-01");
    await rate("INR", "50", "2026-11-09");
    await source("act_in", "INR");
    await day("act_in", "2026-11-08", "INR", "1000.00", { purchases: "1", value: "5000" }); // 100
    await day("act_in", "2026-11-09", "INR", "1000.00", { purchases: "2", value: "5000" }); // 50, from its effective day
    const out = await adsDaysInEur(scope(), { from: "2026-11-08", to: "2026-11-09" }, await liveAds(scope()));
    expect(out.rows.map((r) => [r.day, r.currency, r.spend.toFixed(2), r.purchaseValue.toFixed(2), r.clicks, r.impressions, r.purchases.toNumber()])).toEqual([
      ["2026-11-08", "EUR", "10.00", "50.00", 2, 10, 1],
      ["2026-11-09", "EUR", "20.00", "100.00", 2, 10, 2],
    ]);
    expect(out.noRate).toEqual([]);
    expect([out.rateDays.get("2026-11-08"), out.rateDays.get("2026-11-09")]).toEqual(["2000-01-01", "2026-11-09"]);
    expect(foldAdsDays(out.rows)).toEqual([
      { currency: "EUR", spend: "30.00", purchases: 3, purchaseValue: "150.00", roas: 5, costPerPurchase: "10.00", impressions: 20, clicks: 4, ctr: 0.2, cpc: "7.50", cpm: "1500.00" },
    ]);
  });

  it("a EUR account and an INR account on one day become one EUR row", async () => {
    await rate("INR", "50", "2000-01-01");
    await source("act_in", "INR");
    await source("act_eu", "EUR");
    await day("act_in", "2026-11-09", "INR", "1000.00");
    await day("act_eu", "2026-11-09", "EUR", "5.00");
    const out = await adsDaysInEur(scope(), { from: "2026-11-09", to: "2026-11-09" }, await liveAds(scope()));
    expect(out.rows.map((r) => [r.currency, r.spend.toFixed(2), r.clicks])).toEqual([["EUR", "25.00", 4]]);
  });

  it("a day before a currency's first rate stays in its own currency and is listed; the EUR figures are the rated days'", async () => {
    await rate("INR", "100", "2026-11-02");
    await source("act_in", "INR");
    await day("act_in", "2026-11-01", "INR", "9999.00", { clicks: 50, impressions: 500 }); // the day before
    await day("act_in", "2026-11-02", "INR", "1000.00", { clicks: 4, impressions: 40 }); // the effective day
    const out = await adsDaysInEur(scope(), { from: "2026-10-30", to: "2026-11-02" }, await liveAds(scope()));
    expect(out.noRate).toEqual(["2026-11-01"]);
    expect(foldAdsDays(out.rows).map((f) => [f.currency, f.spend, f.clicks, f.cpc])).toEqual([["EUR", "10.00", 4, "2.50"], ["INR", "9999.00", 50, "199.98"]]);
  });

  it("a currency with no rate at all is its own entry beside the euros, never folded in", async () => {
    await rate("INR", "50", "2000-01-01");
    await source("act_in", "INR");
    await source("act_us", "USD");
    await day("act_in", "2026-11-09", "INR", "1000.00");
    await day("act_us", "2026-11-09", "USD", "700.00");
    const out = await adsDaysInEur(scope(), { from: "2026-11-09", to: "2026-11-09" }, await liveAds(scope()));
    expect(foldAdsDays(out.rows).map((f) => [f.currency, f.spend])).toEqual([["EUR", "20.00"], ["USD", "700.00"]]);
    expect(out.noRate).toEqual(["2026-11-09"]);
  });

  it("toEur is pure: the same rows and list give the same answer as the DB path", async () => {
    await rate("INR", "50", "2000-01-01");
    await source("act_in", "INR");
    await day("act_in", "2026-11-09", "INR", "1000.00");
    const range = { from: "2026-11-09", to: "2026-11-09" };
    const live = await liveAds(scope());
    const rows = await adsDays(scope(), range, live);
    expect(toEur(rows, await eurList(["INR"], range)).rows).toEqual((await adsDaysInEur(scope(), range, live)).rows);
  });
});

describe("eurJoin in the campaign SQL", () => {
  const report = (range: { from: string; to: string }) => liveAds(scope()).then((live) => adsCampaigns(scope(), range, live, undefined, new Date(), { report: true }));

  it("keeps a EUR account's rows (joined at 1) beside an INR account's converted ones", async () => {
    await rate("INR", "50", "2000-01-01");
    await source("act_in", "INR");
    await source("act_eu", "EUR");
    await day("act_in", "2026-11-09", "INR", "1000.00", { campaignId: "in1" });
    await day("act_eu", "2026-11-09", "EUR", "5.00", { campaignId: "eu1" });
    expect((await report({ from: "2026-11-09", to: "2026-11-09" })).map((c) => [c.campaignId, c.currency, c.spend])).toEqual([["in1", "EUR", "20.00"], ["eu1", "EUR", "5.00"]]);
  });

  it("the SQL total equals the JS total to the cent, near a half cent", async () => {
    // 1/3 + 1/6 + 0.005 = 0.505: a truncated division on either side would round to 0.50.
    await rate("INR", "3", "2026-11-02");
    await rate("INR", "6", "2026-11-03");
    await rate("INR", "2", "2026-11-04");
    await source("act_in", "INR");
    await day("act_in", "2026-11-02", "INR", "1.00");
    await day("act_in", "2026-11-03", "INR", "1.00");
    await day("act_in", "2026-11-04", "INR", "0.01");
    const range = { from: "2026-11-02", to: "2026-11-04" };
    const [sql] = await report(range);
    const [js] = foldAdsDays((await adsDaysInEur(scope(), range, await liveAds(scope()))).rows);
    expect([sql.spend, js.spend]).toEqual(["0.51", "0.51"]);
  });

  it("a campaign's days without a rate are its own row in its currency; a currency with none at all too", async () => {
    await rate("INR", "100", "2026-11-02");
    await source("act_in", "INR");
    await source("act_us", "USD");
    await day("act_in", "2026-11-01", "INR", "9999.00");
    await day("act_in", "2026-11-02", "INR", "1000.00");
    await day("act_us", "2026-11-02", "USD", "700.00", { campaignId: "us1" });
    expect((await report({ from: "2026-10-30", to: "2026-11-02" })).map((c) => [c.campaignId, c.currency, c.spend])).toEqual([
      ["c1", "EUR", "10.00"], ["c1", "INR", "9999.00"], ["us1", "USD", "700.00"],
    ]);
  });

  it("without report the campaign rows stay in the account currency", async () => {
    await rate("INR", "50", "2000-01-01");
    await source("act_in", "INR");
    await day("act_in", "2026-11-09", "INR", "1000.00");
    const rows = await adsCampaigns(scope(), { from: "2026-11-09", to: "2026-11-09" }, await liveAds(scope()));
    expect(rows.map((c) => [c.currency, c.spend])).toEqual([["INR", "1000.00"]]);
  });
});
