import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  dataSource: { findFirst: vi.fn(), findMany: vi.fn() },
  $queryRaw: vi.fn(),
}));
vi.mock("@/server/db/prisma", () => ({ prisma: db }));
vi.mock("@/server/data/sales-read", () => ({ salesSummary: vi.fn() }));
vi.mock("@/server/data/ads-read", () => ({ adsSummary: vi.fn() }));
vi.mock("@/server/data/search-read", () => ({ searchSummary: vi.fn(), searchThrough: vi.fn(async () => "2026-11-20") }));
vi.mock("@/server/data/post-metrics-read", () => ({ postsWithMetrics: vi.fn() }));
vi.mock("@/server/ads/alerts", () => ({ listAlerts: vi.fn(async () => ({ alerts: [], more: 0 })) }));
vi.mock("@/server/seo/declines", () => ({ listSeoAlerts: vi.fn(async () => ({ alerts: [], more: 0 })) }));

import type { DigestBody } from "@/shared";
import type { PermissionKey } from "@/server/auth/permissions.catalog";
import { adsSummary } from "@/server/data/ads-read";
import { postsWithMetrics } from "@/server/data/post-metrics-read";
import { salesSummary } from "@/server/data/sales-read";
import { searchSummary, searchThrough } from "@/server/data/search-read";
import { zoneToday } from "@/server/data/sources";
import { brandSections, brandWeek, clearSectionMemo, endedWeek, refilterDigest, sweepAt } from "@/server/digest/build";

const scope = { workspaceId: "w", brandId: "b" };
const WEEK = { from: "2026-11-16", to: "2026-11-22" };
const NOW = new Date("2026-11-23T08:00:00Z");
const ZERO = { clicks: 0, impressions: 0, ctr: null, position: null };
const totals = (c: string, n: number) => ({ currency: c, totals: { orders: n, gross: "0.00", discounts: "0.00", netSales: `${n}0.00`, total: "0.00", refunded: "0.00" }, previous: {}, days: [], netExVat: `${n}0.00`, exVatFrom: null, exVatMissing: 0 });
const MANAGER = new Set<string>(["brand.read", "analytics.read", "crm.read", "ads.read", "tasks.read"]);

afterEach(() => vi.unstubAllEnvs());
beforeEach(() => {
  vi.clearAllMocks();
  clearSectionMemo();
  db.$queryRaw.mockResolvedValue([{ published: 2, scheduled: 1, awaitingApproval: 0 }]);
  db.dataSource.findFirst.mockResolvedValue({ syncedThrough: new Date("2026-11-20T00:00:00Z"), lastResult: null });
  db.dataSource.findMany.mockResolvedValue([{ kind: "META_ADS", externalId: "act_1", syncedThrough: new Date("2026-11-22T00:00:00Z"), lastResult: null }]);
  vi.mocked(salesSummary).mockResolvedValue({ currencies: [totals("EUR", 3), totals("USD", 1)], unread: [] } as never);
  vi.mocked(adsSummary).mockResolvedValue({ totals: [], previous: [], previousRange: WEEK, byPlatform: [], previousCovered: true });
  vi.mocked(searchSummary).mockResolvedValue({ hasSite: true, daysIn: "America/Los_Angeles", range: WEEK, previousRange: WEEK, totals: { ...ZERO, impressions: 5 }, previous: ZERO, days: [], dataFrom: "2026-01-01", historyRead: true, previousCovered: true });
  vi.mocked(postsWithMetrics).mockResolvedValue([]);
});

describe("the digest's week", () => {
  it("is the Monday–Sunday that ended before today's week", () => {
    expect(endedWeek("2026-11-23")).toEqual(WEEK); // a Monday
    expect(endedWeek("2026-11-29")).toEqual(WEEK); // the Sunday after
  });

  it("a brand in Asia/Kolkata and one in Europe/Paris each use their own ended week", () => {
    const sundayEvening = new Date("2026-11-22T20:00:00Z"); // Monday 01:30 in Kolkata, still Sunday in Paris
    expect(endedWeek(zoneToday("Asia/Kolkata", sundayEvening))).toEqual(WEEK);
    expect(endedWeek(zoneToday("Europe/Paris", sundayEvening))).toEqual({ from: "2026-11-09", to: "2026-11-15" });
  });
});

describe("brandWeek at the sweep", () => {
  it("west of UTC (still Sunday at the 05:00 UTC sweep) takes the week before, whose Sunday the syncs read", () => {
    const at = sweepAt("2026-11-16"); // Monday 2026-11-23 05:00 UTC
    expect(at.toISOString()).toBe("2026-11-23T05:00:00.000Z");
    const before = { from: "2026-11-09", to: "2026-11-15" };
    expect(brandWeek("America/Chicago", at)).toEqual(before);
    expect(brandWeek("Pacific/Honolulu", at)).toEqual(before);
    expect(brandWeek("Europe/Paris", at)).toEqual(WEEK);
    expect(brandWeek("UTC", at)).toEqual(WEEK);
  });
});

describe("brandSections", () => {
  it("is computed once per brand and set of keys, again for another set", async () => {
    await brandSections(scope, MANAGER, WEEK, "UTC", NOW);
    await brandSections(scope, new Set([...MANAGER, "inbox.read"]), WEEK, "UTC", NOW); // inbox.read changes no shared section
    expect(salesSummary).toHaveBeenCalledTimes(1);
    await brandSections(scope, new Set(["brand.read", "analytics.read"]), WEEK, "UTC", NOW);
    expect(salesSummary).toHaveBeenCalledTimes(1);
    expect(searchSummary).toHaveBeenCalledTimes(2);
  });

  it("a viewer's keys give content, SEO and posts only", async () => {
    const kinds = (await brandSections(scope, new Set(["brand.read", "analytics.read", "tasks.read"]), WEEK, "UTC", NOW)).map((s) => s.kind);
    expect(kinds).toEqual(["content", "seo", "posts"]);
  });

  it("SEO reads the 7 days ending on the last one Google has reported", async () => {
    const seo = (await brandSections(scope, MANAGER, WEEK, "UTC", NOW)).find((s) => s.kind === "seo");
    expect(searchSummary).toHaveBeenCalledWith(scope, { from: "2026-11-14", to: "2026-11-20" }, { manage: false });
    expect(seo).toMatchObject({ data: { range: { from: "2026-11-14", to: "2026-11-20" } } });
  });

  it("a never-synced source is No data yet (null), not 0", async () => {
    db.dataSource.findFirst.mockResolvedValue(null);
    vi.mocked(searchThrough).mockResolvedValueOnce(null);
    const sections = await brandSections(scope, MANAGER, WEEK, "UTC", NOW);
    expect(sections.find((s) => s.kind === "sales")).toMatchObject({ data: null });
    expect(sections.find((s) => s.kind === "seo")).toMatchObject({ data: null });
    expect(salesSummary).not.toHaveBeenCalled();
  });

  it.each([[["2026-11-20"], null], [[], []]])("a week without orders, unread days %j: sales data %j", async (unread, data) => {
    vi.mocked(salesSummary).mockResolvedValueOnce({ currencies: [], unread } as never);
    expect((await brandSections(scope, MANAGER, WEEK, "UTC", NOW)).find((s) => s.kind === "sales")).toEqual({ kind: "sales", key: "crm.read", data });
  });

  it("two currencies stay apart", async () => {
    const sales = (await brandSections(scope, MANAGER, WEEK, "UTC", NOW)).find((s) => s.kind === "sales");
    expect(sales).toMatchObject({ data: [{ currency: "EUR", orders: 3, netExVat: "30.00" }, { currency: "USD", orders: 1, netExVat: "10.00" }] });
  });

  it("digest revenue is netExVat: never the VAT-included net, none when it isn't known", async () => {
    vi.mocked(salesSummary).mockResolvedValueOnce({ currencies: [
      { ...totals("EUR", 3), netExVat: "25.00", exVatFrom: "2026-11-18" },
      { ...totals("USD", 1), netExVat: null, exVatFrom: "2026-11-23" },
    ], unread: [] } as never);
    const sales = (await brandSections(scope, MANAGER, WEEK, "UTC", NOW)).find((s) => s.kind === "sales");
    expect(sales).toEqual({ kind: "sales", key: "crm.read", data: [
      { currency: "EUR", orders: 3, netExVat: "25.00", exVatFrom: "2026-11-18", exVatMissing: 0 },
      { currency: "USD", orders: 1, netExVat: null, exVatFrom: "2026-11-23", exVatMissing: 0 },
    ] });
  });

  it("ads: Meta Ads and Google Ads as two blocks from their own platform's totals, never added together", async () => {
    vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
    const t = (currency: string, spend: string) => ({ currency, spend, purchases: 2.5, purchaseValue: "10.00", roas: 1, costPerPurchase: "4.00" });
    vi.mocked(adsSummary).mockResolvedValue({
      totals: [t("EUR", "30.00")], previous: [], previousRange: WEEK, previousCovered: true,
      byPlatform: [{ platform: "META", totals: [t("EUR", "10.00")], previous: [], previousCovered: true }, { platform: "GOOGLE", totals: [t("EUR", "20.00")], previous: [], previousCovered: true }],
    });
    db.dataSource.findMany.mockResolvedValue([
      { kind: "META_ADS", externalId: "act_1", syncedThrough: new Date("2026-11-22T00:00:00Z"), lastResult: null },
      { kind: "GOOGLE_ADS", externalId: "123", syncedThrough: new Date("2026-11-22T00:00:00Z"), lastResult: null },
    ]);
    const row = (spend: string) => ({ currency: "EUR", spend, purchases: 2.5, purchaseValue: "10.00", roas: 1 });
    expect((await brandSections(scope, MANAGER, WEEK, "UTC", NOW)).find((s) => s.kind === "ads")).toEqual({ kind: "ads", key: "ads.read", data: [row("10.00")], google: [row("20.00")], was: { META: [], GOOGLE: [] } });
    expect(adsSummary).toHaveBeenCalledTimes(2); // each platform on its own, so its own days decide the comparison
    // Google connected but not synced yet: its block is No data yet; no Google account: no Google block at all.
    clearSectionMemo();
    db.dataSource.findMany.mockResolvedValue([
      { kind: "META_ADS", externalId: "act_1", syncedThrough: new Date("2026-11-22T00:00:00Z"), lastResult: null },
      { kind: "GOOGLE_ADS", externalId: "123", syncedThrough: null, lastResult: null },
    ]);
    expect((await brandSections(scope, MANAGER, WEEK, "UTC", NOW)).find((s) => s.kind === "ads")).toMatchObject({ data: [row("10.00")], google: null });
    clearSectionMemo();
    db.dataSource.findMany.mockResolvedValue([{ kind: "META_ADS", externalId: "act_1", syncedThrough: new Date("2026-11-22T00:00:00Z"), lastResult: null }]);
    expect((await brandSections(scope, MANAGER, WEEK, "UTC", NOW)).find((s) => s.kind === "ads")).not.toHaveProperty("google");
    // Google only: the section says there is no Meta account, so no Meta line is shown.
    clearSectionMemo();
    db.dataSource.findMany.mockResolvedValue([{ kind: "GOOGLE_ADS", externalId: "123", syncedThrough: new Date("2026-11-22T00:00:00Z"), lastResult: null }]);
    expect((await brandSections(scope, MANAGER, WEEK, "UTC", NOW)).find((s) => s.kind === "ads")).toMatchObject({ data: null, google: [row("20.00")], hasMeta: false });
  });

  it("ads: connected accounts only (owner B6), and through which day a platform is synced when it stops before the week's end (N5)", async () => {
    vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
    const t = (currency: string, spend: string) => ({ currency, spend, purchases: 1, purchaseValue: "10.00", roas: 1, costPerPurchase: "4.00" });
    vi.mocked(adsSummary).mockResolvedValue({ totals: [], previous: [], previousRange: WEEK, previousCovered: true, byPlatform: [{ platform: "META", totals: [t("EUR", "10.00")], previous: [], previousCovered: true }, { platform: "GOOGLE", totals: [t("EUR", "5.00")], previous: [], previousCovered: true }] });
    db.dataSource.findMany.mockResolvedValue([
      { kind: "META_ADS", status: "ACTIVE", externalId: "act_1", syncedThrough: new Date("2026-11-22T00:00:00Z"), lastResult: null },
      { kind: "GOOGLE_ADS", status: "ACTIVE", externalId: "123", syncedThrough: new Date("2026-11-20T00:00:00Z"), lastResult: null },
    ]);
    const ads = (await brandSections(scope, MANAGER, WEEK, "UTC", NOW)).find((s) => s.kind === "ads");
    expect(ads).toMatchObject({ through: { GOOGLE: "2026-11-20" } });
    expect(ads).not.toHaveProperty("through.META");
    // The summary reads the live accounts it was given, the same rule as the Ads tab.
    expect(vi.mocked(adsSummary).mock.calls.map((c) => c[2].live)).toMatchObject([{ META: { externalIds: ["act_1"], syncedThrough: "2026-11-22" } }, { GOOGLE: { externalIds: ["123"], syncedThrough: "2026-11-20" } }]);
  });

  it("ads: a platform whose sync stopped before the week reads no data yet with its day, never no spend (review D1)", async () => {
    vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
    const t = { currency: "EUR", spend: "5.00", purchases: 1, purchaseValue: "10.00", roas: 2, costPerPurchase: "5.00" };
    vi.mocked(adsSummary).mockResolvedValue({ totals: [], previous: [], previousRange: WEEK, previousCovered: true, byPlatform: [{ platform: "META", totals: [], previous: [], previousCovered: true }, { platform: "GOOGLE", totals: [t], previous: [], previousCovered: true }] });
    db.dataSource.findMany.mockResolvedValue([
      { kind: "META_ADS", status: "ACTIVE", externalId: "act_1", syncedThrough: new Date("2026-11-10T00:00:00Z"), lastResult: null },
      { kind: "GOOGLE_ADS", status: "ACTIVE", externalId: "123", syncedThrough: new Date("2026-11-22T00:00:00Z"), lastResult: null },
    ]);
    const ads = (await brandSections(scope, MANAGER, WEEK, "UTC", NOW)).find((s) => s.kind === "ads");
    expect(ads).toMatchObject({ data: null, google: [{ currency: "EUR", spend: "5.00" }], through: { META: "2026-11-10" } });
  });

  it("ads: the week before per platform, only where that platform's synced history covers it (owner 2026-12-08)", async () => {
    vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
    const t = (spend: string) => ({ currency: "EUR", spend, purchases: 1, purchaseValue: "10.00", roas: 1, costPerPurchase: "4.00" });
    vi.mocked(adsSummary).mockResolvedValue({ totals: [], previous: [], previousRange: WEEK, previousCovered: false, byPlatform: [{ platform: "META", totals: [t("10.00")], previous: [t("8.00")], previousCovered: true }, { platform: "GOOGLE", totals: [t("5.00")], previous: [], previousCovered: false }] });
    db.dataSource.findMany.mockResolvedValue([
      { kind: "META_ADS", status: "ACTIVE", externalId: "act_1", syncedThrough: new Date("2026-11-22T00:00:00Z"), lastResult: null },
      { kind: "GOOGLE_ADS", status: "ACTIVE", externalId: "123", syncedThrough: new Date("2026-11-20T00:00:00Z"), lastResult: null },
    ]);
    const ads = (await brandSections(scope, MANAGER, WEEK, "UTC", NOW)).find((s) => s.kind === "ads");
    expect(ads).toMatchObject({ was: { META: [{ currency: "EUR", spend: "8.00" }], GOOGLE: null } });
    expect((ads as { previousDays?: object }).previousDays).toEqual({ GOOGLE: 5 }); // Meta's is the whole week
  });

  it("seo: the week before only when stored history covers it (owner 2026-12-08)", async () => {
    const covered = (await brandSections(scope, MANAGER, WEEK, "UTC", NOW)).find((s) => s.kind === "seo");
    expect(covered).toMatchObject({ data: { previous: ZERO } });
    clearSectionMemo();
    vi.mocked(searchSummary).mockResolvedValue({ hasSite: true, daysIn: "America/Los_Angeles", range: WEEK, previousRange: WEEK, totals: { ...ZERO, impressions: 5 }, previous: ZERO, days: [], dataFrom: "2026-11-14", historyRead: true, previousCovered: false });
    const seo = (await brandSections(scope, MANAGER, WEEK, "UTC", NOW)).find((s) => s.kind === "seo");
    expect(seo).toMatchObject({ data: { totals: { impressions: 5 }, previousCovered: false, dataFrom: "2026-11-14" } });
    expect(seo).not.toHaveProperty("data.previous");
    expect(covered).toMatchObject({ data: { previousCovered: true } });
  });

  it("a failing section drops only itself", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(salesSummary).mockRejectedValue(new Error("boom"));
    const kinds = (await brandSections(scope, MANAGER, WEEK, "UTC", NOW)).map((s) => s.kind);
    expect(kinds).toEqual(["content", "seo", "posts", "ads"]);
  });
});

describe("refilterDigest", () => {
  const body: DigestBody = {
    brands: [
      {
        brandId: "b",
        brandName: "Old name",
        week: WEEK,
        sections: [
          { kind: "content", key: "brand.read", published: 1, scheduled: 0, awaitingApproval: 0 },
          { kind: "tasks", key: "tasks.read", crm: true, done: 1, open: 2, overdue: 0, overdueTasks: [] },
          { kind: "sales", key: "crm.read", data: [] },
        ],
      },
      { brandId: "gone", brandName: "Gone", week: WEEK, sections: [{ kind: "content", key: "brand.read", published: 1, scheduled: 0, awaitingApproval: 0 }] },
    ],
  };
  const access = (keys: string[]) => new Map([["b", { brandName: "B", perms: new Set(keys as PermissionKey[]), clientReviewer: false }]]);

  it("drops sections whose key was lost, brands no longer reached, and CRM-counted tasks without the keys", () => {
    expect(refilterDigest(body, access(["brand.read", "tasks.read", "crm.read", "inbox.read"])).brands.map((b) => [b.brandName, b.sections.map((s) => s.kind)])).toEqual([["B", ["content", "tasks", "sales"]]]);
    expect(refilterDigest(body, access(["brand.read", "tasks.read"])).brands[0]!.sections.map((s) => s.kind)).toEqual(["content"]);
  });
});
