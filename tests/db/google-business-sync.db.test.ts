import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const google = vi.hoisted(() => ({ fetchReviewPage: vi.fn(), fetchDailyMetrics: vi.fn() }));
vi.mock("@/server/data/google-business", async (orig) => ({ ...(await orig<object>()), fetchReviewPage: google.fetchReviewPage, fetchDailyMetrics: google.fetchDailyMetrics }));

import type { DataSource, IntegrationConnection } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { encryptCredentials } from "@/server/crypto/credentials";
import { BusinessStop, BUSINESS_METRICS, type CopiedReview } from "@/server/data/google-business";
import { BUSINESS_DAYS_SOURCE, ensureBusinessSource, ensureBusinessSources, startBusinessSync } from "@/server/data/google-business-source";
import { runBusinessSync } from "@/server/data/google-business-sync";
import { addDays, DATA_SYNC_JOB, enqueueDailyDataSyncs, listDataSources, requestSourceSync, runDataSync, zoneToday } from "@/server/data/sources";
import { pruneOldRows } from "@/server/jobs/runner";
import { pruneNotifications } from "@/server/notifications/daily-tasks";
import { disconnect as disconnectConnection } from "@/server/services/connections";

/**
 * The GOOGLE_BUSINESS sync against Postgres, with the Google client stubbed: the switch, the source's lifecycle
 * (login, sweep, another location, disconnect), the review walk and the stored numbers, the first-walk seed, and the
 * prune lines that run whatever the switch says.
 */
const B = "gb-a";
const OTHER = "gb-b";
let ws: string;
let conn: IntegrationConnection;
const DAY = 86_400_000;
const LOC = "accounts/1/locations/2";
const ago = (ms: number) => new Date(Date.now() - ms);
const review = (id: string, rating: number | null, updated: Date, extra: Partial<CopiedReview> = {}): CopiedReview => ({
  reviewId: id, rating, createTime: updated, updateTime: updated, replied: false, replyUpdateTime: null, replyState: null, ...extra,
});
const page = (reviews: CopiedReview[], nextPageToken: string | null = null) => ({ reviews, nextPageToken, skipped: 0 });
const values = (n: number) => Object.fromEntries(BUSINESS_METRICS.map((m) => [m, n])) as Record<(typeof BUSINESS_METRICS)[number], number>;

async function connect(brandId: string, externalAccountId: string, createdAt = new Date()) {
  return prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId, provider: "GOOGLE_BUSINESS", externalAccountId, displayName: `Shop ${externalAccountId}`, scopes: [], createdAt,
      encryptedCredentials: encryptCredentials({ accessToken: "ya29.test", refreshToken: "rt" }), credentialKeyVersion: 1, connectedByUserId: "u1", tokenExpiresAt: new Date(Date.now() + 365 * DAY) },
  });
}
const source = () => prisma.dataSource.findFirstOrThrow({ where: { brandId: B, kind: "GOOGLE_BUSINESS", status: { not: "OFF" } } });
const job = (s: DataSource) => ({ dataSourceId: s.id, workspaceId: s.workspaceId, brandId: s.brandId, kind: "GOOGLE_BUSINESS", mode: "daily" });
const run = async (s: DataSource) => runDataSync(job(s), { jobId: `j-${Math.random()}`, leasedBy: null });
const copy = () => prisma.googleReview.findMany({ where: { brandId: B }, orderBy: { reviewId: "asc" } });

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-google-business-sync" } })).id;
  await prisma.brand.create({ data: { id: B, workspaceId: ws, slug: B, displayName: "A" } });
  await prisma.brand.create({ data: { id: OTHER, workspaceId: ws, slug: OTHER, displayName: "B" } });
  await prisma.user.create({ data: { id: "u1", email: "gb-u1@test.dev", name: "U" } });
});
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubEnv("GOOGLE_BUSINESS_SYNC_ENABLED", "true");
  await prisma.googleReview.deleteMany({});
  await prisma.analyticsDay.deleteMany({});
  await prisma.dataSource.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.auditEvent.deleteMany({});
  await prisma.notification.deleteMany({});
  await prisma.rateLimitBucket.deleteMany({});
  await prisma.integrationConnection.deleteMany({});
  conn = await connect(B, LOC);
  google.fetchDailyMetrics.mockResolvedValue([]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllEnvs());

describe("switch off", () => {
  it("nothing is made, listed, queued or synced; the runner stops its chain quietly", async () => {
    vi.stubEnv("GOOGLE_BUSINESS_SYNC_ENABLED", "");
    expect(await ensureBusinessSource({ workspaceId: ws, brandId: B })).toBeNull();
    expect(await ensureBusinessSources()).toBe(0);
    await startBusinessSync({ workspaceId: ws, brandId: B }, "u1");
    expect(await prisma.dataSource.count()).toBe(0);

    const s = await prisma.dataSource.create({ data: { workspaceId: ws, brandId: B, kind: "GOOGLE_BUSINESS", connectionId: conn.id, externalId: LOC, settings: {} } });
    expect(await enqueueDailyDataSyncs()).toBe(0);
    expect(await requestSourceSync({ workspaceId: ws, brandId: B, userId: "u1" }, "GOOGLE_BUSINESS")).toEqual({ found: false, queued: false, limited: false });
    expect(await listDataSources({ workspaceId: ws, brandId: B }, new Set(["analytics.read"]))).toEqual([]);
    await run(s);
    expect(google.fetchReviewPage).not.toHaveBeenCalled();
    expect((await source()).lastResult).toMatchObject({ okAt: null, reason: null, count: 0 });
  });

  it("a disconnect still deletes the copy and the stored numbers", async () => {
    const s = await prisma.dataSource.create({ data: { workspaceId: ws, brandId: B, kind: "GOOGLE_BUSINESS", connectionId: conn.id, externalId: LOC, settings: { copySyncedAt: new Date().toISOString() } } });
    await prisma.googleReview.create({ data: { workspaceId: ws, brandId: B, locationId: LOC, reviewId: "r1", rating: 1, createTime: new Date(), updateTime: new Date() } });
    await prisma.analyticsDay.create({ data: { workspaceId: ws, brandId: B, source: BUSINESS_DAYS_SOURCE, accountId: LOC, day: new Date("2026-12-01"), readAt: new Date(), data: values(1) } });
    vi.stubEnv("GOOGLE_BUSINESS_SYNC_ENABLED", "");
    await disconnectConnection({ workspaceId: ws, brandId: B, userId: "u1", connectionId: conn.id });
    const after = await prisma.dataSource.findUniqueOrThrow({ where: { id: s.id } });
    expect([after.status, after.settings]).toEqual(["OFF", {}]);
    expect(await prisma.googleReview.count()).toBe(0);
    expect(await prisma.analyticsDay.count()).toBe(0);
  });
});

describe("lifecycle", () => {
  it("first login: one source and one manual run; again: no write and no job; audited once", async () => {
    await startBusinessSync({ workspaceId: ws, brandId: B }, "u1");
    const s = await source();
    expect([s.externalId, s.connectionId, s.status, s.settings]).toEqual([LOC, conn.id, "ACTIVE", {}]);
    expect(await prisma.job.count({ where: { type: DATA_SYNC_JOB } })).toBe(1);
    await startBusinessSync({ workspaceId: ws, brandId: B }, "u1");
    expect(await ensureBusinessSources()).toBe(1);
    expect((await source()).updatedAt).toEqual(s.updatedAt);
    expect(await prisma.job.count({ where: { type: DATA_SYNC_JOB } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { action: "google.business.sync_started" } })).toBe(1);
  });

  it("an ERROR source on the same connection stays ERROR", async () => {
    await ensureBusinessSource({ workspaceId: ws, brandId: B });
    await prisma.dataSource.updateMany({ data: { status: "ERROR" } });
    expect((await ensureBusinessSource({ workspaceId: ws, brandId: B }))?.changed).toBe(false);
    expect((await source()).status).toBe("ERROR");
  });

  it("another location: the old source goes OFF, its rows deleted and copySyncedAt unset; another brand untouched", async () => {
    await ensureBusinessSource({ workspaceId: ws, brandId: B });
    const old = await source();
    await prisma.dataSource.update({ where: { id: old.id }, data: { settings: { copySyncedAt: new Date().toISOString() } } });
    const otherConn = await connect(OTHER, "accounts/9/locations/9");
    await ensureBusinessSource({ workspaceId: ws, brandId: OTHER });
    for (const [brandId, locationId] of [[B, LOC], [OTHER, "accounts/9/locations/9"]]) {
      await prisma.googleReview.create({ data: { workspaceId: ws, brandId, locationId, reviewId: "r1", rating: 1, createTime: new Date(), updateTime: new Date() } });
      await prisma.analyticsDay.create({ data: { workspaceId: ws, brandId, source: BUSINESS_DAYS_SOURCE, accountId: locationId, day: new Date("2026-12-01"), readAt: new Date(), data: values(1) } });
    }
    // The first connection fails: screens and the copy move to the next ACTIVE one.
    const next = await connect(B, "accounts/1/locations/3", new Date(Date.now() + 1000));
    await prisma.integrationConnection.update({ where: { id: conn.id }, data: { status: "ERROR" } });
    await ensureBusinessSources();
    const was = await prisma.dataSource.findUniqueOrThrow({ where: { id: old.id } });
    expect([was.status, was.settings]).toEqual(["OFF", {}]);
    expect((await source()).connectionId).toBe(next.id);
    expect(await prisma.googleReview.count({ where: { brandId: B } })).toBe(0);
    expect(await prisma.analyticsDay.count({ where: { brandId: B } })).toBe(0);
    expect(await prisma.googleReview.count({ where: { brandId: OTHER } })).toBe(1);
    expect(await prisma.analyticsDay.count({ where: { brandId: OTHER } })).toBe(1);
    expect((await prisma.dataSource.findFirstOrThrow({ where: { brandId: OTHER } })).connectionId).toBe(otherConn.id);
  });

  it("revoke then reconnect the same location: copySyncedAt null until the walk ends, and older low reviews are seeded, not rung", async () => {
    await ensureBusinessSource({ workspaceId: ws, brandId: B });
    google.fetchReviewPage.mockResolvedValue(page([review("low", 1, ago(DAY))]));
    await run(await source());
    expect((await source()).settings).toMatchObject({ copySyncedAt: expect.any(String) });
    await disconnectConnection({ workspaceId: ws, brandId: B, userId: "u1", connectionId: conn.id });
    expect(await prisma.googleReview.count()).toBe(0);
    // A reconnect saves the same connection row again (saveConnections).
    await prisma.integrationConnection.update({ where: { id: conn.id }, data: { status: "ACTIVE", encryptedCredentials: encryptCredentials({ accessToken: "ya29.test", refreshToken: "rt" }) } });
    await ensureBusinessSource({ workspaceId: ws, brandId: B });
    expect((await source()).settings).toEqual({});
    await run(await source());
    const [row] = await copy();
    expect(row.alertedAt).not.toBeNull();
    expect((await source()).settings).toMatchObject({ copySyncedAt: expect.any(String) });
  });
});

describe("the walk", () => {
  beforeEach(async () => {
    await ensureBusinessSource({ workspaceId: ws, brandId: B });
  });

  it("stops at the 28-day line, never writes older reviews, keeps the reply's flag and state", async () => {
    google.fetchReviewPage
      .mockResolvedValueOnce(page([review("a", 5, ago(DAY), { replied: true, replyState: "PENDING", replyUpdateTime: ago(DAY) }), review("b", 2, ago(2 * DAY))], "p2"))
      .mockResolvedValueOnce(page([review("c", 4, ago(27 * DAY)), review("old", 1, ago(29 * DAY))], "p3"));
    await run(await source());
    expect(google.fetchReviewPage).toHaveBeenCalledTimes(2);
    expect(google.fetchReviewPage.mock.calls[1][2]).toBe("p2");
    expect((await copy()).map((r) => [r.reviewId, r.rating, r.replied, r.replyState])).toEqual([["a", 5, true, "PENDING"], ["b", 2, false, null], ["c", 4, false, null]]);
    const s = await source();
    expect([s.status, s.syncedThrough, (s.lastResult as { reason: unknown }).reason]).toEqual(["ACTIVE", null, null]);
  });

  it("first walk seeds low reviews and sets copySyncedAt; a later walk seeds nothing; an unchanged re-read writes nothing", async () => {
    const t = ago(DAY);
    google.fetchReviewPage.mockResolvedValue(page([review("low", 2, t), review("high", 5, t)]));
    await run(await source());
    const first = await copy();
    expect(first.map((r) => [r.reviewId, r.alertedAt !== null])).toEqual([["high", false], ["low", true]]);
    const syncedAt = ((await source()).settings as { copySyncedAt: string }).copySyncedAt;
    google.fetchReviewPage.mockResolvedValue(page([review("low", 2, t), review("high", 5, t), review("new-low", 1, ago(1000))]));
    await run(await source());
    const second = await copy();
    // Not seeded: the bell (afterRun, notifications/reviews.ts) rang it, after the first walk.
    expect(second.find((r) => r.reviewId === "new-low")!.alertedAt!.getTime()).toBeGreaterThan(Date.parse(syncedAt));
    expect(second.filter((r) => r.reviewId !== "new-low")).toEqual(first);
    expect(((await source()).settings as { copySyncedAt: string }).copySyncedAt).toBe(syncedAt);
  });

  it("a review first seen late (an old updateTime inside the window) is still copied on the next run", async () => {
    google.fetchReviewPage.mockResolvedValue(page([review("a", 5, ago(DAY))]));
    await run(await source());
    google.fetchReviewPage.mockResolvedValue(page([review("a", 5, ago(DAY)), review("late", 3, ago(10 * DAY))]));
    await run(await source());
    expect((await copy()).map((r) => r.reviewId)).toEqual(["a", "late"]);
  });

  it("the page cap ends complete with a warning; a stop mid-walk keeps the pages read and returns its reason", async () => {
    let n = 0;
    google.fetchReviewPage.mockImplementation(async () => page([review(`r${n++}`, 5, ago(DAY))], "more"));
    await run(await source());
    expect(google.fetchReviewPage).toHaveBeenCalledTimes(20);
    expect((await source()).settings).toMatchObject({ copySyncedAt: expect.any(String) });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("page cap"), B, 20);

    await prisma.googleReview.deleteMany({});
    google.fetchReviewPage.mockReset()
      .mockResolvedValueOnce(page([review("kept", 5, ago(DAY))], "p2"))
      .mockRejectedValueOnce(new BusinessStop("permission", "PERMISSION_DENIED"));
    await run(await source());
    expect((await copy()).map((r) => r.reviewId)).toEqual(["kept"]);
    const s = await source();
    expect([s.status, (s.lastResult as { reason: unknown }).reason]).toEqual(["ERROR", "permission"]);
  });

  it("a refused token is reconnect; a forced DB error is the fixed text", async () => {
    google.fetchReviewPage.mockRejectedValueOnce(new BusinessStop("reconnect"));
    await run(await source()).catch(() => {});
    expect((await source()).lastResult).toMatchObject({ reason: "reconnect" });

    google.fetchReviewPage.mockResolvedValueOnce(page([review("x", 5, ago(DAY))]));
    vi.spyOn(prisma, "$executeRaw").mockRejectedValueOnce(Object.assign(new Error("value 'secret text' violates"), { code: "P2010" }));
    await expect(runBusinessSync({ source: await source(), connection: conn, signal: new AbortController().signal })).rejects.toThrow(/^google business sync failed$/);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("secret text");
  });

  it("the numbers: from the 28-day line on the first run, then from 3 days before the last stored day; a failing read keeps the reviews", async () => {
    const today = zoneToday("UTC");
    google.fetchReviewPage.mockResolvedValue(page([review("a", 5, ago(DAY))]));
    google.fetchDailyMetrics.mockResolvedValueOnce([
      { day: addDays(today, -29), values: values(9) }, { day: addDays(today, -28), values: values(1) }, { day: addDays(today, -2), values: values(2) },
    ]);
    await prisma.brandProfile.upsert({ where: { brandId: B }, create: { brandId: B, workspaceId: ws, timeZone: "UTC" }, update: { timeZone: "UTC" } });
    await run(await source());
    const [, , from, to] = google.fetchDailyMetrics.mock.calls[0];
    expect([from, to]).toEqual([addDays(today, -28), addDays(today, -1)]);
    const days = await prisma.analyticsDay.findMany({ where: { source: BUSINESS_DAYS_SOURCE }, orderBy: { day: "asc" } });
    expect(days.map((d) => [d.day.toISOString().slice(0, 10), d.accountId, d.data])).toEqual([
      [addDays(today, -28), LOC, values(1)], [addDays(today, -2), LOC, values(2)],
    ]);

    google.fetchDailyMetrics.mockRejectedValueOnce(new BusinessStop("permission"));
    google.fetchReviewPage.mockResolvedValue(page([review("a", 5, ago(DAY)), review("b", 4, ago(DAY))]));
    await run(await source());
    expect(google.fetchDailyMetrics.mock.calls[1].slice(2, 4)).toEqual([addDays(today, -5), addDays(today, -1)]);
    expect((await copy()).length).toBe(2);
    expect((await source()).lastResult).toMatchObject({ reason: null });
  });

  it("no review text, name or id lands in the source's settings or results", async () => {
    google.fetchReviewPage.mockResolvedValue(page([review("rid-123", 1, ago(DAY))]));
    await run(await source());
    const s = await source();
    expect(JSON.stringify([s.settings, s.lastResult])).not.toContain("rid-123");
  });
});

describe("prune (whatever the switch)", () => {
  it("copy at 28 days, stored numbers at 28 days (other sources kept), REVIEW_ALERT at 29, reply audits stripped at 29", async () => {
    vi.stubEnv("GOOGLE_BUSINESS_SYNC_ENABLED", "");
    const row = (reviewId: string, updateTime: Date) => prisma.googleReview.create({ data: { workspaceId: ws, brandId: B, locationId: LOC, reviewId, rating: 2, createTime: updateTime, updateTime } });
    await row("gone", ago(28 * DAY + 60_000));
    await row("stays", ago(28 * DAY - 3_600_000));
    const day = (source: string, d: number) => prisma.analyticsDay.create({ data: { workspaceId: ws, brandId: B, source, accountId: LOC, day: new Date(`${addDays(new Date().toISOString().slice(0, 10), -d)}T00:00:00Z`), readAt: new Date(), data: {} } });
    await day(BUSINESS_DAYS_SOURCE, 29);
    await day(BUSINESS_DAYS_SOURCE, 28);
    await day("search-ai", 400);
    const note = (kind: "REVIEW_ALERT" | "TASK_ASSIGNED", createdAt: Date, key: string) => prisma.notification.create({ data: { userId: "u1", workspaceId: ws, brandId: B, kind, dedupeKey: key, createdAt, data: kind === "REVIEW_ALERT" ? { rating: 1, reviewId: "r" } : undefined } });
    await note("REVIEW_ALERT", ago(29 * DAY + 60_000), "n1");
    await note("REVIEW_ALERT", ago(28 * DAY), "n2");
    await note("TASK_ASSIGNED", ago(60 * DAY), "n3");
    const audit = (createdAt: Date) => prisma.auditEvent.create({ data: { workspaceId: ws, brandId: B, actorUserId: "u1", action: "google.review.replied", entityType: "IntegrationConnection", entityId: conn.id, createdAt, metadata: { location: LOC, reviewId: "r", comment: "Thanks Marie" } } });
    const oldAudit = await audit(ago(29 * DAY + 60_000));
    const newAudit = await audit(ago(DAY));

    await pruneOldRows();
    await pruneNotifications(new Date());
    expect((await copy()).map((r) => r.reviewId)).toEqual(["stays"]);
    expect((await prisma.analyticsDay.findMany({ orderBy: { day: "asc" } })).map((d) => d.source)).toEqual(["search-ai", BUSINESS_DAYS_SOURCE]);
    expect((await prisma.notification.findMany({ orderBy: { dedupeKey: "asc" } })).map((n) => n.dedupeKey)).toEqual(["n2", "n3"]);
    const stripped = await prisma.auditEvent.findUniqueOrThrow({ where: { id: oldAudit.id } });
    expect([stripped.metadata, stripped.actorUserId]).toEqual([{ location: LOC }, "u1"]);
    expect((await prisma.auditEvent.findUniqueOrThrow({ where: { id: newAudit.id } })).metadata).toMatchObject({ reviewId: "r", comment: "Thanks Marie" });
  });
});
