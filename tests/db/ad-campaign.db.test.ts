import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db/prisma";
import { refreshCampaigns, writeCampaigns } from "@/server/data/ad-campaigns";
import type { CampaignRead } from "@/server/data/ad-window";
import { adsCampaigns, adsExportRows } from "@/server/data/ads-read";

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
  await prisma.adDay.deleteMany({});
  await prisma.dataSource.deleteMany({});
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
  it("records every attempt, so a stopped, failed or empty read waits READ_EVERY_MS too; writes only a complete read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = await prisma.dataSource.create({ data: { workspaceId: ws, brandId: "ac-a", kind: "META_ADS", externalId: "act_1", label: "A", settings: { currency: "EUR" } } });
    const fresh = () => prisma.dataSource.findUniqueOrThrow({ where: { id: s.id } });
    const later = (h: number) => new Date(Date.now() + h * 3_600_000);
    await writeCampaigns(src("act_1"), "META", [camp("1")]);

    await refreshCampaigns(s, "META", async () => ({ campaigns: null, stoppedReason: "rate_limited" }));
    expect((await rows()).map((r) => r.status)).toEqual(["ACTIVE"]);
    expect((await fresh()).settings).toMatchObject({ currency: "EUR", campaignsTriedAt: expect.any(String) });

    const read = vi.fn(async () => ({ campaigns: [camp("2")] }));
    await refreshCampaigns(await fresh(), "META", read); // the stopped read was just tried: not again
    expect(read).not.toHaveBeenCalled();

    await expect(refreshCampaigns(await fresh(), "META", async () => { throw new Error("boom"); }, later(7))).resolves.toBeUndefined();
    await refreshCampaigns(await fresh(), "META", read, later(14));
    expect(read).toHaveBeenCalledTimes(1);
    expect((await rows()).map((r) => [r.campaignId, r.status])).toEqual([["1", "REMOVED"], ["2", "ACTIVE"]]);
  });
});

describe("adsCampaigns with campaign reads", () => {
  const scope = () => ({ workspaceId: ws, brandId: "ac-a" });
  const range = { from: "2026-12-01", to: "2026-12-07" };
  const live = { META: { externalIds: ["act_1"], syncedThrough: "2026-12-31", offCount: 0 } };
  const now = new Date("2026-12-08T12:00:00Z");
  const day = (campaignId: string, spend: string, accountId = "act_1") => ({
    workspaceId: ws, brandId: "ac-a", platform: "META" as const, accountId, campaignId, campaignName: `Old ${campaignId}`, day: new Date("2026-12-03"),
    currency: "EUR", spend, impressions: 100, clicks: 10, purchases: "0", purchaseValue: "0",
  });

  beforeEach(async () => {
    await prisma.dataSource.create({ data: { workspaceId: ws, brandId: "ac-a", kind: "META_ADS", externalId: "act_1", label: "A", settings: { currency: "EUR" } } });
    await writeCampaigns(src("act_1"), "META", [
      camp("spent", { name: "New‮name" }),
      camp("idle"),
      camp("paused", { status: "PAUSED", platformStatus: "PAUSED", budget: null, budgetPeriod: null }),
      camp("ended", { endAt: new Date("2026-12-05T00:00:00Z"), budget: "500.00", budgetPeriod: "LIFETIME" }),
    ]);
    await writeCampaigns(src("act_old"), "META", [camp("elsewhere")]); // an account no longer connected
    await prisma.adDay.createMany({ data: [day("spent", "40.00"), day("unread", "5.00"), day("paused", "1.00")] });
  });

  it("without a filter keeps today's spend-only list, with status, budget and the read name", async () => {
    const r = await adsCampaigns(scope(), range, live, undefined, now);
    expect(r.map((c) => [c.campaignId, c.status, c.spend])).toEqual([["spent", "ACTIVE", "40.00"], ["unread", null, "5.00"], ["paused", "PAUSED", "1.00"]]);
    expect(r[0]).toMatchObject({ campaignName: "New name", budget: { amount: "25.00", period: "DAILY", shared: false } });
    expect(r[1]).toMatchObject({ campaignName: "Old unread", budget: null });
    expect(r[2].budget).toBeNull(); // set per ad set
  });

  it("active: ongoing campaigns only, a live one without spend with zeros in the account currency", async () => {
    const r = await adsCampaigns(scope(), range, live, "active", now);
    expect(r.map((c) => [c.campaignId, c.spend, c.currency])).toEqual([["spent", "40.00", "EUR"], ["idle", "0.00", "EUR"]]);
  });

  it("active: an account with no campaign read yet keeps its spend list", async () => {
    await prisma.adDay.createMany({ data: [day("fresh", "7.00", "act_2")] });
    const two = { META: { externalIds: ["act_1", "act_2"], syncedThrough: "2026-12-31", offCount: 0 } };
    const r = await adsCampaigns(scope(), range, two, "active", now);
    expect(r.map((c) => [c.accountId, c.campaignId, c.status])).toEqual([["act_1", "spent", "ACTIVE"], ["act_2", "fresh", null], ["act_1", "idle", "ACTIVE"]]);
  });

  it("the export names a read campaign by its read name", async () => {
    const r = await adsExportRows(scope(), range, live);
    expect(r.map((x) => x.campaign)).toEqual(["New name", "Old unread", "Campaign paused"]);
  });

  it("all: every campaign read (ended shown as such) plus any that spent; never another account's", async () => {
    await writeCampaigns(src("act_1"), "META", [camp("spent"), camp("paused"), camp("ended", { endAt: new Date("2026-12-05T00:00:00Z") })]); // idle now REMOVED
    const r = await adsCampaigns(scope(), range, live, "all", now);
    expect(r.map((c) => [c.campaignId, c.status])).toEqual([["spent", "ACTIVE"], ["unread", null], ["paused", "ACTIVE"], ["ended", "ENDED"]]);
  });
});
