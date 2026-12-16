import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const google = vi.hoisted(() => ({ fetchGoogleAdWindow: vi.fn() }));
vi.mock("@/server/data/google-ads", async (orig) => ({ ...(await orig<object>()), fetchGoogleAdWindow: google.fetchGoogleAdWindow }));

import type { DataSource, IntegrationConnection } from "@prisma/client";
import { randomBytes } from "node:crypto";
import { prisma } from "@/server/db/prisma";
import { accessToken } from "@/server/services/connections";
import { CredentialsUnavailable } from "@/server/services/reconnect-needed";
import { encryptCredentials } from "@/server/crypto/credentials";
import type { AdWindow, CampaignDay } from "@/server/data/ad-window";
import "@/server/data/google-ads-sync";
import { DATA_SYNC_JOB, enqueueDailyDataSyncs, requestSourceSync, runDataSync, runSync, type SyncContext } from "@/server/data/sources";

/**
 * The GOOGLE_ADS sync against Postgres, with the client stubbed: the window replace (GOOGLE rows of one account only),
 * stops, the backfill chain, and the switch.
 */
let ws: string;
let conn: IntegrationConnection;
const camp = (campaignId: string, spend: string, purchases = "0.00", purchaseValue = "0.00"): CampaignDay => ({
  campaignId, name: `Campaign ${campaignId}`, spend, impressions: 10, clicks: 1, purchases, purchaseValue,
});
const window = (days: AdWindow["days"], extra: Partial<AdWindow> = {}): AdWindow => ({ days, currency: "GBP", timeZone: "Europe/London", ...extra });
const ctx = (source: DataSource, w?: { from: string; to: string }): SyncContext => ({
  source, connection: conn, mode: w ? "backfill" : "daily", window: w, lease: { jobId: "j", leasedBy: null }, signal: new AbortController().signal,
});
const source = (externalId = "2223334444", extra: Partial<DataSource> = {}) =>
  prisma.dataSource.create({
    data: { workspaceId: ws, brandId: "gs-a", kind: "GOOGLE_ADS", connectionId: conn.id, externalId, label: "UK", settings: { currency: "GBP", reportsIn: "Europe/London", loginCustomerId: "9876543210" }, ...(extra as object) },
  });
const googleRows = () => prisma.adDay.findMany({ where: { platform: "GOOGLE" }, orderBy: [{ day: "asc" }, { campaignId: "asc" }] });

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-google-ads-sync" } })).id;
  await prisma.brand.create({ data: { id: "gs-a", workspaceId: ws, slug: "gs-a", displayName: "A" } });
  conn = await prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: "gs-a", provider: "GOOGLE_ADS", externalAccountId: "sub", displayName: "ads@shop.test", scopes: [], encryptedCredentials: encryptCredentials({ accessToken: "ya29.test", refreshToken: "rt" }),
      credentialKeyVersion: 1, connectedByUserId: "u1", tokenExpiresAt: new Date(Date.now() + 365 * 86_400_000) },
  });
});
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
  await prisma.adDay.deleteMany({});
  await prisma.dataSource.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.rateLimitBucket.deleteMany({});
  await prisma.integrationConnection.update({ where: { id: conn.id }, data: { status: "ACTIVE", lastError: null } });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllEnvs());

describe("GOOGLE_ADS sync", () => {
  it("a window replaces only GOOGLE rows of that account; the same window twice writes the same rows; a dropped campaign day goes", async () => {
    const s = await source();
    const meta = { workspaceId: ws, brandId: "gs-a", campaignId: "c1", campaignName: "x", day: new Date("2026-11-01"), currency: "GBP", spend: "1", impressions: 0, clicks: 0, purchases: 0, purchaseValue: "0" };
    await prisma.adDay.createMany({ data: [
      { ...meta, platform: "META", accountId: "act_1" },
      { ...meta, platform: "GOOGLE", accountId: "1234567890" },
    ] });
    const days = [
      { day: "2026-11-01", campaigns: [camp("c1", "12.34", "2.50", "149.90"), camp("c2", "5.00")] },
      { day: "2026-11-02", campaigns: [camp("c1", "0.02", "-1.00", "-20.00")] },
    ];
    google.fetchGoogleAdWindow.mockResolvedValue(window(days));
    expect(await runSync("GOOGLE_ADS", ctx(s, { from: "2026-11-01", to: "2026-11-02" }))).toEqual({ count: 3, complete: true, reason: null });
    const first = await googleRows();
    await runSync("GOOGLE_ADS", ctx(s, { from: "2026-11-01", to: "2026-11-02" }));
    const strip = (r: typeof first) => r.map((x) => ({ ...x, id: undefined }));
    expect(strip(await googleRows())).toEqual(strip(first));
    expect(first.filter((r) => r.accountId === "2223334444").map((r) => [r.campaignId, r.purchases.toString(), r.purchaseValue.toString()])).toEqual([
      ["c1", "2.5", "149.9"], ["c2", "0", "0"], ["c1", "-1", "-20"],
    ]);
    const [access, target, from, to] = google.fetchGoogleAdWindow.mock.calls[0]!;
    expect(target).toEqual({ customerId: "2223334444", loginCustomerId: "9876543210" });
    expect([from, to]).toEqual(["2026-11-01", "2026-11-02"]);
    expect(typeof access.current).toBe("function");

    google.fetchGoogleAdWindow.mockResolvedValue(window([{ day: "2026-11-01", campaigns: [camp("c1", "12.34")] }, { day: "2026-11-02", campaigns: [] }]));
    await runSync("GOOGLE_ADS", ctx(s, { from: "2026-11-01", to: "2026-11-02" }));
    expect((await googleRows()).filter((r) => r.accountId === "2223334444").map((r) => r.campaignId)).toEqual(["c1"]);
    expect(await prisma.adDay.count({ where: { platform: "META" } })).toBe(1);
    expect(await prisma.adDay.count({ where: { platform: "GOOGLE", accountId: "1234567890" } })).toBe(1);
  });

  it("a daily run re-reads the last 30 days; daily and backfill overlapping write no duplicate", async () => {
    const s = await source();
    google.fetchGoogleAdWindow.mockImplementation(async (_a: unknown, _t: unknown, from: string) => window([{ day: from, campaigns: [camp("c1", "1.00")] }]));
    await runSync("GOOGLE_ADS", ctx(s));
    const [, , from, to] = google.fetchGoogleAdWindow.mock.calls[0]!;
    expect((Date.parse(to) - Date.parse(from)) / 86_400_000 + 1).toBe(30);
    await runSync("GOOGLE_ADS", ctx(s, { from, to }));
    expect(await prisma.adDay.count({ where: { platform: "GOOGLE" } })).toBe(1);
  });

  it("a currency change writes nothing and throws; a reconnect stop marks the connection and the source ERROR", async () => {
    const s = await source();
    google.fetchGoogleAdWindow.mockResolvedValue(window([{ day: "2026-11-01", campaigns: [camp("c1", "3.00")] }], { currency: "EUR" }));
    await expect(runSync("GOOGLE_ADS", ctx(s, { from: "2026-11-01", to: "2026-11-01" }))).rejects.toThrow(/currency or time zone changed at Google Ads/);
    expect(await googleRows()).toHaveLength(0);

    google.fetchGoogleAdWindow.mockResolvedValue(window([], { stoppedReason: "reconnect" }));
    await enqueueBackfillJob(s, "2026-11-01", "2026-11-30");
    const job = (await prisma.job.findFirst({ where: { type: DATA_SYNC_JOB } }))!;
    await expect(runDataSync(job.payload, { jobId: job.id, leasedBy: null })).rejects.toThrow();
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn.id } })).status).toBe("ERROR");
    expect((await prisma.dataSource.findUniqueOrThrow({ where: { id: s.id } })).status).toBe("ERROR");
  });

  it("a reconnect stop leaves a login reconnected during the run alone", async () => {
    const s = await source();
    const before = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn.id } });
    google.fetchGoogleAdWindow.mockImplementation(async () => {
      await prisma.integrationConnection.update({ where: { id: conn.id }, data: { encryptedCredentials: encryptCredentials({ accessToken: "reconnected" }, 1) } });
      return window([], { stoppedReason: "reconnect" });
    });
    await expect(runSync("GOOGLE_ADS", ctx(s, { from: "2026-11-01", to: "2026-11-01" }))).rejects.toThrow();
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn.id } })).status).toBe("ACTIVE");
    await prisma.integrationConnection.update({ where: { id: conn.id }, data: { encryptedCredentials: before.encryptedCredentials } });
  });

  it("a server that can't read the stored access (wrong key): the job fails and is retried, the source and the connection stay ACTIVE", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await source();
    vi.stubEnv("CREDENTIALS_ENCRYPTION_KEY_1", randomBytes(32).toString("base64"));
    google.fetchGoogleAdWindow.mockImplementation(async () => {
      await accessToken(conn);
      throw new Error("not reached");
    });
    await enqueueBackfillJob(s, "2026-11-01", "2026-11-30");
    const job = (await prisma.job.findFirst({ where: { type: DATA_SYNC_JOB } }))!;
    await expect(runDataSync(job.payload, { jobId: job.id, leasedBy: null })).rejects.toBeInstanceOf(CredentialsUnavailable);
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn.id } })).status).toBe("ACTIVE");
    const after = await prisma.dataSource.findUniqueOrThrow({ where: { id: s.id } });
    expect(after.status).toBe("ACTIVE");
    expect(after.lastResult).toMatchObject({ reason: "failed" });
  });

  it("a rate limit on backfill window 2 keeps window 1, and syncedThrough stays at its end", async () => {
    const s = await source();
    google.fetchGoogleAdWindow.mockResolvedValueOnce(window([{ day: "2026-06-10", campaigns: [camp("c1", "1.00")] }]));
    await enqueueBackfillJob(s, "2026-06-10", "2026-07-09", "2026-12-06");
    let job = (await prisma.job.findFirst({ where: { type: DATA_SYNC_JOB } }))!;
    await runDataSync(job.payload, { jobId: job.id, leasedBy: null });
    expect((await prisma.dataSource.findUniqueOrThrow({ where: { id: s.id } })).syncedThrough?.toISOString().slice(0, 10)).toBe("2026-07-09");
    job = (await prisma.job.findFirst({ where: { type: DATA_SYNC_JOB, id: { not: job.id } } }))!;
    expect(job.payload).toMatchObject({ from: "2026-07-10", to: "2026-08-08" });
    google.fetchGoogleAdWindow.mockResolvedValueOnce(window([], { stoppedReason: "rate_limited" }));
    await runDataSync(job.payload, { jobId: job.id, leasedBy: null });
    const after = await prisma.dataSource.findUniqueOrThrow({ where: { id: s.id } });
    expect(after.syncedThrough?.toISOString().slice(0, 10)).toBe("2026-07-09");
    expect(after.lastResult).toMatchObject({ reason: "rate_limited" });
    expect(await prisma.adDay.count({ where: { platform: "GOOGLE", day: new Date("2026-06-10") } })).toBe(1);
  });

  it("switched off: a queued job ends without a Google call and leaves status as it was; the sweep and Sync now queue nothing", async () => {
    const s = await source("2223334444", { status: "ACTIVE", lastResult: { at: "2026-12-01T00:00:00Z", okAt: "2026-12-01T00:00:00Z", reason: null, count: 5, error: null } } as Partial<DataSource>);
    await enqueueBackfillJob(s, "2026-06-10", "2026-07-09", "2026-12-06");
    vi.stubEnv("GOOGLE_ADS_ENABLED", "");
    const job = (await prisma.job.findFirst({ where: { type: DATA_SYNC_JOB } }))!;
    await runDataSync(job.payload, { jobId: job.id, leasedBy: null });
    expect(google.fetchGoogleAdWindow).not.toHaveBeenCalled();
    const after = await prisma.dataSource.findUniqueOrThrow({ where: { id: s.id } });
    expect(after.status).toBe("ACTIVE");
    expect(after.lastResult).toMatchObject({ okAt: "2026-12-01T00:00:00Z", reason: null, error: null });
    expect(after.syncedThrough).toBeNull();
    expect(await prisma.job.count({ where: { type: DATA_SYNC_JOB, id: { not: job.id } } })).toBe(0); // no next window

    await prisma.job.deleteMany({});
    await enqueueDailyDataSyncs();
    expect(await prisma.job.count()).toBe(0);
    expect(await requestSourceSync({ workspaceId: ws, brandId: "gs-a", userId: "u1" }, "GOOGLE_ADS")).toEqual({ found: false, queued: false, limited: false });
    expect(await prisma.job.count()).toBe(0);

    vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
    await enqueueDailyDataSyncs();
    expect(await prisma.job.count()).toBeGreaterThan(0);
  });
});

/** A backfill job for one window, as the chain queues it. */
async function enqueueBackfillJob(s: DataSource, from: string, to: string, end = to) {
  const { enqueueSourceSync } = await import("@/server/data/sources");
  await enqueueSourceSync(s, "backfill", { window: { from, to, end } });
}
