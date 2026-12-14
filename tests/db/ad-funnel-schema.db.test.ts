import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/server/db/prisma";

/** Task 8: the funnel columns and AdSetDay are additive; rows written without them read null. */
let ws: string;
beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-funnel-schema" } })).id;
  await prisma.brand.create({ data: { id: "fs-a", workspaceId: ws, slug: "fs-a", displayName: "A" } });
});

describe("ad funnel schema", () => {
  it("reads an AdDay row written without the funnel as null", async () => {
    await prisma.$executeRaw`
      INSERT INTO "AdDay" ("id", "workspaceId", "brandId", "platform", "accountId", "campaignId", "campaignName", "day", "currency", "spend", "impressions", "clicks", "purchases", "purchaseValue")
      VALUES ('old-row', ${ws}, 'fs-a', 'META', 'act_1', 'c1', 'C', '2026-11-01', 'EUR', 1, 1, 1, 0, 0)`;
    const row = await prisma.adDay.findUniqueOrThrow({ where: { id: "old-row" } });
    expect(row).toMatchObject({ addsToCart: null, paymentInfo: null });
  });

  it("keeps one AdSetDay row per brand, account, day and ad set", async () => {
    const data = { workspaceId: ws, brandId: "fs-a", accountId: "act_1", campaignId: "1", adSetId: "2", adSetName: "S", day: new Date("2026-11-01"), currency: "EUR", spend: "1", impressions: 1, clicks: 0, purchases: 0, purchaseValue: "0" };
    await prisma.adSetDay.create({ data });
    await expect(prisma.adSetDay.create({ data })).rejects.toThrow();
    expect(await prisma.adSetDay.createMany({ data: [data], skipDuplicates: true })).toEqual({ count: 0 });
  });
});
