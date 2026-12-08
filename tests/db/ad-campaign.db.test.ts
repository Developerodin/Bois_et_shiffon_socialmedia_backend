import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db/prisma";
import { READ_EVERY_MS, refreshCampaigns, writeCampaigns } from "@/server/data/ad-campaigns";
import type { CampaignRead } from "@/server/data/ad-window";

/** AdCampaign against Postgres: the bulk upsert, REMOVED only after a complete read and only within one account. */
let ws: string;
const src = (externalId: string, brandId = "ac-a") => ({ id: `s-${externalId}`, workspaceId: ws, brandId, externalId });
const camp = (campaignId: string, extra: Partial<CampaignRead> = {}): CampaignRead => ({
  campaignId, name: `Campaign ${campaignId}`, status: "ACTIVE", platformStatus: "ACTIVE", deliveryStatus: null, objective: "OUTCOME_SALES",
  budget: "25.00", budgetPeriod: "DAILY", budgetShared: false, startAt: new Date("2026-12-01T09:00:00Z"), endAt: null, ...extra,
});
const rows = (brandId = "ac-a") => prisma.adCampaign.findMany({ where: { brandId }, orderBy: [{ accountId: "asc" }, { campaignId: "asc" }] });

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ad-campaign" } })).id;
  for (const id of ["ac-a", "ac-b"]) await prisma.brand.create({ data: { id, workspaceId: ws, slug: id, displayName: id } });
});
beforeEach(async () => {
  await prisma.adCampaign.deleteMany({});
  vi.restoreAllMocks();
});

describe("writeCampaigns", () => {
  it("upserts in place and marks missing campaigns REMOVED, only in this account", async () => {
    await writeCampaigns(src("act_1"), "META", [camp("1"), camp("2", { budget: null, budgetPeriod: null })]);
    await writeCampaigns(src("act_2"), "META", [camp("9")]);
    await writeCampaigns(src("act_1", "ac-b"), "META", [camp("1")]);
    await writeCampaigns(src("act_1"), "META", [camp("1", { name: "Renamed", status: "PAUSED", platformStatus: "PAUSED", budget: "30.50" })]);

    const a = await rows();
    expect(a.map((r) => [r.accountId, r.campaignId, r.status])).toEqual([["act_1", "1", "PAUSED"], ["act_1", "2", "REMOVED"], ["act_2", "9", "ACTIVE"]]);
    expect(a[0]).toMatchObject({ name: "Renamed", platformStatus: "PAUSED", budgetPeriod: "DAILY", workspaceId: ws });
    expect(a[0].budget!.toString()).toBe("30.5");
    expect(a[1].budget).toBeNull();
    expect(a[0].startAt!.toISOString()).toBe("2026-12-01T09:00:00.000Z");
    expect((await rows("ac-b")).map((r) => r.status)).toEqual(["ACTIVE"]); // another brand's same account id untouched
    expect(await prisma.adCampaign.count({ where: { brandId: "ac-a" } })).toBe(3); // never deleted
  });

  it("brings a REMOVED campaign back when it reappears", async () => {
    await writeCampaigns(src("act_1"), "META", [camp("1")]);
    await writeCampaigns(src("act_1"), "META", [camp("2")]);
    await writeCampaigns(src("act_1"), "META", [camp("1"), camp("2")]);
    expect((await rows()).map((r) => r.status)).toEqual(["ACTIVE", "ACTIVE"]);
  });

  it("a complete empty read marks every campaign of the account REMOVED", async () => {
    await writeCampaigns(src("act_1"), "META", [camp("1")]);
    expect(await writeCampaigns(src("act_1"), "META", [])).toBe(0);
    expect((await rows()).map((r) => r.status)).toEqual(["REMOVED"]);
  });
});

describe("refreshCampaigns", () => {
  it("writes nothing on a stopped read, skips fresh accounts and never throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await writeCampaigns(src("act_1"), "META", [camp("1")], new Date(Date.now() - READ_EVERY_MS - 1000));
    await refreshCampaigns(src("act_1"), "META", async () => ({ campaigns: null, stoppedReason: "rate_limited" }));
    expect((await rows()).map((r) => r.status)).toEqual(["ACTIVE"]);

    await expect(refreshCampaigns(src("act_1"), "META", async () => { throw new Error("boom"); })).resolves.toBeUndefined();

    const read = vi.fn(async () => ({ campaigns: [camp("2")] }));
    await refreshCampaigns(src("act_1"), "META", read);
    expect((await rows()).map((r) => [r.campaignId, r.status])).toEqual([["1", "REMOVED"], ["2", "ACTIVE"]]);
    await refreshCampaigns(src("act_1"), "META", read); // read just now: not again
    expect(read).toHaveBeenCalledTimes(1);
  });
});
