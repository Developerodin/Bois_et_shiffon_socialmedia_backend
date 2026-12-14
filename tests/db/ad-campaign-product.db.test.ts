import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";

/** AdCampaignProduct, the table itself: its unique key, the brand cascade, and the brand scope of a read. */
let ws: string;
const row = (brandId: string, itemKey: string, extra: Partial<Prisma.AdCampaignProductUncheckedCreateInput> = {}): Prisma.AdCampaignProductUncheckedCreateInput => ({
  workspaceId: ws, brandId, platform: "GOOGLE", accountId: "1234567890", campaignId: "222", source: "SHOPPING", itemKey,
  title: "Oslo Chair", productId: null, currency: "EUR",
  cost30: "12.50", clicks30: 9, impressions30: 400, conversions30: "1.00", conversionValue30: "80.00",
  cost7: "3.10", clicks7: 2, impressions7: 90, conversions7: "0.00", conversionValue7: "0.00",
  readAt: new Date("2026-12-14T03:10:00Z"), ...extra,
});

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ad-campaign-product" } })).id;
  for (const id of ["acp-a", "acp-b", "acp-gone"]) await prisma.brand.create({ data: { id, workspaceId: ws, slug: id, displayName: id } });
});
beforeEach(async () => {
  await prisma.adCampaignProduct.deleteMany({});
});

describe("AdCampaignProduct", () => {
  it("the unique key refuses a second row for one (brand, platform, account, campaign, source, key); another source or brand is fine", async () => {
    await prisma.adCampaignProduct.create({ data: row("acp-a", "shopify_fr_1_2") });
    await expect(prisma.adCampaignProduct.create({ data: row("acp-a", "shopify_fr_1_2") })).rejects.toMatchObject({ code: "P2002" });
    await prisma.adCampaignProduct.create({ data: row("acp-a", "shopify_fr_1_2", { source: "URL" }) });
    await prisma.adCampaignProduct.create({ data: row("acp-b", "shopify_fr_1_2") });
    expect(await prisma.adCampaignProduct.count()).toBe(3);
  });

  it("deleting a brand deletes its rows only", async () => {
    await prisma.adCampaignProduct.create({ data: row("acp-gone", "a") });
    await prisma.adCampaignProduct.create({ data: row("acp-a", "a") });
    await prisma.brand.delete({ where: { id: "acp-gone" } });
    expect((await prisma.adCampaignProduct.findMany()).map((r) => r.brandId)).toEqual(["acp-a"]);
  });

  it("a read scoped to brand B never returns brand A's row for the same account and campaign", async () => {
    await prisma.adCampaignProduct.create({ data: row("acp-a", "only-a") });
    const b = await prisma.adCampaignProduct.findMany({ where: { workspaceId: ws, brandId: "acp-b", platform: "GOOGLE", accountId: "1234567890", campaignId: "222" } });
    expect(b).toEqual([]);
  });

  it("keeps money to two places and the figures as written", async () => {
    const r = await prisma.adCampaignProduct.create({ data: row("acp-a", "k", { cost30: "1234.56", conversions30: "0.33" }) });
    expect([r.cost30.toFixed(2), r.conversions30.toFixed(2), r.clicks30, r.impressions7]).toEqual(["1234.56", "0.33", 9, 90]);
  });
});
