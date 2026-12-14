import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ ws: "" }));
vi.mock("@/server/api/brand-route", () => ({
  authorizeBrandRoute: vi.fn(async () => ({ userId: "u1", workspaceId: auth.ws, brandId: "rr-a", perms: new Set(["ads.read"]), clientReviewer: false })),
}));

import { prisma } from "@/server/db/prisma";
import { DAYS_EXPORT_COLUMNS, EXPORT_COLUMNS } from "@/server/data/ads-read";
import { GET as campaigns } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/campaigns/route";
import { GET as days } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/days/route";
import { GET as exportAds } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/export/route";
import type { AdsCampaignsDto, AdsDaysDto } from "@/shared";

/**
 * The /ads routes in euros (plan R2 Task 7, with the owner's admin-set rates): ads/days and ads/campaigns pass report,
 * both exports are in the screen order with the Q2 words, amounts in EUR with "Rate from" (the effective day of the
 * rate used), rows without a rate in their own currency.
 */
const params = Promise.resolve({ workspaceId: "w", brandId: "b" });
const req = (path: string) => new Request(`http://x/api/${path}`);
const Q = "from=2026-11-01&to=2026-11-03";

async function seed() {
  const src = (externalId: string, currency: string) => prisma.dataSource.create({
    data: { workspaceId: auth.ws, brandId: "rr-a", kind: "META_ADS", externalId, settings: { currency, backfill: { start: "2026-10-01", end: "2026-11-30", days: 60 } }, syncedThrough: new Date("2026-11-30T00:00:00Z") },
  });
  await src("act_in", "INR");
  await src("act_us", "USD"); // no rate set for USD
  await prisma.currencyRate.create({ data: { currency: "INR", perEur: "100", effectiveFrom: new Date("2026-11-02T00:00:00Z") } });
  const row = (accountId: string, d: string, currency: string, spend: string, campaignId = "c1") => prisma.adDay.create({
    data: {
      workspaceId: auth.ws, brandId: "rr-a", platform: "META", accountId, campaignId, campaignName: `Campaign ${campaignId}`, day: new Date(`${d}T00:00:00Z`),
      currency, spend, impressions: 1000, clicks: 10, purchases: "1", purchaseValue: spend,
    },
  });
  await row("act_in", "2026-11-01", "INR", "500.00"); // the day before INR's first rate
  await row("act_in", "2026-11-02", "INR", "1000.00");
  await row("act_in", "2026-11-03", "INR", "2000.00");
  await row("act_us", "2026-11-03", "USD", "7.00", "u1");
}

beforeAll(async () => {
  auth.ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ads-report-routes" } })).id;
  await prisma.brand.create({ data: { id: "rr-a", workspaceId: auth.ws, slug: "rr-a", displayName: "rr-a" } });
});
afterEach(() => vi.unstubAllEnvs());
beforeEach(async () => {
  await prisma.adDay.deleteMany({});
  await prisma.adCampaign.deleteMany({});
  await prisma.dataSource.deleteMany({});
  await prisma.currencyRate.deleteMany({});
  await prisma.rateLimitBucket.deleteMany({});
  await seed();
});

describe("ads/days and ads/campaigns in euros", () => {
  it("days: the EUR grid first, a day with unrated rows partial with reason no_rate, those rows in their own currency", async () => {
    const body = (await (await days(req(`ads/days?${Q}`), { params })).json()) as AdsDaysDto;
    expect(body.currencies.map((c) => [c.currency, c.totals.spend])).toEqual([["EUR", "30.00"], ["INR", "500.00"], ["USD", "7.00"]]);
    const eur = body.currencies[0].days;
    expect(eur.map((d) => [d.day, d.state, d.reason ?? null, d.figures?.spend])).toEqual([
      ["2026-11-01", "partial", "no_rate", "0.00"],
      ["2026-11-02", "full", null, "10.00"],
      ["2026-11-03", "partial", "no_rate", "20.00"],
    ]);
    expect(eur.every((d) => d.missing.length === 0)).toBe(true);
  });

  it("the campaign panel (one campaign's days) is in euros too", async () => {
    const body = (await (await days(req(`ads/days?${Q}&platform=META&accountId=act_in&campaignId=c1`), { params })).json()) as AdsDaysDto;
    expect(body.currencies.map((c) => [c.currency, c.totals.spend])).toEqual([["EUR", "30.00"], ["INR", "500.00"]]);
  });

  it("campaigns: one EUR row per rated campaign, the unrated days and currencies in their own", async () => {
    const body = (await (await campaigns(req(`ads/campaigns?${Q}`), { params })).json()) as AdsCampaignsDto;
    expect(body.campaigns.map((c) => [c.campaignId, c.currency, c.spend])).toEqual([["c1", "EUR", "30.00"], ["c1", "INR", "500.00"], ["u1", "USD", "7.00"]]);
  });

  it("a row in a currency other than its source's settings still converts when that currency has a rate", async () => {
    await prisma.currencyRate.create({ data: { currency: "GBP", perEur: "0.5", effectiveFrom: new Date("2026-01-01T00:00:00Z") } });
    await prisma.adDay.create({ data: {
      workspaceId: auth.ws, brandId: "rr-a", platform: "META", accountId: "act_in", campaignId: "g1", campaignName: "Campaign g1", day: new Date("2026-11-02T00:00:00Z"),
      currency: "GBP", spend: "4.00", impressions: 1000, clicks: 10, purchases: "1", purchaseValue: "4.00",
    } }); // act_in's settings say INR
    const body = (await (await campaigns(req(`ads/campaigns?${Q}`), { params })).json()) as AdsCampaignsDto;
    expect(body.campaigns.map((c) => [c.campaignId, c.currency, c.spend])).toEqual([["c1", "EUR", "30.00"], ["g1", "EUR", "8.00"], ["c1", "INR", "500.00"], ["u1", "USD", "7.00"]]);
  });

  it("budgets in euros at the rate in effect today, the account's amount kept as original; no rate: its own currency", async () => {
    // INR: 100 from 2026-11-02, 98 from 2026-12-01 (today's), 50 from 2100 (not yet in effect). USD: no rate.
    await prisma.currencyRate.createMany({ data: [
      { currency: "INR", perEur: "98", effectiveFrom: new Date("2026-12-01T00:00:00Z") },
      { currency: "INR", perEur: "50", effectiveFrom: new Date("2100-01-01T00:00:00Z") },
    ] });
    const camp = (accountId: string, campaignId: string, budget: string, budgetPeriod: "DAILY" | "LIFETIME") => prisma.adCampaign.create({
      data: { workspaceId: auth.ws, brandId: "rr-a", platform: "META", accountId, campaignId, name: campaignId, status: "ACTIVE", platformStatus: "ACTIVE", budget, budgetPeriod, readAt: new Date() },
    });
    await camp("act_in", "c1", "2450.00", "DAILY");
    await camp("act_us", "u1", "70.00", "LIFETIME");
    await camp("act_in", "idle", "1000.00", "LIFETIME"); // no spend in the range: a zero row under "all"
    const body = (await (await campaigns(req(`ads/campaigns?${Q}&status=all`), { params })).json()) as AdsCampaignsDto;
    const inr = { amount: "25.00", period: "DAILY", shared: false, currency: "EUR", original: { amount: "2450.00", currency: "INR" } };
    expect(body.campaigns.map((c) => [c.campaignId, c.currency, c.budget])).toEqual([
      ["c1", "EUR", inr],
      ["c1", "INR", inr],
      ["u1", "USD", { amount: "70.00", period: "LIFETIME", shared: false, currency: "USD" }],
      ["idle", "EUR", { amount: "10.20", period: "LIFETIME", shared: false, currency: "EUR", original: { amount: "1000.00", currency: "INR" } }],
    ]);
  });
});

describe("exports", () => {
  it("the column words and order are the screen's (owner Q2 and the export order answer)", () => {
    expect(DAYS_EXPORT_COLUMNS.map((c) => c.label)).toEqual(["Day", "Currency", "Orders", "Cost", "Impressions", "Order value", "Average CPC", "Clicks", "ROAS", "CTR", "CPM", "Cost per order", "Add to carts", "Payment info", "Rate from", "Note"]);
    expect(EXPORT_COLUMNS.map((c) => c.label)).toEqual(["Day", "Account", "Campaign", "Currency", "Orders", "Cost", "Impressions", "Order value", "Average CPC", "Clicks", "ROAS", "CTR", "CPM", "Cost per order", "Add to carts", "Payment info", "Rate from", "Platform"]);
  });

  it("days CSV: EUR rows with the rate's effective day, an unrated row in its own currency noted", async () => {
    const csv = await (await exportAds(req(`ads/export?format=csv&view=days&${Q}`), { params })).text();
    expect(csv.trim().split("\r\n")).toEqual([
      "Day,Currency,Orders,Cost,Impressions,Order value,Average CPC,Clicks,ROAS,CTR,CPM,Cost per order,Add to carts,Payment info,Rate from,Note",
      // R3: Meta's funnel (not read for these rows: empty; a euro day with no Meta euro row: empty too).
      "2026-11-01,EUR,0,0,0,0,,0,,,,,,,,Partial: some amounts have no euro rate (in their own currency)",
      "2026-11-01,INR,1,500,1000,500,50,10,1,0.01,500,500,,,,No euro rate",
      "2026-11-02,EUR,1,10,1000,10,1,10,1,0.01,10,10,,,2026-11-02,",
      "2026-11-03,EUR,1,20,1000,20,2,10,1,0.01,20,20,,,2026-11-02,Partial: some amounts have no euro rate (in their own currency)",
      "2026-11-03,USD,1,7,1000,7,0.7,10,1,0.01,7,7,,,,No euro rate",
    ]);
  });

  it("campaign-day CSV: each row converted at its day's rate, an unrated one as it is", async () => {
    const csv = await (await exportAds(req(`ads/export?format=csv&${Q}`), { params })).text();
    expect(csv.trim().split("\r\n")).toEqual([
      "Day,Account,Campaign,Currency,Orders,Cost,Impressions,Order value,Average CPC,Clicks,ROAS,CTR,CPM,Cost per order,Add to carts,Payment info,Rate from,Platform",
      "2026-11-01,act_in,Campaign c1,INR,1,500,1000,500,50,10,1,0.01,500,500,,,,Meta Ads",
      "2026-11-02,act_in,Campaign c1,EUR,1,10,1000,10,1,10,1,0.01,10,10,,,2026-11-02,Meta Ads",
      "2026-11-03,act_in,Campaign c1,EUR,1,20,1000,20,2,10,1,0.01,20,20,,,2026-11-02,Meta Ads",
      "2026-11-03,act_us,Campaign u1,USD,1,7,1000,7,0.7,10,1,0.01,7,7,,,,Meta Ads",
    ]);
  });

  it("xlsx headers are the same words in the same order, as inline strings", async () => {
    const head = async (q: string) => {
      const files = unzipSync(new Uint8Array(await (await exportAds(req(`ads/export?format=xlsx&${q}`), { params })).arrayBuffer()));
      const sheet = strFromU8(files["xl/worksheets/sheet1.xml"]!);
      const row1 = sheet.match(/<row r="1"[^>]*>(.*?)<\/row>/)![1];
      return [...row1.matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((m) => m[1]);
    };
    expect(await head(`view=days&${Q}`)).toEqual(DAYS_EXPORT_COLUMNS.map((c) => c.label));
    expect(await head(Q)).toEqual(EXPORT_COLUMNS.map((c) => c.label));
  });
});
