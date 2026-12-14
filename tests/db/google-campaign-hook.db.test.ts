import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));
const google = vi.hoisted(() => ({ fetchGoogleAdWindow: vi.fn(), fetchGoogleCampaigns: vi.fn() }));
vi.mock("@/server/data/google-ads", async (orig) => ({ ...(await orig<object>()), fetchGoogleAdWindow: google.fetchGoogleAdWindow, fetchGoogleCampaigns: google.fetchGoogleCampaigns }));

import type { DataSource } from "@prisma/client";
import { encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { ADS_ALERTS_JOB } from "@/server/ads/alerts";
import { READ_EVERY_MS, refreshCampaigns } from "@/server/data/ad-campaigns";
import { runDataSync } from "@/server/data/sources";
import type { CampaignRead } from "@/server/data/ad-window";
import { BRAND_LIMITS, GOOGLE_ADS_OPS_PER_DAY } from "@/server/integrations/google-ads-budget";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";
import "@/server/data/google-ads-sync";

/**
 * GOOGLE_ADS's afterRun and the shared daily count around it: the campaign read after a complete daily run (through
 * the same refreshCampaigns and writeCampaigns as Meta's), what each run charges, and what a used-up count does.
 */
let ws: string;
let source: DataSource;
// productsTriedAt in the future: the products step (tests/db/google-ads-products.db.test.ts) stays throttled here, so
// these counts are the campaign read's alone and no products call is made.
const SETTINGS = { currency: "GBP", reportsIn: "Europe/London", loginCustomerId: "9876543210", productsTriedAt: "2999-01-01T00:00:00.000Z" };
const KEY = "google-ads:ops-day";
const lease = { jobId: "no-job", leasedBy: null };
const ago = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const payload = (extra: Record<string, unknown> = {}) =>
  ({ dataSourceId: source.id, workspaceId: ws, brandId: "gh-a", kind: "GOOGLE_ADS", mode: "daily", ...extra });
const camp = (campaignId: string, extra: Partial<CampaignRead> = {}): CampaignRead => ({
  campaignId, name: campaignId, status: "ACTIVE", platformStatus: "ENABLED", deliveryStatus: "ELIGIBLE", objective: "SEARCH",
  budget: "25.00", budgetPeriod: "DAILY", budgetShared: false, startAt: null, endAt: null, ...extra,
});
const alerts = () => prisma.job.count({ where: { type: ADS_ALERTS_JOB } });
const charged = async () => (await prisma.rateLimitBucket.findUnique({ where: { key: KEY } }))?.count ?? 0;
const setCharged = (count: number) => prisma.rateLimitBucket.create({ data: { key: KEY, count, windowStart: new Date() } });
const reset = (settings: object = SETTINGS) =>
  prisma.dataSource.update({ where: { id: source.id }, data: { syncedThrough: new Date(`${ago(3)}T00:00:00Z`), settings } });
const rows = () => prisma.adCampaign.findMany({ where: { brandId: "gh-a" }, orderBy: [{ platform: "asc" }, { campaignId: "asc" }] });

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-google-hook" } })).id;
  await prisma.brand.create({ data: { id: "gh-a", workspaceId: ws, slug: "gh-a", displayName: "gh-a" } });
  const conn = await prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: "gh-a", provider: "GOOGLE_ADS", externalAccountId: "sub", displayName: "ads@shop.test", scopes: [], encryptedCredentials: encryptCredentials({ accessToken: "ya29.test", refreshToken: "rt" }),
      credentialKeyVersion: 1, connectedByUserId: "u1", tokenExpiresAt: new Date(Date.now() + 365 * 86_400_000) },
  });
  source = await prisma.dataSource.create({
    data: { workspaceId: ws, brandId: "gh-a", kind: "GOOGLE_ADS", connectionId: conn.id, externalId: "2223334444", label: "UK", settings: SETTINGS },
  });
});
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await prisma.adCampaign.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.rateLimitBucket.deleteMany({});
  await reset();
  google.fetchGoogleAdWindow.mockResolvedValue({ days: [], currency: "GBP", timeZone: "Europe/London" });
  google.fetchGoogleCampaigns.mockResolvedValue({ campaigns: [] });
});
afterEach(() => vi.unstubAllEnvs());

describe("GOOGLE_ADS afterRun", () => {
  it("a complete daily run reads the campaigns (the account, its manager, its zone), writes them and queues the alerts: 4 calls charged", async () => {
    google.fetchGoogleCampaigns.mockResolvedValue({ campaigns: [
      camp("111", { deliveryStatus: "LIMITED", endAt: new Date("2026-12-26T23:59:59Z") }),
      camp("222", { status: "PAUSED", platformStatus: "PAUSED", deliveryStatus: "PAUSED", budget: "40.50", budgetShared: true, objective: "PERFORMANCE_MAX" }),
    ] });
    await runDataSync(payload(), lease);
    expect(google.fetchGoogleCampaigns).toHaveBeenCalledTimes(1);
    expect(google.fetchGoogleCampaigns.mock.calls[0].slice(1)).toEqual([{ customerId: "2223334444", loginCustomerId: "9876543210" }, "Europe/London", expect.any(AbortSignal)]);
    expect((await rows()).map((c) => [c.platform, c.accountId, c.campaignId, c.status, c.platformStatus, c.deliveryStatus, c.objective, c.budget?.toFixed(2), c.budgetPeriod, c.budgetShared, c.endAt?.toISOString() ?? null])).toEqual([
      ["GOOGLE", "2223334444", "111", "ACTIVE", "ENABLED", "LIMITED", "SEARCH", "25.00", "DAILY", false, "2026-12-26T23:59:59.000Z"],
      ["GOOGLE", "2223334444", "222", "PAUSED", "PAUSED", "PAUSED", "PERFORMANCE_MAX", "40.50", "DAILY", true, null],
    ]);
    expect(await alerts()).toBe(1);
    expect(await charged()).toBe(4);
  });

  it("a campaign Google no longer returns is marked REMOVED; a Meta campaign with the same ids is left alone", async () => {
    const meta = { workspaceId: ws, brandId: "gh-a", platform: "META" as const, accountId: "2223334444", campaignId: "111", name: "meta", status: "ACTIVE" as const, platformStatus: "ACTIVE", readAt: new Date() };
    await prisma.adCampaign.create({ data: meta });
    google.fetchGoogleCampaigns.mockResolvedValueOnce({ campaigns: [camp("111"), camp("222")] });
    await runDataSync(payload(), lease);
    await reset();
    google.fetchGoogleCampaigns.mockResolvedValueOnce({ campaigns: [camp("222")] });
    await runDataSync(payload(), lease);
    expect((await rows()).map((c) => [c.platform, c.campaignId, c.status])).toEqual([["META", "111", "ACTIVE"], ["GOOGLE", "111", "REMOVED"], ["GOOGLE", "222", "ACTIVE"]]);
  });

  it("a second run within 6 hours doesn't read the campaigns again and charges only its window", async () => {
    await runDataSync(payload(), lease);
    await runDataSync(payload(), lease);
    expect(google.fetchGoogleCampaigns).toHaveBeenCalledTimes(1);
    expect(await charged()).toBe(7);
  });

  it("a stopped or throwing campaign read writes nothing, keeps the old rows and still queues the alerts", async () => {
    google.fetchGoogleCampaigns.mockResolvedValueOnce({ campaigns: [camp("111")] });
    await runDataSync(payload(), lease);
    for (const answer of [() => Promise.resolve({ campaigns: null, stoppedReason: "rate_limited" }), () => Promise.reject(new Error("boom"))]) {
      await prisma.job.deleteMany({});
      await reset();
      google.fetchGoogleCampaigns.mockImplementationOnce(answer);
      await runDataSync(payload(), lease);
      expect(await alerts()).toBe(1);
      expect((await rows()).map((c) => [c.campaignId, c.status])).toEqual([["111", "ACTIVE"]]);
    }
  });

  it("the day's count used up after the window: no campaign call, nothing written, alerts still queued; a run within 6 hours doesn't try again, one after them does", async () => {
    await setCharged(GOOGLE_ADS_OPS_PER_DAY - 3);
    await runDataSync(payload(), lease);
    expect(google.fetchGoogleAdWindow).toHaveBeenCalledTimes(1);
    expect(google.fetchGoogleCampaigns).not.toHaveBeenCalled();
    expect(await charged()).toBe(GOOGLE_ADS_OPS_PER_DAY);
    expect(await alerts()).toBe(1);
    const tried = ((await prisma.dataSource.findUniqueOrThrow({ where: { id: source.id } })).settings as { campaignsTriedAt?: string }).campaignsTriedAt;
    expect(Date.now() - Date.parse(tried!)).toBeLessThan(60_000);
    await prisma.rateLimitBucket.deleteMany({}); // room again
    const triedAgo = (ms: number) => reset({ ...SETTINGS, campaignsTriedAt: new Date(Date.now() - ms).toISOString() });
    await triedAgo(READ_EVERY_MS - 60_000);
    await runDataSync(payload(), lease);
    expect(google.fetchGoogleCampaigns).not.toHaveBeenCalled();
    await triedAgo(READ_EVERY_MS + 1000);
    await runDataSync(payload(), lease);
    expect(google.fetchGoogleCampaigns).toHaveBeenCalledTimes(1);
  });

  it("the brand's own day used up: no Google call, the run ends rate_limited, and the shared count doesn't move", async () => {
    await prisma.rateLimitBucket.create({ data: { key: "google-ads:sync-day:gh-a", count: BRAND_LIMITS.sync - 2, windowStart: new Date() } });
    await setCharged(50);
    await runDataSync(payload(), lease);
    expect(google.fetchGoogleAdWindow).not.toHaveBeenCalled();
    expect((await prisma.dataSource.findUniqueOrThrow({ where: { id: source.id } })).lastResult).toMatchObject({ reason: "rate_limited" });
    expect(await charged()).toBe(50);
  });

  it("a login that needs reconnecting is charged nothing", async () => {
    await prisma.integrationConnection.update({ where: { id: source.connectionId! }, data: { status: "ERROR" } });
    await expect(runDataSync(payload(), lease)).rejects.toThrow(ReconnectNeeded);
    await prisma.integrationConnection.update({ where: { id: source.connectionId! }, data: { status: "ACTIVE" } });
    expect(google.fetchGoogleAdWindow).not.toHaveBeenCalled();
    expect((await prisma.dataSource.findUniqueOrThrow({ where: { id: source.id } })).lastResult).toMatchObject({ reason: "reconnect" });
    expect(await charged()).toBe(0);
  });

  it("the day's count used up before the window: no Google call at all, the run ends rate_limited, and nothing is added to the count", async () => {
    await setCharged(GOOGLE_ADS_OPS_PER_DAY - 2);
    await runDataSync(payload(), lease);
    expect(google.fetchGoogleAdWindow).not.toHaveBeenCalled();
    expect(google.fetchGoogleCampaigns).not.toHaveBeenCalled();
    expect((await prisma.dataSource.findUniqueOrThrow({ where: { id: source.id } })).lastResult).toMatchObject({ reason: "rate_limited" });
    expect(await charged()).toBe(GOOGLE_ADS_OPS_PER_DAY - 2);
  });

  it("never in a backfill window, after a partial window, without the account's zone, or with the switch off", async () => {
    await runDataSync(payload({ mode: "backfill", from: ago(40), to: ago(11), end: ago(1) }), lease);
    expect(google.fetchGoogleAdWindow).toHaveBeenCalledTimes(1);
    google.fetchGoogleAdWindow.mockResolvedValueOnce({ days: [], currency: "GBP", timeZone: "Europe/London", stoppedReason: "rate_limited" });
    await runDataSync(payload(), lease);
    await reset({ currency: "GBP", productsTriedAt: SETTINGS.productsTriedAt });
    await runDataSync(payload(), lease);
    expect(await alerts()).toBe(1); // the run without a zone is complete: its alerts are queued, its campaigns not read
    await reset();
    vi.stubEnv("GOOGLE_ADS_ENABLED", "");
    await runDataSync(payload(), lease);
    expect(google.fetchGoogleCampaigns).not.toHaveBeenCalled();
  });
});

describe("refreshCampaigns", () => {
  it("the attempt is stamped only while the source is still this account", async () => {
    const read = vi.fn(async () => ({ campaigns: [] }));
    await refreshCampaigns({ ...source, externalId: "1112223333" }, "GOOGLE", read);
    expect(read).toHaveBeenCalledTimes(1);
    expect(((await prisma.dataSource.findUniqueOrThrow({ where: { id: source.id } })).settings as { campaignsTriedAt?: string }).campaignsTriedAt).toBeUndefined();
    await refreshCampaigns(source, "GOOGLE", read);
    expect(((await prisma.dataSource.findUniqueOrThrow({ where: { id: source.id } })).settings as { campaignsTriedAt?: string }).campaignsTriedAt).toBeDefined();
  });
});
