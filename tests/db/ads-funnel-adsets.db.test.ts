import { strFromU8, unzipSync } from "fflate";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ perms: new Set<string>(["ads.read"]), brandId: "fa-a", workspaceId: "", userId: "u1" }));
vi.mock("@/server/api/brand-route", async () => {
  const { AccessDeniedError } = await import("@/server/auth/errors");
  return {
    authorizeBrandRoute: vi.fn(async (_r: Request, _p: unknown, key: string) => {
      if (!auth.perms.has(key)) throw new AccessDeniedError(`Missing permission ${key}`);
      return { userId: auth.userId, workspaceId: auth.workspaceId, brandId: auth.brandId, perms: auth.perms, clientReviewer: false };
    }),
  };
});

import { prisma } from "@/server/db/prisma";
import { adsDays, adsDaysView, adsSummary, foldAdsDays } from "@/server/data/ads-read";
import { adsAdSets } from "@/server/data/ads-adsets";
import { liveAds } from "@/server/data/sources";
import { putTransient } from "@/server/db/transient";
import { reachKey } from "@/server/services/ads-reach";
import { GET as daysRoute } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/days/route";
import { GET as campaigns } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/campaigns/route";
import { GET as exportAds } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/export/route";
import type { AdsAdSetDto, AdsCampaignDto } from "@/shared";

/** Task 11: the funnel in the day reads (null rule), ad sets inside campaigns, and the ad set export. */
let ws: string;
let ws2: string;
const scope = () => ({ workspaceId: ws, brandId: "fa-a" });
const params = Promise.resolve({ workspaceId: "w", brandId: "b" });
const req = (path: string) => new Request(`http://x/api/${path}`);
const GOOGLE_ID = "1234567890";
const INJECT = ['=HYPERLINK("http://x","y")', "+1+1", "@SUM(A1)", "\t=1", "＝1"];

async function source(brandId: string, kind: "META_ADS" | "GOOGLE_ADS", externalId: string, opts: { workspaceId?: string; status?: "ACTIVE" | "OFF"; syncedThrough?: string } = {}) {
  return prisma.dataSource.create({
    data: {
      workspaceId: opts.workspaceId ?? ws, brandId, kind, externalId, status: opts.status ?? "ACTIVE",
      settings: { currency: "EUR", backfill: { start: "2026-06-01", end: "2026-11-30", days: 30 } },
      syncedThrough: new Date(`${opts.syncedThrough ?? "2026-11-30"}T00:00:00Z`),
    },
  });
}
type DayOpts = { brandId?: string; workspaceId?: string; account?: string; campaign?: string; adds?: number | null; pay?: number | null; name?: string; currency?: string };
async function day(platform: "META" | "GOOGLE", d: string, spend: string, o: DayOpts = {}) {
  await prisma.adDay.create({
    data: {
      workspaceId: o.workspaceId ?? ws, brandId: o.brandId ?? "fa-a", platform, accountId: o.account ?? (platform === "META" ? "act_1" : GOOGLE_ID),
      campaignId: o.campaign ?? "111", campaignName: o.name ?? `Campaign ${o.campaign ?? "111"}`, day: new Date(`${d}T00:00:00Z`), currency: o.currency ?? "EUR",
      spend, impressions: 1000, clicks: 10, purchases: "1", purchaseValue: "20", addsToCart: o.adds ?? null, paymentInfo: o.pay ?? null,
    },
  });
}
type SetOpts = { brandId?: string; workspaceId?: string; account?: string; campaign?: string; name?: string; spend?: string; currency?: string };
async function adSet(d: string, adSetId: string, o: SetOpts = {}) {
  await prisma.adSetDay.create({
    data: {
      workspaceId: o.workspaceId ?? ws, brandId: o.brandId ?? "fa-a", accountId: o.account ?? "act_1", campaignId: o.campaign ?? "111", adSetId,
      adSetName: o.name ?? `Ad set ${adSetId}`, day: new Date(`${d}T00:00:00Z`), currency: o.currency ?? "EUR", spend: o.spend ?? "4.00", impressions: 400, clicks: 8, purchases: "1", purchaseValue: "12.00",
    },
  });
}
const sheetOf = async (res: Response) => strFromU8(unzipSync(new Uint8Array(await res.arrayBuffer()))["xl/worksheets/sheet1.xml"]!);
const bookOf = async (res: Response) => Object.fromEntries(Object.entries(unzipSync(new Uint8Array(await res.arrayBuffer()))).map(([k, v]) => [k, strFromU8(v)]));
const csvLines = async (res: Response) => (await res.text()).replace(/^﻿/, "").trim().split("\r\n");

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-funnel-adsets" } })).id;
  ws2 = (await prisma.workspace.create({ data: { name: "W2", slug: "w-funnel-adsets-2" } })).id;
  auth.workspaceId = ws;
  for (const id of ["fa-a", "fa-b"]) await prisma.brand.create({ data: { id, workspaceId: ws, slug: id, displayName: id } });
  await prisma.brand.create({ data: { id: "fa-c", workspaceId: ws2, slug: "fa-c", displayName: "fa-c" } });
});
beforeEach(async () => {
  vi.stubEnv("GOOGLE_ADS_ENABLED", "true"); // the mixed-platform cases need Google live, whatever the .env says
  await prisma.adDay.deleteMany({});
  await prisma.adSetDay.deleteMany({});
  await prisma.dataSource.deleteMany({});
  await prisma.auditEvent.deleteMany({});
  await prisma.rateLimitBucket.deleteMany({});
  await prisma.transientEntry.deleteMany({});
  await prisma.currencyRate.deleteMany({});
});

describe("the funnel in the day reads", () => {
  it("two campaigns on one day, one null and one 5: null with funnelMissing 1, carried to the totals and weeks", async () => {
    await source("fa-a", "META_ADS", "act_1");
    await day("META", "2026-11-02", "10.00", { campaign: "111", adds: 5, pay: 2 });
    await day("META", "2026-11-02", "3.00", { campaign: "112" });
    await day("META", "2026-11-03", "10.00", { campaign: "111", adds: 4, pay: 1 });
    await day("META", "2026-11-03", "1.00", { campaign: "112", adds: 1, pay: 0 });
    const live = await liveAds(scope());
    const view = await adsDaysView(scope(), { from: "2026-11-01", to: "2026-11-03" }, live, undefined, { report: true });
    const [eur] = view.currencies;
    expect(eur.days.map((d) => [d.day, d.figures?.addsToCart, d.figures?.paymentInfo, d.figures?.funnelMissing])).toEqual([
      ["2026-11-01", 0, 0, 0], // Meta synced it and had no row: 0 (owner, L2)
      ["2026-11-02", null, null, 1],
      ["2026-11-03", 5, 1, 0],
    ]);
    expect(eur.totals).toMatchObject({ addsToCart: null, paymentInfo: null, funnelMissing: 1 });

    const long = await adsDaysView(scope(), { from: "2026-08-01", to: "2026-11-03" }, live, undefined, { report: true });
    const week = long.currencies[0].weeks!.find((w) => w.day === "2026-11-02")!;
    expect(week.figures).toMatchObject({ addsToCart: null, funnelMissing: 1 });
  });

  it("Google rows don't count toward the funnel: a mixed day sums Meta only", async () => {
    await source("fa-a", "META_ADS", "act_1");
    await source("fa-a", "GOOGLE_ADS", GOOGLE_ID);
    await day("META", "2026-11-02", "10.00", { adds: 5, pay: 2 });
    await day("GOOGLE", "2026-11-02", "7.00", { campaign: "g1" });
    const [eur] = (await adsDaysView(scope(), { from: "2026-11-02", to: "2026-11-02" }, await liveAds(scope()), undefined, { report: true })).currencies;
    expect(eur.totals).toMatchObject({ spend: "17.00", addsToCart: 5, paymentInfo: 2, funnelMissing: 0 });
  });

  it("a Meta-synced day with no Meta row reads 0 (owner, L2); a currency block with no Meta row carries no funnel (empty in the Days export, never 0)", async () => {
    await source("fa-a", "META_ADS", "act_1");
    await source("fa-a", "GOOGLE_ADS", GOOGLE_ID);
    await day("META", "2026-11-02", "10.00", { adds: 5, pay: 2 });
    await day("GOOGLE", "2026-11-03", "7.00", { campaign: "g1" });
    await day("GOOGLE", "2026-11-02", "3.00", { campaign: "g2", currency: "USD" }); // no USD rate: its own block
    const range = { from: "2026-11-02", to: "2026-11-03" };
    const view = await adsDaysView(scope(), range, await liveAds(scope()), undefined, { report: true });
    const eur = view.currencies.find((c) => c.currency === "EUR")!;
    const usd = view.currencies.find((c) => c.currency === "USD")!;
    expect(eur.days.map((d) => [d.day, d.figures?.addsToCart, d.figures?.paymentInfo])).toEqual([["2026-11-02", 5, 2], ["2026-11-03", 0, 0]]);
    expect(eur.totals).toMatchObject({ addsToCart: 5, paymentInfo: 2 });
    expect(usd.totals).not.toHaveProperty("addsToCart");
    expect(usd.days.find((d) => d.day === "2026-11-02")!.figures).not.toHaveProperty("addsToCart");
    const lines = await csvLines(await exportAds(req("ads/export?format=csv&view=days&from=2026-11-02&to=2026-11-03"), { params }));
    const head = lines[0].split(",");
    const cells = (l: string) => { const c = l.split(","); return [c[0], c[1], c[head.indexOf("Add to carts")], c[head.indexOf("Payment info")]]; };
    expect(lines.slice(1).map(cells)).toEqual([["2026-11-02", "EUR", "5", "2"], ["2026-11-02", "USD", "", ""], ["2026-11-03", "EUR", "0", "0"]]);
  });

  it("0 only where Meta read the day and had nothing (owner, L2): not before its history, not after its synced day, not where its rows sit in another currency", async () => {
    // Meta: history from 2026-11-02 (its backfill start), synced through 2026-11-05. Google beside it through 2026-11-07.
    await prisma.dataSource.create({
      data: { workspaceId: ws, brandId: "fa-a", kind: "META_ADS", externalId: "act_1", status: "ACTIVE", settings: { currency: "EUR", backfill: { start: "2026-11-02", end: "2026-11-05", days: 4 } }, syncedThrough: new Date("2026-11-05T00:00:00Z") },
    });
    await source("fa-a", "GOOGLE_ADS", GOOGLE_ID, { syncedThrough: "2026-11-07" });
    await day("META", "2026-11-03", "10.00", { adds: 5, pay: 2 });
    await day("META", "2026-11-04", "9.00", { adds: 3, pay: 1, currency: "USD" }); // no USD rate: in the USD block
    for (const d of ["2026-11-01", "2026-11-02", "2026-11-04", "2026-11-05", "2026-11-06"]) await day("GOOGLE", d, "1.00", { campaign: "g1" });
    const range = { from: "2026-11-01", to: "2026-11-06" };
    const view = await adsDaysView(scope(), range, await liveAds(scope()), undefined, { report: true });
    const eur = view.currencies.find((c) => c.currency === "EUR")!;
    expect(eur.days.map((d) => [d.day, d.figures?.addsToCart, d.figures?.funnelMissing])).toEqual([
      ["2026-11-01", undefined, undefined], // before Meta's history: not read
      ["2026-11-02", 0, 0], // read, no Meta row
      ["2026-11-03", 5, 0],
      ["2026-11-04", undefined, undefined], // Meta's rows that day are in the USD block
      ["2026-11-05", 0, 0],
      ["2026-11-06", undefined, undefined], // after Meta's synced day
    ]);
    // The USD block only has the funnel of the day it holds; the totals are unchanged by the zero days.
    const usd = view.currencies.find((c) => c.currency === "USD")!;
    expect(usd.days.find((d) => d.day === "2026-11-04")!.figures).toMatchObject({ addsToCart: 3, paymentInfo: 1 });
    expect(usd.days.find((d) => d.day === "2026-11-05")!.figures).toMatchObject({ addsToCart: 0 });
    expect(eur.totals).toMatchObject({ addsToCart: 5, paymentInfo: 2, funnelMissing: 0 });
    // Weeks sum the zero days with the read ones.
    const long = await adsDaysView(scope(), { from: "2026-08-01", to: "2026-11-06" }, await liveAds(scope()), undefined, { report: true });
    expect(long.currencies.find((c) => c.currency === "EUR")!.weeks!.find((w) => w.day === "2026-11-02")!.figures).toMatchObject({ addsToCart: 5, funnelMissing: 0 });
    // The Google tab never gets a funnel, even on days Meta read.
    const google = await adsDaysView(scope(), range, { GOOGLE: (await liveAds(scope())).GOOGLE }, undefined, { report: true });
    for (const c of google.currencies) for (const d of c.days) expect(d.figures ?? {}).not.toHaveProperty("addsToCart");
  });

  it("in euros: two currencies merged on a day add their funnel counts unchanged; the summary report and GET ads/days carry it", async () => {
    await prisma.currencyRate.create({ data: { currency: "USD", perEur: "2", effectiveFrom: new Date("2026-11-01T00:00:00Z") } });
    await source("fa-a", "META_ADS", "act_1");
    await day("META", "2026-11-02", "10.00", { campaign: "111", adds: 5, pay: 2 });
    await day("META", "2026-11-02", "8.00", { campaign: "112", adds: 3, pay: 1, currency: "USD" });
    const range = { from: "2026-11-02", to: "2026-11-02" };
    const [eur] = (await adsDaysView(scope(), range, await liveAds(scope()), undefined, { report: true })).currencies;
    expect(eur.totals).toMatchObject({ currency: "EUR", spend: "14.00", addsToCart: 8, paymentInfo: 3, funnelMissing: 0 });
    const summary = await adsSummary(scope(), range, { live: await liveAds(scope()), report: true });
    expect(summary.report!.now).toEqual([expect.objectContaining({ currency: "EUR", spend: "14.00", addsToCart: 8, paymentInfo: 3, funnelMissing: 0 })]);
    const res = await daysRoute(req("ads/days?from=2026-11-02&to=2026-11-02"), { params });
    expect((await res.json()).currencies[0].days[0].figures).toMatchObject({ addsToCart: 8, paymentInfo: 3 });
  });

  it("a Google-only report carries no funnel keys", async () => {
    await source("fa-a", "GOOGLE_ADS", GOOGLE_ID);
    await day("GOOGLE", "2026-11-02", "7.00", { campaign: "g1" });
    const range = { from: "2026-11-02", to: "2026-11-02" };
    const [eur] = (await adsDaysView(scope(), range, await liveAds(scope()), undefined, { report: true })).currencies;
    expect(eur.totals).not.toHaveProperty("addsToCart");
    const summary = await adsSummary(scope(), range, { live: await liveAds(scope()), report: true });
    expect(summary.report!.now[0]).not.toHaveProperty("addsToCart");
  });

  it("the chat path and every read without the option carry no funnel keys", async () => {
    await source("fa-a", "META_ADS", "act_1");
    await day("META", "2026-11-02", "10.00", { adds: 5, pay: 2 });
    const rows = await adsDays(scope(), { from: "2026-11-02", to: "2026-11-02" }, await liveAds(scope()));
    expect(rows[0]).not.toHaveProperty("funnel");
    const [figures] = foldAdsDays(rows);
    for (const key of ["addsToCart", "paymentInfo", "funnelMissing"]) expect(figures).not.toHaveProperty(key);
    const view = await adsDaysView(scope(), { from: "2026-11-02", to: "2026-11-02" }, await liveAds(scope()));
    expect(view.currencies[0].totals).not.toHaveProperty("addsToCart");
  });
});

describe("ad sets inside campaigns (adsets=1)", () => {
  it("nests each Meta campaign's ad sets by account and campaign, highest spend first, latest name, clipped to syncedThrough", async () => {
    await source("fa-a", "META_ADS", "act_1", { syncedThrough: "2026-11-03" });
    await source("fa-a", "GOOGLE_ADS", GOOGLE_ID);
    await day("META", "2026-11-02", "10.00");
    await day("META", "2026-11-02", "2.00", { campaign: "112" });
    await day("GOOGLE", "2026-11-02", "5.00", { campaign: "g1" });
    await adSet("2026-11-02", "222", { name: "Old name" });
    await adSet("2026-11-03", "222", { name: "Women 25-44 FR" });
    await adSet("2026-11-02", "223", { spend: "9.00" });
    await adSet("2026-11-04", "224"); // past syncedThrough
    await adSet("2026-11-02", "225", { campaign: "112" });
    const list = (await (await campaigns(req("ads/campaigns?from=2026-11-01&to=2026-11-05&adsets=1"), { params })).json()).campaigns as AdsCampaignDto[];
    const meta = list.find((c) => c.campaignId === "111")!;
    expect(meta.adSets!.map((a) => [a.adSetId, a.adSetName, a.spend])).toEqual([["223", "Ad set 223", "9.00"], ["222", "Women 25-44 FR", "8.00"]]);
    expect(meta.adSets![1]).toMatchObject({ platform: "META", accountId: "act_1", campaignId: "111", currency: "EUR", impressions: 800, clicks: 16, purchases: 2, purchaseValue: "24.00", ctr: 0.02, cpc: "0.50" });
    expect(meta.adSets![1]).not.toHaveProperty("status");
    expect(list.find((c) => c.campaignId === "112")!.adSets!.map((a) => a.adSetId)).toEqual(["225"]);
    expect(list.find((c) => c.platform === "GOOGLE")).not.toHaveProperty("adSets");
    // Without the flag, no ad sets.
    const plain = (await (await campaigns(req("ads/campaigns?from=2026-11-01&to=2026-11-05"), { params })).json()).campaigns as AdsCampaignDto[];
    expect(plain.every((c) => !("adSets" in c))).toBe(true);
  });

  it("ignores adsets=1 for Google, without reading AdSetDay", async () => {
    await source("fa-a", "GOOGLE_ADS", GOOGLE_ID);
    await day("GOOGLE", "2026-11-02", "5.00", { campaign: "g1" });
    const spy = vi.spyOn(prisma, "$queryRaw");
    const list = (await (await campaigns(req("ads/campaigns?from=2026-11-01&to=2026-11-05&adsets=1&platform=GOOGLE"), { params })).json()).campaigns as AdsCampaignDto[];
    expect(list.every((c) => !("adSets" in c))).toBe(true);
    expect(spy.mock.calls.some((c) => String((c[0] as { strings?: string[] }).strings ?? c[0]).includes("AdSetDay"))).toBe(false);
    spy.mockRestore();
  });

  it("reads only this brand's live accounts: brand B in the same workspace and brand C in another, on the same act_, never show", async () => {
    await source("fa-a", "META_ADS", "act_1");
    await source("fa-a", "META_ADS", "act_off", { status: "OFF" });
    await source("fa-b", "META_ADS", "act_1");
    await source("fa-c", "META_ADS", "act_1", { workspaceId: ws2 });
    await day("META", "2026-11-02", "10.00");
    await adSet("2026-11-02", "222");
    await adSet("2026-11-02", "300", { brandId: "fa-b", name: "Brand B secret" });
    await adSet("2026-11-02", "301", { brandId: "fa-c", workspaceId: ws2, name: "Brand C secret" });
    await adSet("2026-11-02", "302", { account: "act_off", name: "Off account" });
    const sets = await adsAdSets(scope(), { from: "2026-11-01", to: "2026-11-30" }, await liveAds(scope()));
    expect([...sets.values()].flat().map((a: AdsAdSetDto) => a.adSetId)).toEqual(["222"]);
    const body = await (await campaigns(req("ads/campaigns?from=2026-11-01&to=2026-11-30&adsets=1"), { params })).text();
    const exported = await (await exportAds(req("ads/export?format=csv&view=adsets&from=2026-11-01&to=2026-11-30"), { params })).text();
    for (const text of [body, exported]) expect(text).not.toMatch(/secret|Off account|"300"|,300,|301|302/);
  });
});

describe("the ad set export (view=adsets)", () => {
  it("one row per ad set day with the report's words; audited with its view", async () => {
    await source("fa-a", "META_ADS", "act_1");
    await day("META", "2026-11-02", "10.00", { name: "Spring sale" });
    await adSet("2026-11-02", "222", { name: "Women FR" });
    await adSet("2026-11-03", "222", { name: "Women FR" });
    const res = await exportAds(req("ads/export?format=csv&view=adsets&from=2026-11-01&to=2026-11-03"), { params });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="ads-adsets-2026-11-01-2026-11-03.csv"');
    const lines = await csvLines(res);
    expect(lines[0]).toBe("Day,Account,Campaign,Ad set,Currency,Orders,Cost,Impressions,Order value,Average CPC,Clicks,ROAS,CTR,CPM,Cost per order,Rate from");
    expect(lines.slice(1)).toEqual([
      "2026-11-02,act_1,Spring sale,Women FR,EUR,1,4,400,12,0.5,8,3,0.02,10,4,",
      "2026-11-03,act_1,Spring sale,Women FR,EUR,1,4,400,12,0.5,8,3,0.02,10,4,",
    ]);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "ads.export" } });
    expect(audit.metadata).toMatchObject({ format: "csv", view: "adsets", rows: 2 });
  });

  it("a Google-only export has no ad set rows", async () => {
    await source("fa-a", "GOOGLE_ADS", GOOGLE_ID);
    await adSet("2026-11-02", "222");
    const lines = await csvLines(await exportAds(req("ads/export?format=csv&view=adsets&platform=GOOGLE&from=2026-11-01&to=2026-11-03"), { params }));
    expect(lines).toHaveLength(1);
  });

  it("formula injection: ad set and campaign names are text in both formats", async () => {
    await source("fa-a", "META_ADS", "act_1");
    for (const [i, bad] of INJECT.entries()) {
      await day("META", "2026-11-02", "1.00", { campaign: `11${i}`, name: bad });
      await adSet("2026-11-02", `22${i}`, { campaign: `11${i}`, name: bad });
    }
    const csv = await (await exportAds(req("ads/export?format=csv&view=adsets&from=2026-11-01&to=2026-11-03"), { params })).text();
    // No cell (quoted or not) starts a formula.
    expect(csv.replace(/^\uFEFF/, "")).not.toMatch(/(^|,)"?[\s]*[=+@＝＋＠]/m);
    expect(csv).toContain(`"'=HYPERLINK(""http://x"",""y"")"`);
    expect(csv).toContain(",'+1+1,");
    expect(csv).toContain(",'@SUM(A1),");
    expect(csv).toContain(",'＝1,");
    const sheet = await sheetOf(await exportAds(req("ads/export?format=xlsx&view=adsets&from=2026-11-01&to=2026-11-03"), { params }));
    expect(sheet).not.toContain("<f>");
    expect(sheet).toMatch(/t="inlineStr"><is><t xml:space="preserve">=HYPERLINK\(&quot;http:\/\/x&quot;,&quot;y&quot;\)<\/t>/);
    expect(sheet).toMatch(/t="inlineStr"><is><t xml:space="preserve">\+1\+1<\/t>/);
  });

  it("xlsx carries two sheets: totals per ad set over the range, then one row per ad set per day", async () => {
    await source("fa-a", "META_ADS", "act_1");
    await day("META", "2026-11-02", "10.00", { name: "Spring sale" });
    await adSet("2026-11-02", "222", { name: "Women FR" });
    await adSet("2026-11-03", "222", { name: "Women FR" });
    const res = await exportAds(req("ads/export?format=xlsx&view=adsets&from=2026-11-01&to=2026-11-03"), { params });
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="ads-adsets-2026-11-01-2026-11-03.xlsx"');
    const book = await bookOf(res);
    expect(book["xl/workbook.xml"]).toContain('<sheet name="Ad set totals" sheetId="1" r:id="rId1"/><sheet name="Ad sets by day" sheetId="2" r:id="rId2"/>');
    expect(book["xl/worksheets/sheet1.xml"]).toContain('<autoFilter ref="A1:Q2"/>'); // 17 columns, 1 ad set
    expect(book["xl/worksheets/sheet1.xml"]).toContain(">Reach</t>");
    expect(book["xl/worksheets/sheet2.xml"]).toContain('<autoFilter ref="A1:P3"/>'); // 16 columns, 2 ad set days
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "ads.export" } });
    expect(audit.metadata).toMatchObject({ format: "xlsx", view: "adsets", rows: 2 });
  });

  it("csv view=adset-totals: one row per ad set over the range, highest spend first, reach and frequency from a kept reach read", async () => {
    await source("fa-a", "META_ADS", "act_1");
    await day("META", "2026-11-02", "10.00", { name: "Spring sale" });
    await adSet("2026-11-02", "222", { name: "Women FR" });
    await adSet("2026-11-03", "222", { name: "Women FR" });
    await adSet("2026-11-02", "223", { spend: "9.00" });
    await adSet("2026-11-02", "999", { brandId: "fa-b" }); // another brand on the same act_
    const url = "ads/export?format=csv&view=adset-totals&from=2026-11-01&to=2026-11-03";
    const header = "Account,Campaign,Ad set,Currency,Orders,Cost,Impressions,Order value,Average CPC,Clicks,ROAS,CTR,CPM,Cost per order,Reach,Frequency,Rate from";
    let res = await exportAds(req(url), { params });
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="ads-adset-totals-2026-11-01-2026-11-03.csv"');
    expect(await csvLines(res)).toEqual([
      header,
      "act_1,Spring sale,Ad set 223,EUR,1,9,400,12,1.13,8,1.33,0.02,22.5,9,,,",
      "act_1,Spring sale,Women FR,EUR,2,8,800,24,0.5,16,3,0.02,10,4,,,",
    ]);
    // The reach read the Ads tab kept for the same days (never a live call from an export).
    await putTransient(reachKey("fa-a", "act_1", { from: "2026-11-01", to: "2026-11-03" }), { v: { readAt: "2026-12-14T00:00:00.000Z", campaigns: {}, adSets: { "222": { reach: 300, frequency: 1.5 } } } }, 60_000);
    res = await exportAds(req(url), { params });
    expect((await csvLines(res))[2]).toBe("act_1,Spring sale,Women FR,EUR,2,8,800,24,0.5,16,3,0.02,10,4,300,1.5,");
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "ads.export" }, orderBy: { createdAt: "desc" } });
    expect(audit.metadata).toMatchObject({ format: "csv", view: "adset-totals", rows: 2 });
  });

  it("view is exactly campaigns, days or adsets", async () => {
    await source("fa-a", "META_ADS", "act_1");
    for (const view of ["weeks", "ADSETS", "adsets ", "adsets,days"]) {
      expect((await exportAds(req(`ads/export?format=csv&view=${encodeURIComponent(view)}&from=2026-11-01&to=2026-11-02`), { params })).status, view).toBe(400);
    }
    for (const view of ["campaigns", "days", "adsets", "adset-totals"]) {
      expect((await exportAds(req(`ads/export?format=csv&view=${view}&from=2026-11-01&to=2026-11-02`), { params })).status, view).toBe(200);
    }
  });
});

describe("the funnel in the exports", () => {
  it("the Days export and the campaign-day export gain Add to carts and Payment info (empty where not read)", async () => {
    await source("fa-a", "META_ADS", "act_1");
    await day("META", "2026-11-02", "10.00", { campaign: "111", adds: 5, pay: 2 });
    await day("META", "2026-11-03", "10.00", { campaign: "111" });
    const days = await csvLines(await exportAds(req("ads/export?format=csv&view=days&from=2026-11-02&to=2026-11-03"), { params }));
    expect(days[0]).toBe("Day,Currency,Orders,Cost,Impressions,Order value,Average CPC,Clicks,ROAS,CTR,CPM,Cost per order,Add to carts,Payment info,Rate from,Note");
    expect(days[1]).toMatch(/^2026-11-02,.*,5,2,,$/);
    expect(days[2]).toMatch(/^2026-11-03,.*,,,,$/);
    const rows = await csvLines(await exportAds(req("ads/export?format=csv&from=2026-11-02&to=2026-11-03"), { params }));
    expect(rows[0]).toBe("Day,Account,Campaign,Currency,Orders,Cost,Impressions,Order value,Average CPC,Clicks,ROAS,CTR,CPM,Cost per order,Add to carts,Payment info,Rate from,Platform");
    expect(rows[1]).toMatch(/,5,2,,Meta Ads$/);
    expect(rows[2]).toMatch(/,,,,Meta Ads$/);
  });

  it("Google exports don't carry the funnel columns: Google-only, and Google picked beside Meta", async () => {
    await source("fa-a", "GOOGLE_ADS", GOOGLE_ID);
    await day("GOOGLE", "2026-11-02", "10.00");
    const daysHeader = "Day,Currency,Orders,Cost,Impressions,Order value,Average CPC,Clicks,ROAS,CTR,CPM,Cost per order,Rate from,Note";
    const rowsHeader = "Day,Account,Campaign,Currency,Orders,Cost,Impressions,Order value,Average CPC,Clicks,ROAS,CTR,CPM,Cost per order,Rate from,Platform";
    const both = async (extra: string) => [
      (await csvLines(await exportAds(req(`ads/export?format=csv&view=days&from=2026-11-02&to=2026-11-02${extra}`), { params })))[0],
      (await csvLines(await exportAds(req(`ads/export?format=csv&from=2026-11-02&to=2026-11-02${extra}`), { params })))[0],
    ];
    expect(await both("")).toEqual([daysHeader, rowsHeader]);
    await source("fa-a", "META_ADS", "act_1");
    expect(await both("&platform=GOOGLE")).toEqual([daysHeader, rowsHeader]);
    const sheet = await sheetOf(await exportAds(req("ads/export?format=xlsx&from=2026-11-02&to=2026-11-02&platform=GOOGLE"), { params }));
    expect(sheet).not.toContain("Add to carts");
    // With Meta in the export they come back.
    expect((await both(""))[1]).toContain("Cost per order,Add to carts,Payment info,Rate from,Platform");
  });
});

describe("ad sets in euros (R2's rule)", () => {
  async function seed() {
    await prisma.currencyRate.create({ data: { currency: "USD", perEur: "2", effectiveFrom: new Date("2026-11-01T00:00:00Z") } });
    await source("fa-a", "META_ADS", "act_1");
    await day("META", "2026-11-02", "10.00", { campaign: "111", currency: "USD" });
    await day("META", "2026-11-02", "6.00", { campaign: "112", currency: "GBP" }); // no GBP rate
    await adSet("2026-11-02", "222", { campaign: "111", currency: "USD" });
    await adSet("2026-11-02", "333", { campaign: "112", currency: "GBP" });
  }

  it("a rated currency's ad sets are in euros under their EUR campaign row; one with no rate keeps its own, under its own row", async () => {
    await seed();
    const list = (await (await campaigns(req("ads/campaigns?from=2026-11-01&to=2026-11-03&adsets=1"), { params })).json()).campaigns as AdsCampaignDto[];
    const usd = list.find((c) => c.campaignId === "111")!;
    expect(usd.currency).toBe("EUR");
    expect(usd.adSets!.map((a) => [a.adSetId, a.currency, a.spend, a.purchaseValue, a.cpc])).toEqual([["222", "EUR", "2.00", "6.00", "0.25"]]);
    const gbp = list.find((c) => c.campaignId === "112")!;
    expect(gbp.currency).toBe("GBP");
    expect(gbp.adSets!.map((a) => [a.adSetId, a.currency, a.spend])).toEqual([["333", "GBP", "4.00"]]);
  });

  it("both ad set exports are in euros with Rate from; a row with no rate stays in its own currency, Rate from empty", async () => {
    await seed();
    const days = await csvLines(await exportAds(req("ads/export?format=csv&view=adsets&from=2026-11-01&to=2026-11-03"), { params }));
    expect(days.slice(1)).toEqual([
      "2026-11-02,act_1,Campaign 111,Ad set 222,EUR,1,2,400,6,0.25,8,3,0.02,5,2,2026-11-01",
      "2026-11-02,act_1,Campaign 112,Ad set 333,GBP,1,4,400,12,0.5,8,3,0.02,10,4,",
    ]);
    // Totals: EUR first, then the unconverted ones by currency, each by spend (never GBP 4 against EUR 2).
    await adSet("2026-11-02", "444", { campaign: "112", currency: "CHF", spend: "1.00" });
    const totals = await csvLines(await exportAds(req("ads/export?format=csv&view=adset-totals&from=2026-11-01&to=2026-11-03"), { params }));
    expect(totals.slice(1).map((l) => l.split(",").slice(2, 6).join(","))).toEqual([
      "Ad set 222,EUR,1,2",
      "Ad set 444,CHF,1,1",
      "Ad set 333,GBP,1,4",
    ]);
    expect(totals[1]).toBe("act_1,Campaign 111,Ad set 222,EUR,1,2,400,6,0.25,8,3,0.02,5,2,,,2026-11-01");
    expect(totals[3]).toBe("act_1,Campaign 112,Ad set 333,GBP,1,4,400,12,0.5,8,3,0.02,10,4,,,");
  });
});
