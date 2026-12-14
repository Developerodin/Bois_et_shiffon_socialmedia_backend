import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/server/db/prisma";
import { replaceAdDays } from "@/server/data/ad-sync";
import type { AdDayResult, AdSetDay, CampaignDay } from "@/server/data/ad-window";

/** Task 10a: the writer keeps AdDay (with the funnel) and AdSetDay in step, one transaction per chunk. */
let ws: string;
let ws2: string;
const camp = (campaignId: string, extra: Partial<CampaignDay> = {}): CampaignDay => ({
  campaignId, name: `Campaign ${campaignId}`, spend: "10.00", impressions: 100, clicks: 5, purchases: "1", purchaseValue: "40.00", ...extra,
});
const set = (adSetId: string, extra: Partial<AdSetDay> = {}): AdSetDay => ({
  campaignId: "111", adSetId, name: `Ad set ${adSetId}`, spend: "4.00", impressions: 40, clicks: 2, purchases: "1", purchaseValue: "20.00", ...extra,
});
const source = (brandId = "as-a", workspaceId = ws, externalId = "act_1") => ({ workspaceId, brandId, externalId });
const adSetRows = (brandId: string) => prisma.adSetDay.findMany({ where: { brandId }, orderBy: [{ day: "asc" }, { adSetId: "asc" }] });

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ad-sync" } })).id;
  ws2 = (await prisma.workspace.create({ data: { name: "W2", slug: "w-ad-sync-2" } })).id;
  for (const id of ["as-a", "as-b"]) await prisma.brand.create({ data: { id, workspaceId: ws, slug: id, displayName: id } });
  await prisma.brand.create({ data: { id: "as-c", workspaceId: ws2, slug: "as-c", displayName: "as-c" } });
});
beforeEach(async () => {
  await prisma.adDay.deleteMany({});
  await prisma.adSetDay.deleteMany({});
});

describe("replaceAdDays: funnel and ad sets", () => {
  it("writes Meta's funnel on AdDay and the day's ad sets, scoped by the source row", async () => {
    const chunk: AdDayResult[] = [
      { day: "2026-11-01", campaigns: [camp("111", { addsToCart: 7, paymentInfo: 2 })], adSets: [set("222"), set("223")] },
      { day: "2026-11-02", campaigns: [camp("111", { addsToCart: 0, paymentInfo: 0 })], adSets: [] },
    ];
    await replaceAdDays(source(), "META", "INR", chunk);
    const days = await prisma.adDay.findMany({ where: { brandId: "as-a" }, orderBy: { day: "asc" } });
    expect(days.map((d) => [d.addsToCart, d.paymentInfo])).toEqual([[7, 2], [0, 0]]);
    const sets = await adSetRows("as-a");
    expect(sets).toHaveLength(2);
    expect(sets[0]).toMatchObject({ workspaceId: ws, brandId: "as-a", accountId: "act_1", campaignId: "111", adSetId: "222", adSetName: "Ad set 222", currency: "INR", impressions: 40, clicks: 2 });
    expect(sets[0].spend.toFixed(2)).toBe("4.00");
  });

  it("a Meta day whose funnel the read left out still writes numbers, never null", async () => {
    await replaceAdDays(source(), "META", "EUR", [{ day: "2026-11-01", campaigns: [camp("111")] }]);
    const [d] = await prisma.adDay.findMany({ where: { brandId: "as-a" } });
    expect([d.addsToCart, d.paymentInfo]).toEqual([0, 0]);
  });

  it("a Meta chunk with no ad sets deletes the old ones of its days, and only of its days", async () => {
    await replaceAdDays(source(), "META", "EUR", [
      { day: "2026-11-01", campaigns: [camp("111")], adSets: [set("222")] },
      { day: "2026-11-02", campaigns: [camp("111")], adSets: [set("222")] },
    ]);
    await replaceAdDays(source(), "META", "EUR", [{ day: "2026-11-02", campaigns: [camp("111")], adSets: [] }]);
    expect((await adSetRows("as-a")).map((r) => r.day.toISOString().slice(0, 10))).toEqual(["2026-11-01"]);
    // Ad sets missing from the answer (no adSets at all) are gone too: the day is replaced whole.
    await replaceAdDays(source(), "META", "EUR", [{ day: "2026-11-01", campaigns: [] }]);
    expect(await adSetRows("as-a")).toEqual([]);
  });

  it("never touches another brand's ad sets on the same ad account, in this workspace or another", async () => {
    await replaceAdDays(source("as-b"), "META", "EUR", [{ day: "2026-11-01", campaigns: [camp("111")], adSets: [set("222")] }]);
    await replaceAdDays(source("as-c", ws2), "META", "EUR", [{ day: "2026-11-01", campaigns: [camp("111")], adSets: [set("222")] }]);
    await replaceAdDays(source(), "META", "EUR", [{ day: "2026-11-01", campaigns: [camp("111")], adSets: [] }]);
    expect(await adSetRows("as-b")).toHaveLength(1);
    expect(await adSetRows("as-c")).toHaveLength(1);
  });

  it("Google writes a null funnel and leaves AdSetDay alone", async () => {
    await replaceAdDays(source(), "META", "EUR", [{ day: "2026-11-01", campaigns: [camp("111")], adSets: [set("222")] }]);
    await replaceAdDays(source(), "GOOGLE", "EUR", [{ day: "2026-11-01", campaigns: [camp("9", { addsToCart: 3 })] }]);
    const google = await prisma.adDay.findFirstOrThrow({ where: { brandId: "as-a", platform: "GOOGLE" } });
    expect([google.addsToCart, google.paymentInfo]).toEqual([null, null]);
    expect(await adSetRows("as-a")).toHaveLength(1);
  });

  it("cuts ad set names to 500 characters", async () => {
    await replaceAdDays(source(), "META", "EUR", [{ day: "2026-11-01", campaigns: [], adSets: [set("222", { name: "x".repeat(900) })] }]);
    expect((await adSetRows("as-a"))[0].adSetName).toHaveLength(500);
  });

  it("is one transaction: a failing ad set insert keeps the old AdDay rows", async () => {
    await replaceAdDays(source(), "META", "EUR", [{ day: "2026-11-01", campaigns: [camp("111", { spend: "5.00" })], adSets: [set("222")] }]);
    // Past Decimal(14, 2): the AdSetDay insert fails after the AdDay delete and insert.
    await expect(replaceAdDays(source(), "META", "EUR", [{ day: "2026-11-01", campaigns: [camp("111", { spend: "6.00" })], adSets: [set("222", { spend: "1e20" })] }])).rejects.toThrow();
    const [d] = await prisma.adDay.findMany({ where: { brandId: "as-a" } });
    expect(d.spend.toFixed(2)).toBe("5.00");
    expect(await adSetRows("as-a")).toHaveLength(1);
  });
});
