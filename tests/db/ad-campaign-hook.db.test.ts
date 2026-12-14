import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));
const meta = vi.hoisted(() => ({ fetchAdWindow: vi.fn(), fetchMetaCampaigns: vi.fn() }));
vi.mock("@/server/data/meta-ads", async (orig) => ({ ...(await orig<object>()), fetchAdWindow: meta.fetchAdWindow, fetchMetaCampaigns: meta.fetchMetaCampaigns }));
vi.mock("@/server/services/connections", async (orig) => ({ ...(await orig<object>()), accessToken: vi.fn(async () => "EAAB-secret") }));

import type { DataSource } from "@prisma/client";
import { encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { ADS_ALERTS_JOB } from "@/server/ads/alerts";
import { runDataSync } from "@/server/data/sources";
import type { CampaignRead } from "@/server/data/ad-window";
import "@/server/data/meta-ads-sync";

/** META_ADS's afterRun: the campaign read after a complete daily run, never in a backfill, never in the alerts' way. */
let ws: string;
let source: DataSource;
const lease = { jobId: "no-job", leasedBy: null };
const ago = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const payload = (extra: Record<string, unknown> = {}) =>
  ({ dataSourceId: source.id, workspaceId: ws, brandId: "hk-a", kind: "META_ADS", mode: "daily", ...extra });
const camp = (campaignId: string): CampaignRead => ({
  campaignId, name: campaignId, status: "ACTIVE", platformStatus: "ACTIVE", deliveryStatus: null, objective: null,
  budget: null, budgetPeriod: null, budgetShared: false, startAt: null, endAt: null,
});
const alerts = () => prisma.job.count({ where: { type: ADS_ALERTS_JOB } });

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ad-hook" } })).id;
  await prisma.brand.create({ data: { id: "hk-a", workspaceId: ws, slug: "hk-a", displayName: "hk-a" } });
  const conn = await prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: "hk-a", provider: "META_ADS", externalAccountId: "act_1", displayName: "Acct", scopes: ["ads_read"], encryptedCredentials: encryptCredentials({ accessToken: "EAAB-secret" }, 1), credentialKeyVersion: 1, connectedByUserId: "u1" },
  });
  source = await prisma.dataSource.create({
    data: { workspaceId: ws, brandId: "hk-a", kind: "META_ADS", connectionId: conn.id, externalId: "act_1", label: "Acct", settings: { currency: "EUR", reportsIn: "UTC" } },
  });
});
beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await prisma.adCampaign.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.dataSource.update({ where: { id: source.id }, data: { syncedThrough: new Date(`${ago(3)}T00:00:00Z`), settings: { currency: "EUR", reportsIn: "UTC" } } });
  meta.fetchAdWindow.mockResolvedValue({ days: [], currency: "EUR", timeZone: "UTC" });
});

describe("META_ADS afterRun", () => {
  it("a complete daily run reads the campaigns (the saved account id, account currency) and queues the alerts", async () => {
    meta.fetchMetaCampaigns.mockResolvedValue({ campaigns: [camp("c1")] });
    await runDataSync(payload(), lease);
    expect(meta.fetchMetaCampaigns).toHaveBeenCalledWith("EAAB-secret", "act_1", "EUR");
    expect(await prisma.adCampaign.findMany({ where: { brandId: "hk-a" }, select: { accountId: true, campaignId: true } })).toEqual([{ accountId: "act_1", campaignId: "c1" }]);
    expect(await alerts()).toBe(1);
  });

  it("a stopped or throwing campaign read writes nothing and still queues the alerts", async () => {
    meta.fetchMetaCampaigns.mockResolvedValueOnce({ campaigns: null, stoppedReason: "rate_limited" });
    await runDataSync(payload(), lease);
    expect(await alerts()).toBe(1);
    await prisma.job.deleteMany({});
    await prisma.dataSource.update({ where: { id: source.id }, data: { syncedThrough: new Date(`${ago(3)}T00:00:00Z`), settings: { currency: "EUR", reportsIn: "UTC" } } });
    meta.fetchMetaCampaigns.mockRejectedValueOnce(new Error("boom"));
    await runDataSync(payload(), lease);
    expect(await alerts()).toBe(1);
    expect(await prisma.adCampaign.count({ where: { brandId: "hk-a" } })).toBe(0);
  });

  it("a complete run that ended with Meta busy skips the campaign read; a second run within 6 hours doesn't read again", async () => {
    meta.fetchAdWindow.mockResolvedValueOnce({ days: [], currency: "EUR", timeZone: "UTC", busy: true });
    await runDataSync(payload(), lease);
    expect(meta.fetchMetaCampaigns).not.toHaveBeenCalled();
    expect(await alerts()).toBe(1);
    meta.fetchMetaCampaigns.mockResolvedValue({ campaigns: [] });
    await runDataSync(payload(), lease);
    await runDataSync(payload(), lease);
    expect(meta.fetchMetaCampaigns).toHaveBeenCalledTimes(1);
  });

  it("a backfill window never reads campaigns", async () => {
    await runDataSync(payload({ mode: "backfill", from: ago(20), to: ago(14), end: ago(1) }), lease);
    expect(meta.fetchAdWindow).toHaveBeenCalled();
    expect(meta.fetchMetaCampaigns).not.toHaveBeenCalled();
  });

  it("a partial insights read never reads campaigns", async () => {
    meta.fetchAdWindow.mockResolvedValue({ days: [], currency: "EUR", timeZone: "UTC", stoppedReason: "rate_limited" });
    await runDataSync(payload(), lease);
    expect(meta.fetchMetaCampaigns).not.toHaveBeenCalled();
  });
});
