import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/server/db/prisma";
import { adsCampaigns, adsDays, adsDaysInEur, eurList, foldAdsDays, toEur } from "@/server/data/ads-read";
import { saveRates } from "@/server/data/fx";
import { liveAds } from "@/server/data/sources";

/**
 * The /ads report in euros (plan 2026-12-14 ads report redesign, R2 Task 4): eurList turns the ECB table into one
 * entry per currency and day, toEur converts adsDays rows with it (a row with no entry drops whole), eurJoin does the
 * same inside the campaign SQL. EUR is always in the list at 1; a currency the ECB doesn't publish keeps its own rows.
 */
let ws: string;
const scope = () => ({ workspaceId: ws, brandId: "eur-a" });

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
});

describe("eurList", () => {
  it("EUR is in the list at 1 for every day; an ECB currency per day at the latest rate on or before it; a non-ECB one gets none", async () => {
    await saveRates("INR", [{ day: "2026-11-06", perEur: "100" }, { day: "2026-11-09", perEur: "50" }]);
    const list = await eurList(["INR", "EUR", "XAF"], { from: "2026-11-06", to: "2026-11-09" });
    const of = (c: string) => list.filter((e) => e.currency === c).map((e) => [e.day, e.perEur, e.rateDay]);
    expect(of("EUR")).toEqual([["2026-11-06", "1", null], ["2026-11-07", "1", null], ["2026-11-08", "1", null], ["2026-11-09", "1", null]]);
    // The weekend uses Friday's rate.
    expect(of("INR")).toEqual([["2026-11-06", "100", "2026-11-06"], ["2026-11-07", "100", "2026-11-06"], ["2026-11-08", "100", "2026-11-06"], ["2026-11-09", "50", "2026-11-09"]]);
    expect(of("XAF")).toEqual([]);
  });
});

describe("toEur and adsDaysInEur", () => {
  it("INR on two days at two rates, a weekend at Friday's; counts unchanged", async () => {
    await saveRates("INR", [{ day: "2026-11-06", perEur: "100" }, { day: "2026-11-09", perEur: "50" }]);
    await source("act_in", "INR");
    await day("act_in", "2026-11-07", "INR", "1000.00", { purchases: "1", value: "5000" }); // Saturday: Friday's 100
    await day("act_in", "2026-11-09", "INR", "1000.00", { purchases: "2", value: "5000" }); // Monday: 50
    const out = await adsDaysInEur(scope(), { from: "2026-11-07", to: "2026-11-09" }, await liveAds(scope()));
    expect(out.rows.map((r) => [r.day, r.currency, r.spend.toFixed(2), r.purchaseValue.toFixed(2), r.clicks, r.impressions, r.purchases.toNumber()])).toEqual([
      ["2026-11-07", "EUR", "10.00", "50.00", 2, 10, 1],
      ["2026-11-09", "EUR", "20.00", "100.00", 2, 10, 2],
    ]);
    expect(out.noRate).toEqual([]);
    expect(out.staleRateFrom).toBeNull();
    expect(out.rateDays.get("2026-11-07")).toBe("2026-11-06");
    expect(foldAdsDays(out.rows)).toEqual([
      { currency: "EUR", spend: "30.00", purchases: 3, purchaseValue: "150.00", roas: 5, costPerPurchase: "10.00", impressions: 20, clicks: 4, ctr: 0.2, cpc: "7.50", cpm: "1500.00" },
    ]);
  });

  it("a EUR account and an INR account on one day become one EUR row", async () => {
    await saveRates("INR", [{ day: "2026-11-09", perEur: "50" }]);
    await source("act_in", "INR");
    await source("act_eu", "EUR");
    await day("act_in", "2026-11-09", "INR", "1000.00");
    await day("act_eu", "2026-11-09", "EUR", "5.00");
    const out = await adsDaysInEur(scope(), { from: "2026-11-09", to: "2026-11-09" }, await liveAds(scope()));
    expect(out.rows.map((r) => [r.currency, r.spend.toFixed(2), r.clicks])).toEqual([["EUR", "25.00", 4]]);
    expect(out.rateDays.get("2026-11-09")).toBe("2026-11-09");
  });

  it("a no-rate day drops its whole row: CPC is the rated days' euros over their clicks only", async () => {
    await saveRates("INR", [{ day: "2026-11-02", perEur: "100" }]);
    await source("act_in", "INR");
    await day("act_in", "2026-10-31", "INR", "9999.00", { clicks: 50, impressions: 500 }); // before the oldest rate
    await day("act_in", "2026-11-02", "INR", "1000.00", { clicks: 4, impressions: 40 });
    const out = await adsDaysInEur(scope(), { from: "2026-10-30", to: "2026-11-02" }, await liveAds(scope()));
    expect(out.noRate).toEqual(["2026-10-31"]);
    expect(out.dropped.map((r) => [r.day, r.currency, r.spend.toFixed(2)])).toEqual([["2026-10-31", "INR", "9999.00"]]);
    const [eur] = foldAdsDays(out.rows);
    expect([eur.spend, eur.clicks, eur.impressions, eur.cpc]).toEqual(["10.00", 4, 40, "2.50"]);
  });

  it("a stale rate is used and named", async () => {
    await saveRates("INR", [{ day: "2026-11-02", perEur: "100" }]);
    await source("act_in", "INR");
    await day("act_in", "2026-11-20", "INR", "1000.00");
    const out = await adsDaysInEur(scope(), { from: "2026-11-02", to: "2026-11-20" }, await liveAds(scope()));
    expect(out.rows.map((r) => r.spend.toFixed(2))).toEqual(["10.00"]);
    expect(out.staleRateFrom).toBe("2026-11-02");
  });

  it("INR and a currency the ECB doesn't publish give two entries, never folded together", async () => {
    await saveRates("INR", [{ day: "2026-11-09", perEur: "50" }]);
    await source("act_in", "INR");
    await source("act_xa", "XAF");
    await day("act_in", "2026-11-09", "INR", "1000.00");
    await day("act_xa", "2026-11-09", "XAF", "700.00");
    const out = await adsDaysInEur(scope(), { from: "2026-11-09", to: "2026-11-09" }, await liveAds(scope()));
    expect(foldAdsDays(out.rows).map((f) => [f.currency, f.spend])).toEqual([["EUR", "20.00"], ["XAF", "700.00"]]);
    expect(out.noRate).toEqual([]);
  });

  it("toEur is pure: the same rows and list give the same answer as the DB path", async () => {
    await saveRates("INR", [{ day: "2026-11-09", perEur: "50" }]);
    await source("act_in", "INR");
    await day("act_in", "2026-11-09", "INR", "1000.00");
    const range = { from: "2026-11-09", to: "2026-11-09" };
    const live = await liveAds(scope());
    const rows = await adsDays(scope(), range, live);
    expect(toEur(rows, await eurList(["INR"], range)).rows).toEqual((await adsDaysInEur(scope(), range, live)).rows);
  });
});

describe("eurJoin in the campaign SQL", () => {
  it("keeps a EUR account's rows (joined at 1) beside an INR account's converted ones", async () => {
    await saveRates("INR", [{ day: "2026-11-09", perEur: "50" }]);
    await source("act_in", "INR");
    await source("act_eu", "EUR");
    await day("act_in", "2026-11-09", "INR", "1000.00", { campaignId: "in1" });
    await day("act_eu", "2026-11-09", "EUR", "5.00", { campaignId: "eu1" });
    const rows = await adsCampaigns(scope(), { from: "2026-11-09", to: "2026-11-09" }, await liveAds(scope()), undefined, new Date(), { report: true });
    expect(rows.map((c) => [c.campaignId, c.currency, c.spend])).toEqual([["in1", "EUR", "20.00"], ["eu1", "EUR", "5.00"]]);
  });

  it("the SQL total equals the JS total to the cent, near a half cent", async () => {
    // 1/3 + 1/6 + 0.005 = 0.505: a truncated division on either side would round to 0.50.
    await saveRates("INR", [{ day: "2026-11-02", perEur: "3" }, { day: "2026-11-03", perEur: "6" }, { day: "2026-11-04", perEur: "2" }]);
    await source("act_in", "INR");
    await day("act_in", "2026-11-02", "INR", "1.00");
    await day("act_in", "2026-11-03", "INR", "1.00");
    await day("act_in", "2026-11-04", "INR", "0.01");
    const range = { from: "2026-11-02", to: "2026-11-04" };
    const live = await liveAds(scope());
    const [sql] = await adsCampaigns(scope(), range, live, undefined, new Date(), { report: true });
    const [js] = foldAdsDays((await adsDaysInEur(scope(), range, live)).rows);
    expect([sql.spend, js.spend]).toEqual(["0.51", "0.51"]);
  });

  it("a no-rate day's rows are out of the campaign sums too; a non-ECB currency keeps its own row", async () => {
    await saveRates("INR", [{ day: "2026-11-02", perEur: "100" }]);
    await source("act_in", "INR");
    await source("act_xa", "XAF");
    await day("act_in", "2026-10-31", "INR", "9999.00");
    await day("act_in", "2026-11-02", "INR", "1000.00");
    await day("act_xa", "2026-11-02", "XAF", "700.00", { campaignId: "xa1" });
    const rows = await adsCampaigns(scope(), { from: "2026-10-30", to: "2026-11-02" }, await liveAds(scope()), undefined, new Date(), { report: true });
    expect(rows.map((c) => [c.campaignId, c.currency, c.spend])).toEqual([["c1", "EUR", "10.00"], ["xa1", "XAF", "700.00"]]);
  });

  it("without report the campaign rows stay in the account currency", async () => {
    await saveRates("INR", [{ day: "2026-11-09", perEur: "50" }]);
    await source("act_in", "INR");
    await day("act_in", "2026-11-09", "INR", "1000.00");
    const rows = await adsCampaigns(scope(), { from: "2026-11-09", to: "2026-11-09" }, await liveAds(scope()));
    expect(rows.map((c) => [c.currency, c.spend])).toEqual([["INR", "1000.00"]]);
  });
});
