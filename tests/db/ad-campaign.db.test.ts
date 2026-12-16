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

  it("a status not read again for over 3 days reads as not known: the spend list under active, no status or budget under all", async () => {
    await prisma.adCampaign.updateMany({ where: { campaignId: { not: "paused" } }, data: { readAt: new Date(now.getTime() - 73 * 3_600_000) } });
    await prisma.adCampaign.updateMany({ where: { campaignId: "paused" }, data: { status: "REMOVED", readAt: new Date(now.getTime() - 73 * 3_600_000) } });
    expect((await adsCampaigns(scope(), range, live, "active", now)).map((c) => [c.campaignId, c.status])).toEqual([["spent", null], ["unread", null]]);
    const all = await adsCampaigns(scope(), range, live, "all", now);
    expect(all.map((c) => [c.campaignId, c.status, c.budget])).toEqual([["spent", null, null], ["unread", null, null], ["paused", "REMOVED", null], ["ended", null, null], ["idle", null, null]]);
  });

  it("active: an account whose complete reads only find archived campaigns stays read, however long ago they were archived", async () => {
    await writeCampaigns(src("act_1"), "META", [], new Date("2026-11-20T00:00:00Z")); // all archived then
    await writeCampaigns(src("act_1"), "META", [], now);
    expect(await adsCampaigns(scope(), range, live, "active", now)).toEqual([]);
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

describe("adsCampaigns with a Google account beside a Meta one", () => {
  const scope = () => ({ workspaceId: ws, brandId: "ac-a" });
  const range = { from: "2026-12-01", to: "2026-12-07" };
  const live = {
    META: { externalIds: ["act_1"], syncedThrough: "2026-12-31", offCount: 0 },
    GOOGLE: { externalIds: ["2223334444"], syncedThrough: "2026-12-31", offCount: 0 },
  };
  const g = (campaignId: string, extra: Partial<CampaignRead> = {}) => camp(campaignId, { platformStatus: "ENABLED", deliveryStatus: "ELIGIBLE", objective: "SEARCH", ...extra });
  // A campaign whose last day is 9 December in Los Angeles: the end Google sends, 23:59:59 there.
  const END = new Date("2026-12-10T07:59:59Z");
  const byId = async (filter: "active" | "all", now: Date) => new Map((await adsCampaigns(scope(), range, live, filter, now)).map((c) => [`${c.platform}:${c.campaignId}`, c]));

  beforeEach(async () => {
    await prisma.dataSource.createMany({ data: [
      { workspaceId: ws, brandId: "ac-a", kind: "META_ADS", externalId: "act_1", label: "M", settings: { currency: "EUR" } },
      { workspaceId: ws, brandId: "ac-a", kind: "GOOGLE_ADS", externalId: "2223334444", label: "G", settings: { currency: "USD", reportsIn: "America/Los_Angeles" } },
    ] });
    await writeCampaigns(src("act_1"), "META", [camp("m1")]);
    await writeCampaigns(src("2223334444"), "GOOGLE", [
      g("eligible"),
      g("limited", { deliveryStatus: "LIMITED", budget: "40.50", budgetShared: true }),
      g("paused", { status: "PAUSED", platformStatus: "PAUSED", deliveryStatus: "PAUSED" }),
      g("lastday", { endAt: END, budget: "1000.00", budgetPeriod: "LIFETIME" }),
      g("newword", { deliveryStatus: "SOMETHING_NEW" }),
      g("noword", { deliveryStatus: null }),
      g("gone"),
    ]);
    await prisma.adDay.create({ data: {
      workspaceId: ws, brandId: "ac-a", platform: "GOOGLE", accountId: "2223334444", campaignId: "gone", campaignName: "gone", day: new Date("2026-12-03"),
      currency: "USD", spend: "3.00", impressions: 1, clicks: 1, purchases: "0", purchaseValue: "0",
    } });
  });

  it("every Google campaign read carries Google's delivery word, Eligible included; Meta's and unread ones carry none", async () => {
    await writeCampaigns(src("2223334444"), "GOOGLE", [g("eligible"), g("limited", { deliveryStatus: "LIMITED", budget: "40.50", budgetShared: true }), g("paused", { status: "PAUSED", platformStatus: "PAUSED", deliveryStatus: "PAUSED" }), g("lastday", { endAt: END }), g("newword", { deliveryStatus: "SOMETHING_NEW" }), g("noword", { deliveryStatus: null })]); // "gone" now REMOVED
    await prisma.adDay.create({ data: {
      workspaceId: ws, brandId: "ac-a", platform: "GOOGLE", accountId: "2223334444", campaignId: "unread", campaignName: "unread", day: new Date("2026-12-03"),
      currency: "USD", spend: "1.00", impressions: 1, clicks: 1, purchases: "0", purchaseValue: "0",
    } });
    const r = await byId("all", new Date("2026-12-08T12:00:00Z"));
    expect([...r].map(([k, c]) => [k, c.status, c.deliveryStatus]).sort()).toEqual([
      ["GOOGLE:eligible", "ACTIVE", "ELIGIBLE"],
      ["GOOGLE:gone", "REMOVED", "REMOVED"], // it spent in the range; its stored word was still ELIGIBLE
      ["GOOGLE:lastday", "ACTIVE", "ELIGIBLE"],
      ["GOOGLE:limited", "ACTIVE", "LIMITED"],
      ["GOOGLE:newword", "ACTIVE", "UNKNOWN"],
      ["GOOGLE:noword", "ACTIVE", "UNKNOWN"],
      ["GOOGLE:paused", "PAUSED", "PAUSED"],
      ["GOOGLE:unread", null, null],
      ["META:m1", "ACTIVE", null],
    ]);
    expect(r.get("GOOGLE:limited")).toMatchObject({ currency: "USD", spend: "0.00", budget: { amount: "40.50", period: "DAILY", shared: true } });
    expect(r.get("META:m1")).toMatchObject({ currency: "EUR", budget: { amount: "25.00", period: "DAILY", shared: false } });
  });

  it("a Google campaign is ongoing through its last day in the account's zone, and ended the second after", async () => {
    // 9 December 23:59:58 in Los Angeles is already 10 December in UTC.
    let r = await byId("active", new Date(END.getTime() - 1000));
    expect(r.get("GOOGLE:lastday")).toMatchObject({ status: "ACTIVE", budget: { amount: "1000.00", period: "LIFETIME", shared: false } });
    r = await byId("active", END);
    expect(r.has("GOOGLE:lastday")).toBe(false);
    expect([...r.keys()].sort()).toEqual(["GOOGLE:eligible", "GOOGLE:gone", "GOOGLE:limited", "GOOGLE:newword", "GOOGLE:noword", "META:m1"]);
    // Its stored word is still ELIGIBLE: past the end it says ENDED with the status, not before.
    expect((await byId("all", new Date(END.getTime() - 1000))).get("GOOGLE:lastday")).toMatchObject({ status: "ACTIVE", deliveryStatus: "ELIGIBLE" });
    expect((await byId("all", END)).get("GOOGLE:lastday")).toMatchObject({ status: "ENDED", deliveryStatus: "ENDED" });
  });
});
