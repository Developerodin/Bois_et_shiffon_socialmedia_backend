import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ perms: new Set<string>(), brandId: "dv-a", userId: "u1" }));
vi.mock("@/server/api/brand-route", async () => {
  const { AccessDeniedError } = await import("@/server/auth/errors");
  return {
    authorizeBrandRoute: vi.fn(async (_r: Request, _p: unknown, key: string) => {
      if (!auth.perms.has(key)) throw new AccessDeniedError(`Missing permission ${key}`);
      return { userId: auth.userId, workspaceId: ws, brandId: auth.brandId, perms: auth.perms, clientReviewer: false };
    }),
  };
});

import { prisma } from "@/server/db/prisma";
import { adsCampaigns, adsDaysView, adsExportRows, adsSummary } from "@/server/data/ads-read";
import { liveAds } from "@/server/data/sources";
import { GET as summary } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/summary/route";
import { GET as campaigns } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/campaigns/route";
import { GET as days } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/days/route";
import { GET as exportAds } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/export/route";
import type { AdsDaysDto } from "@/shared";

/**
 * The Ads tab's one rule (connected accounts only, each platform up to its own synced day) across summary, campaigns,
 * days and export; the ads/days route, its synced windows and day grid; the Days export (plan B, Tasks 1, 3, 4).
 */
let ws: string;
const scope = () => ({ workspaceId: ws, brandId: "dv-a" });
const params = Promise.resolve({ workspaceId: "w", brandId: "b" });
const req = (path: string) => new Request(`http://x/api/${path}`);
const GOOGLE_ID = "1234567890";

async function source(kind: "META_ADS" | "GOOGLE_ADS", externalId: string, syncedThrough: string | null, opts: { status?: "ACTIVE" | "OFF"; start?: string; brandId?: string } = {}) {
  return prisma.dataSource.create({
    data: {
      workspaceId: ws, brandId: opts.brandId ?? "dv-a", kind, externalId, status: opts.status ?? "ACTIVE",
      settings: { currency: "EUR", ...(opts.start ? { backfill: { start: opts.start, end: "2026-11-30", days: 30 } } : {}) },
      syncedThrough: syncedThrough ? new Date(`${syncedThrough}T00:00:00Z`) : null,
    },
  });
}
type DayOpts = { account?: string; campaign?: string; currency?: string; purchases?: string; value?: string; brandId?: string; impressions?: number; clicks?: number };
async function day(platform: "META" | "GOOGLE", d: string, spend: string, o: DayOpts = {}) {
  await prisma.adDay.create({
    data: {
      workspaceId: ws, brandId: o.brandId ?? "dv-a", platform, accountId: o.account ?? (platform === "META" ? "act_1" : GOOGLE_ID),
      campaignId: o.campaign ?? `${platform}-c1`, campaignName: `${platform} ${o.campaign ?? "c1"}`, day: new Date(`${d}T00:00:00Z`),
      currency: o.currency ?? "EUR", spend, impressions: o.impressions ?? 1000, clicks: o.clicks ?? 10, purchases: o.purchases ?? "0", purchaseValue: o.value ?? "0",
    },
  });
}
const json = async <T,>(res: Response) => (await res.json()) as T;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ads-days" } })).id;
  for (const id of ["dv-a", "dv-b"]) {
    await prisma.brand.create({ data: { id, workspaceId: ws, slug: id, displayName: id } });
    await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: id, websiteUrl: `https://${id}.test`, timeZone: "UTC" } });
  }
});
afterEach(() => vi.unstubAllEnvs());
beforeEach(async () => {
  vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
  await prisma.adDay.deleteMany({});
  await prisma.dataSource.deleteMany({});
  await prisma.rateLimitBucket.deleteMany({});
  await prisma.auditEvent.deleteMany({});
  await prisma.shopOrder.deleteMany({});
  auth.perms = new Set(["ads.read"]);
  auth.brandId = "dv-a";
});

describe("one rule for the Ads tab: connected accounts only, each platform clipped to its own synced day", () => {
  async function seed() {
    await source("META_ADS", "act_1", "2026-11-02");
    await source("META_ADS", "act_off", "2026-11-03", { status: "OFF" });
    await source("GOOGLE_ADS", GOOGLE_ID, "2026-11-01");
    for (const d of ["2026-11-01", "2026-11-02", "2026-11-03"]) {
      await day("META", d, "10.00", { purchases: "1", value: "30" });
      await day("GOOGLE", d, "5.00");
      await day("META", d, "100.00", { account: "act_off", campaign: "off" });
    }
  }
  const range = { from: "2026-11-01", to: "2026-11-03" };

  it("summary, campaigns, days and export agree: the switched-off account and the days past syncedThrough are left out", async () => {
    await seed();
    const live = await liveAds(scope());
    const sum = await adsSummary(scope(), range, { live });
    expect(sum.totals.map((t) => t.spend)).toEqual(["25.00"]); // Meta 2 days × 10 + Google 1 day × 5
    expect(sum.byPlatform.map((b) => [b.platform, b.totals[0]?.spend])).toEqual([["META", "20.00"], ["GOOGLE", "5.00"]]);
    const camps = await adsCampaigns(scope(), range, live);
    expect(camps.map((c) => [c.accountId, c.spend])).toEqual([["act_1", "20.00"], [GOOGLE_ID, "5.00"]]);
    const view = await adsDaysView(scope(), range, live);
    expect(view.currencies[0].totals.spend).toBe("25.00");
    const rows = await adsExportRows(scope(), range, live);
    expect(rows.reduce((a, r) => a + Number(r.spend), 0)).toBe(25);
    expect(rows.map((r) => r.account)).not.toContain("act_off");
    // The shop-revenue ratio counts 1 Nov only, the one day both platforms hold (10 + 5), without the switched-off account.
    await prisma.shopOrder.create({
      data: { workspaceId: ws, brandId: "dv-a", connectionId: "c", shopifyId: "o-1", name: "#1", processedAt: new Date("2026-11-01T10:00:00Z"), test: false,
        currency: "EUR", netSales: "100", discounts: "0", shipping: "0", taxes: "0", taxesIncluded: false, total: "100", refunded: "0", shopifyUpdatedAt: new Date("2026-11-01T10:00:00Z") },
    });
    expect((await adsSummary(scope(), range, { live, crmRead: true })).shopRevenueOverSpend).toMatchObject({ ratio: 6.67, currency: "EUR" });
  });

  it("the routes pass the live accounts: the summary and campaigns routes leave the switched-off account out", async () => {
    await seed();
    const body = await json<{ totals: { spend: string }[] }>(await summary(req("ads/summary?from=2026-11-01&to=2026-11-03"), { params }));
    expect(body.totals.map((t) => t.spend)).toEqual(["25.00"]);
    const list = await json<{ campaigns: { accountId: string }[] }>(await campaigns(req("ads/campaigns?from=2026-11-01&to=2026-11-03"), { params }));
    expect(list.campaigns.map((c) => c.accountId)).toEqual(["act_1", GOOGLE_ID]);
    const csv = await (await exportAds(req("ads/export?format=csv&from=2026-11-01&to=2026-11-03"), { params })).text();
    expect(csv).not.toContain("act_off");
    expect(csv.trim().split("\r\n")).toHaveLength(1 + 3); // header, Meta's 2 days, Google's 1
  });

  it("a platform still in its first sync gives nothing; no live account at all gives nothing", async () => {
    await source("META_ADS", "act_1", null);
    await day("META", "2026-11-01", "10.00");
    const live = await liveAds(scope());
    expect((await adsSummary(scope(), range, { live })).totals).toEqual([]);
    expect(await adsCampaigns(scope(), range, live)).toEqual([]);
    expect(await adsExportRows(scope(), range, live)).toEqual([]);
    expect(await adsSummary(scope(), range, { live: {} })).toMatchObject({ totals: [], previous: [], byPlatform: [] });
  });

  it("campaign rows carry CTR and CPC and a cleaned name, in the table and in the campaign-day export (review L2)", async () => {
    await source("META_ADS", "act_1", "2026-11-30");
    await prisma.adDay.create({
      data: { workspaceId: ws, brandId: "dv-a", platform: "META", accountId: "act_1", campaignId: "c9", campaignName: "Sale‮\nnow", day: new Date("2026-11-01T00:00:00Z"),
        currency: "EUR", spend: "12.00", impressions: 4000, clicks: 30, purchases: "0", purchaseValue: "0" },
    });
    const [c] = await adsCampaigns(scope(), range, await liveAds(scope()));
    expect(c).toMatchObject({ campaignName: "Sale now", ctr: 0.0075, cpc: "0.40" });
    expect((await adsExportRows(scope(), range, await liveAds(scope()))).map((r) => r.campaign)).toEqual(["Sale now"]);
  });
});

describe("ads/summary: Before only when the previous period is inside the synced history (owner)", () => {
  it("hidden overall and per platform until each synced platform's history covers it; a first-sync platform doesn't count", async () => {
    await source("META_ADS", "act_1", "2026-11-14", { start: "2026-11-01" });
    await source("GOOGLE_ADS", GOOGLE_ID, "2026-11-14", { start: "2026-11-05" });
    await day("META", "2026-11-08", "10.00");
    await day("GOOGLE", "2026-11-08", "5.00");
    const get = async (q: string) => json<{ previousCovered: boolean; byPlatform: { platform: string; previousCovered: boolean }[] }>(await summary(req(`ads/summary?${q}`), { params }));
    // Previous = 1–7 Nov: Meta's history (from 1 Nov) covers it, Google's (from 5 Nov) doesn't.
    const week = await get("from=2026-11-08&to=2026-11-14");
    expect(week.previousCovered).toBe(false);
    expect(week.byPlatform.map((p) => [p.platform, p.previousCovered])).toEqual([["META", true], ["GOOGLE", false]]);
    // Previous = 8–11 Nov: both cover it.
    expect((await get("from=2026-11-12&to=2026-11-14")).previousCovered).toBe(true);
    // Google back in its first sync: only Meta counts.
    await prisma.dataSource.updateMany({ where: { kind: "GOOGLE_ADS" }, data: { syncedThrough: null } });
    expect((await get("from=2026-11-08&to=2026-11-14")).previousCovered).toBe(true);
  });
});

describe("GET ads/days", () => {
  it("one row per day and currency, Meta and Google added; a day without rows inside every window reads 0", async () => {
    await source("META_ADS", "act_1", "2026-11-04", { start: "2026-10-01" });
    await source("GOOGLE_ADS", GOOGLE_ID, "2026-11-04", { start: "2026-10-01" });
    await day("META", "2026-11-01", "10.00", { purchases: "2", value: "40" });
    await day("GOOGLE", "2026-11-01", "5.00", { purchases: "1", value: "20" });
    await day("META", "2026-11-03", "4.00", { currency: "USD" });
    await day("META", "2026-11-04", "20.00");
    const res = await days(req("ads/days?from=2026-11-01&to=2026-11-04"), { params });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = await json<AdsDaysDto>(res);
    expect(body.synced).toEqual({ META: { from: "2026-10-01", through: "2026-11-04" }, GOOGLE: { from: "2026-10-01", through: "2026-11-04" } });
    expect(body.currencies.map((c) => c.currency)).toEqual(["EUR", "USD"]); // most spend first
    const eur = body.currencies[0];
    expect(eur.totals).toEqual({ currency: "EUR", spend: "35.00", purchases: 3, purchaseValue: "60.00", roas: 1.71, costPerPurchase: "11.67", impressions: 3000, clicks: 30, ctr: 0.01, cpc: "1.17", cpm: "11.67", addsToCart: null, paymentInfo: null, funnelMissing: 2 }); // R3: Meta's funnel, never read here
    expect(eur.days.map((d) => [d.day, d.state, d.figures?.spend])).toEqual([
      // The 3rd's USD row has no euro rate set (report, R2): it stays in USD, so the euro day says partial.
      ["2026-11-01", "full", "15.00"], ["2026-11-02", "full", "0.00"], ["2026-11-03", "partial", "0.00"], ["2026-11-04", "full", "20.00"],
    ]);
    expect(eur.days[0].figures).toMatchObject({ roas: 4, ctr: 0.01, cpc: "0.75", cpm: "7.50" });
    expect(eur.days[1].figures).toMatchObject({ roas: null, ctr: null, cpc: null, cpm: null, costPerPurchase: null });
    expect(eur.weeks).toBeUndefined();
  });

  it("a lagging platform: its missing days are partial and name it; days no platform has synced have no figures", async () => {
    await source("META_ADS", "act_1", "2026-11-05", { start: "2026-11-02" });
    await source("GOOGLE_ADS", GOOGLE_ID, "2026-11-03", { start: "2026-11-01" });
    for (const d of ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05"]) await day("META", d, "1.00");
    for (const d of ["2026-11-01", "2026-11-02", "2026-11-03"]) await day("GOOGLE", d, "2.00");
    const body = await json<AdsDaysDto>(await days(req("ads/days?from=2026-10-31&to=2026-11-06"), { params }));
    expect(body.currencies[0].days.map((d) => [d.day, d.state, d.missing, d.figures?.spend ?? null])).toEqual([
      ["2026-10-31", "unsynced", ["META", "GOOGLE"], null],
      ["2026-11-01", "partial", ["META"], "2.00"],
      ["2026-11-02", "full", [], "3.00"],
      ["2026-11-03", "full", [], "3.00"],
      ["2026-11-04", "partial", ["GOOGLE"], "1.00"],
      ["2026-11-05", "partial", ["GOOGLE"], "1.00"],
      ["2026-11-06", "unsynced", ["META", "GOOGLE"], null],
    ]);
  });

  it("a platform in its first sync is null in synced and not counted as missing (owner): the days are full", async () => {
    await source("META_ADS", "act_1", "2026-11-02", { start: "2026-11-01" });
    await source("GOOGLE_ADS", GOOGLE_ID, null, { start: "2026-11-01" });
    await day("META", "2026-11-01", "1.00");
    const body = await json<AdsDaysDto>(await days(req("ads/days?from=2026-11-01&to=2026-11-02"), { params }));
    expect(body.synced).toEqual({ META: { from: "2026-11-01", through: "2026-11-02" }, GOOGLE: null });
    expect(body.currencies[0].days.map((d) => [d.state, d.missing])).toEqual([["full", []], ["full", []]]);
  });

  it("only platforms in their first sync: every day unsynced, no figures", async () => {
    await source("META_ADS", "act_1", null, { start: "2026-11-01" });
    const body = await json<AdsDaysDto>(await days(req("ads/days?from=2026-11-01&to=2026-11-02"), { params }));
    expect(body.synced).toEqual({ META: null });
    expect(body.currencies).toEqual([]);
  });

  it("a range longer than the history: days before the backfill's start are unsynced, not 0; the earlier of plan start and first row wins", async () => {
    await source("META_ADS", "act_1", "2026-11-10", { start: "2026-11-05" });
    await day("META", "2026-11-03", "1.00"); // a row older than the saved plan (a gap refill rewrote it)
    const body = await json<AdsDaysDto>(await days(req("ads/days?from=2026-11-01&to=2026-11-04"), { params }));
    expect(body.synced.META).toEqual({ from: "2026-11-03", through: "2026-11-10" });
    expect(body.currencies[0].days.map((d) => [d.day, d.state])).toEqual([
      ["2026-11-01", "unsynced"], ["2026-11-02", "unsynced"], ["2026-11-03", "full"], ["2026-11-04", "full"],
    ]);
  });

  it("over 92 days: Monday weeks from the sums, cut first and last weeks, a week with an unsynced day partial", async () => {
    await source("META_ADS", "act_1", "2026-11-29", { start: "2026-08-24" });
    await day("META", "2026-08-25", "10.00", { purchases: "1", value: "50" });
    await day("META", "2026-08-26", "30.00", { purchases: "1", value: "10" });
    const body = await json<AdsDaysDto>(await days(req("ads/days?from=2026-08-20&to=2026-11-30"), { params }));
    const { days: grid, weeks } = body.currencies[0];
    expect(grid).toHaveLength(103);
    expect(weeks![0]).toMatchObject({ day: "2026-08-17", days: 4, state: "unsynced", figures: null }); // Thu 20 → Sun 23, before the history
    expect(weeks![1]).toMatchObject({ day: "2026-08-24", days: 7, state: "full", missing: [] }); // the history starts on Monday 24
    expect(weeks![1].figures).toMatchObject({ spend: "40.00", purchases: 2, purchaseValue: "60.00", roas: 1.5, costPerPurchase: "20.00" });
    expect(weeks!.at(-1)).toMatchObject({ day: "2026-11-30", days: 1, state: "unsynced" });
    expect(weeks!.at(-2)).toMatchObject({ day: "2026-11-23", days: 7, state: "full" });
  });

  it("the campaign filter: all three ids or none; the campaign's own platform window; a disconnected account or another brand's campaign gives nothing", async () => {
    await source("META_ADS", "act_1", "2026-11-05", { start: "2026-11-01" });
    await source("GOOGLE_ADS", GOOGLE_ID, "2026-11-02", { start: "2026-11-01" });
    await source("META_ADS", "act_off", "2026-11-05", { status: "OFF" });
    await source("META_ADS", "act_b", "2026-11-05", { brandId: "dv-b" });
    for (const d of ["2026-11-01", "2026-11-02", "2026-11-03"]) {
      await day("META", d, "1.00");
      await day("META", d, "7.00", { campaign: "META-c2" });
      await day("GOOGLE", d, "2.00");
      await day("META", d, "50.00", { account: "act_off", campaign: "off" });
      await day("META", d, "90.00", { account: "act_b", campaign: "b1", brandId: "dv-b" });
    }
    const get = async (q: string) => days(req(`ads/days?from=2026-11-01&to=2026-11-03&${q}`), { params });
    const meta = await json<AdsDaysDto>(await get("platform=META&accountId=act_1&campaignId=META-c1"));
    expect(meta.synced).toEqual({ META: { from: "2026-11-01", through: "2026-11-05" } }); // Google's lag doesn't make Meta's campaign partial
    expect(meta.currencies[0].days.map((d) => [d.state, d.figures?.spend])).toEqual([["full", "1.00"], ["full", "1.00"], ["full", "1.00"]]);
    const google = await json<AdsDaysDto>(await get(`platform=GOOGLE&accountId=${GOOGLE_ID}&campaignId=GOOGLE-c1`));
    expect(google.currencies[0].days.map((d) => [d.state, d.figures?.spend ?? null])).toEqual([["full", "2.00"], ["full", "2.00"], ["unsynced", null]]);
    expect(await json(await get("platform=META&accountId=act_off&campaignId=off"))).toEqual({ currencies: [], synced: { META: { from: "2026-11-01", through: "2026-11-05" } } });
    expect((await json<AdsDaysDto>(await get("platform=META&accountId=act_b&campaignId=b1"))).currencies).toEqual([]);
    expect((await json<AdsDaysDto>(await get("platform=GOOGLE"))).currencies[0].days.map((d) => d.figures?.spend ?? null)).toEqual(["2.00", "2.00", null]); // one platform alone
    expect((await json<AdsDaysDto>(await get("platform=TIKTOK"))).currencies).toEqual([]);
    for (const q of ["platform=META&accountId=act_1", "accountId=act_1&campaignId=META-c1", "platform=TIKTOK&accountId=act_1&campaignId=c", `platform=META&accountId=act_1&campaignId=${"x".repeat(65)}`, "platform=META&accountId=act%201&campaignId=c"]) {
      expect((await get(q)).status, q).toBe(400);
    }
  });

  it("Google switched off: a Google campaign filter gives nothing; ads.read, the range and the brand are checked", async () => {
    await source("GOOGLE_ADS", GOOGLE_ID, "2026-11-02");
    await day("GOOGLE", "2026-11-01", "2.00");
    vi.stubEnv("GOOGLE_ADS_ENABLED", "");
    expect(await json(await days(req(`ads/days?from=2026-11-01&to=2026-11-02&platform=GOOGLE&accountId=${GOOGLE_ID}&campaignId=GOOGLE-c1`), { params }))).toEqual({ currencies: [], synced: {} });
    expect((await days(req("ads/days?from=2026-11-02&to=2026-11-01"), { params })).status).toBe(422);
    expect((await days(req("ads/days?from=2025-01-01&to=2026-01-02"), { params })).status).toBe(422);
    auth.perms = new Set(["brand.read"]);
    const res = await days(req("ads/days?from=2026-11-01&to=2026-11-02"), { params });
    expect(res.status).toBe(403);
    expect(await res.text()).not.toMatch(/spend/);
  });
});

describe("Days export (view=days) and the campaign-day export's formats", () => {
  async function seed() {
    await source("META_ADS", "act_1", "2026-11-02", { start: "2026-11-01" });
    await source("GOOGLE_ADS", GOOGLE_ID, "2026-11-01", { start: "2026-11-01" });
    await day("META", "2026-11-01", "10.00", { purchases: "2", value: "40", impressions: 2000, clicks: 25 });
    await day("GOOGLE", "2026-11-01", "1234.50", { impressions: 1000, clicks: 5 });
    await day("META", "2026-11-02", "3.00", { currency: "USD" });
  }

  it("csv: one row per day and currency, ISO days, plain numbers, partial days noted, unsynced days left out; audited", async () => {
    await seed();
    const res = await exportAds(req("ads/export?format=csv&view=days&from=2026-10-31&to=2026-11-02"), { params });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="ads-days-2026-10-31-2026-11-02.csv"');
    const lines = (await res.text()).replace(/^﻿/, "").trim().split("\r\n");
    expect(lines[0]).toBe("Day,Currency,Orders,Cost,Impressions,Order value,Average CPC,Clicks,ROAS,CTR,CPM,Cost per order,Add to carts,Payment info,Rate from,Note");
    // Euros (R2): the USD row has no rate set, so it stays in USD on its own day only, noted.
    expect(lines.slice(1)).toEqual([
      // R3: Meta's funnel (never read for these rows: empty; a day with no Meta row: empty too).
      "2026-11-01,EUR,2,1244.5,3000,40,41.48,30,0.03,0.01,414.83,622.25,,,,",
      "2026-11-02,EUR,0,0,0,0,,0,,,,,,,,Partial: Google Ads not all synced; some amounts have no euro rate (in their own currency)",
      "2026-11-02,USD,0,3,1000,0,0.3,10,0,0.01,3,,,,,No euro rate",
    ]);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "ads.export" } });
    expect(audit.metadata).toMatchObject({ format: "csv", view: "days", rows: 3 });
  });

  it("xlsx: days are real dates, money #,##0.00, CTR a percent; the campaign-day export gets the same formats", async () => {
    await seed();
    const sheetOf = async (q: string) => {
      const files = unzipSync(new Uint8Array(await (await exportAds(req(`ads/export?format=xlsx&${q}`), { params })).arrayBuffer()));
      return { sheet: strFromU8(files["xl/worksheets/sheet1.xml"]!), styles: strFromU8(files["xl/styles.xml"]!) };
    };
    const { sheet, styles } = await sheetOf("view=days&from=2026-11-01&to=2026-11-02");
    expect(styles).toContain('formatCode="#,##0.00"');
    expect(styles).toContain('formatCode="0.00%"');
    expect(styles).toContain('formatCode="yyyy-mm-dd"');
    expect(sheet).toContain("<v>46327</v>"); // 2026-11-01 as an Excel serial day
    expect(sheet).toContain("<v>1244.5</v>");
    const campaignDays = await sheetOf("from=2026-11-01&to=2026-11-02");
    expect(campaignDays.styles).toContain('formatCode="#,##0.00"');
    expect(campaignDays.sheet).toContain("<v>46327</v>");
  });

  it("a bad view is a 400", async () => {
    expect((await exportAds(req("ads/export?format=csv&view=weeks&from=2026-11-01&to=2026-11-02"), { params })).status).toBe(400);
  });
});
