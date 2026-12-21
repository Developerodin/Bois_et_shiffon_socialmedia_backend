import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));
const meta = vi.hoisted(() => ({ fetchAdWindow: vi.fn() }));
vi.mock("@/server/data/meta-ads", async (orig) => ({ ...(await orig<object>()), fetchAdWindow: meta.fetchAdWindow }));
vi.mock("@/server/services/connections", async (orig) => ({ ...(await orig<object>()), accessToken: vi.fn(async () => "EAAB-secret") }));

import type { DataSource, IntegrationConnection, Prisma } from "@prisma/client";
import { encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { saveAdSource } from "@/server/data/ad-sources";
import type { AdDayResult, AdWindow } from "@/server/data/ad-window";
import { rereadPrefix, type RereadStamp } from "@/server/data/meta-ads-reread";
import { chainStart, DATA_SYNC_JOB, enqueueDailyDataSyncs, enqueueSourceSync, runDataSync, spreadSecs } from "@/server/data/sources";
import "@/server/data/meta-ads-sync";

/**
 * Task 10b: the one-time, quiet Meta history re-read (server/data/meta-ads-reread.ts) against Postgres. Meta is faked
 * (fetchAdWindow); nothing leaves the machine.
 */
let ws: string;
let ws2: string;
const conns: Record<string, IntegrationConnection> = {};
const NOW = new Date("2026-12-01T03:00:00Z");
const PLAN = { start: "2026-06-04", end: "2026-11-30", days: 7 };
const LAST = { at: "2026-11-30T05:00:00.000Z", startedAt: "2026-11-30T04:59:00.000Z", okAt: "2026-11-30T05:00:00.000Z", reason: null, count: 12, error: null };

async function source(brandId: string, opts: { workspaceId?: string; syncedThrough?: string | null; settings?: Record<string, unknown>; externalId?: string } = {}) {
  return prisma.dataSource.create({
    data: {
      workspaceId: opts.workspaceId ?? ws, brandId, kind: "META_ADS", connectionId: conns[brandId].id, externalId: opts.externalId ?? "act_1", label: "Acct",
      settings: { currency: "EUR", reportsIn: "Europe/Paris", backfill: PLAN, ...opts.settings } as Prisma.InputJsonValue,
      syncedThrough: opts.syncedThrough === null ? null : new Date(`${opts.syncedThrough ?? "2026-11-30"}T00:00:00Z`),
      lastResult: LAST,
    },
  });
}
/** Stored Meta campaign days with no funnel yet (synced before R3). */
async function days(brandId: string, list: [string, string, string][], workspaceId = ws) {
  await prisma.adDay.createMany({
    data: list.map(([day, campaignId, spend]) => ({
      workspaceId, brandId, platform: "META" as const, accountId: "act_1", campaignId, campaignName: `C ${campaignId}`, day: new Date(`${day}T00:00:00Z`),
      currency: "EUR", spend, impressions: 100, clicks: 4, purchases: 1, purchaseValue: "30.00",
    })),
  });
}
const stampOf = async (id: string) => ((await prisma.dataSource.findUniqueOrThrow({ where: { id } })).settings as { reread?: RereadStamp }).reread;
const rereadJobs = (id: string) => prisma.job.findMany({ where: { type: DATA_SYNC_JOB, idempotencyKey: { startsWith: rereadPrefix(id) } }, orderBy: { createdAt: "asc" } });
const payload = (s: DataSource, runId: string, from: string, to: string, end: string, extra: Record<string, unknown> = {}) => ({
  dataSourceId: s.id, workspaceId: s.workspaceId, brandId: s.brandId, kind: "META_ADS", mode: "backfill", from, to, end, reread: runId, ...extra,
});
const lease = (jobId = "job-1") => ({ jobId, leasedBy: "w1" });
async function stamp(s: DataSource, st: Partial<RereadStamp> = {}) {
  const full: RereadStamp = { id: "run00001", account: s.externalId, start: "2026-06-04", end: "2026-11-23", through: null, ...st };
  await prisma.dataSource.update({ where: { id: s.id }, data: { settings: { ...(s.settings as object), reread: full } } });
  return { full, source: await prisma.dataSource.findUniqueOrThrow({ where: { id: s.id } }) };
}
const dayList = (from: string, to: string) => {
  const out: string[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
  return out;
};
/** Meta's answer for [from, to]: every day read, `on` days with campaign 111 (funnel 5/2) and one ad set. */
const answer = (from: string, to: string, on: string[] = [], extra: Partial<AdWindow> = {}): AdWindow => ({
  days: dayList(from, to).map((day): AdDayResult => on.includes(day)
    ? { day, campaigns: [{ campaignId: "111", name: "C", spend: "99.00", impressions: 1, clicks: 1, purchases: "9", purchaseValue: "1.00", addsToCart: 5, paymentInfo: 2 }, { campaignId: "999", name: "New", spend: "1.00", impressions: 1, clicks: 1, purchases: "0", purchaseValue: "0", addsToCart: 1, paymentInfo: 0 }], adSets: [{ campaignId: "111", adSetId: "222", name: "Women FR", spend: "60.00", impressions: 1, clicks: 1, purchases: "5", purchaseValue: "1.00" }] }
    : { day, campaigns: [], adSets: [] }),
  currency: "EUR", timeZone: "Europe/Paris", ...extra,
});
/** What the re-read must never change on the source row. */
const quietPart = (s: DataSource) => ({ lastResult: s.lastResult, updatedAt: s.updatedAt, status: s.status, syncedThrough: s.syncedThrough, backfill: (s.settings as { backfill?: unknown }).backfill, cursor: s.cursor });
async function expectQuiet(before: DataSource) {
  const after = await prisma.dataSource.findUniqueOrThrow({ where: { id: before.id } });
  expect(quietPart(after)).toEqual(quietPart(before));
  expect((after.lastResult as { runningSince?: string }).runningSince).toBeUndefined();
}

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-reread" } })).id;
  ws2 = (await prisma.workspace.create({ data: { name: "W2", slug: "w-reread-2" } })).id;
  for (const [id, w] of [["rr-a", ws], ["rr-b", ws], ["rr-c", ws2]] as const) {
    await prisma.brand.create({ data: { id, workspaceId: w, slug: id, displayName: id } });
    conns[id] = await prisma.integrationConnection.create({
      data: { workspaceId: w, brandId: id, provider: "META_ADS", externalAccountId: `act_${id}`, displayName: "Acct", scopes: ["ads_read"], encryptedCredentials: encryptCredentials({ accessToken: "EAAB-secret" }, 1), credentialKeyVersion: 1, connectedByUserId: "u1" },
    });
  }
});
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  vi.clearAllMocks();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await prisma.adDay.deleteMany({});
  await prisma.adSetDay.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.dataSource.deleteMany({});
});
afterEach(() => {
  warn.mockRestore();
  vi.useRealTimers();
});

describe("the payload", () => {
  it("keeps `reread` through enqueue and the handler; bad days or a long window are refused", async () => {
    const s = await source("rr-a");
    const job = await enqueueSourceSync(s, "backfill", { window: { from: "2026-06-04", to: "2026-07-01", end: "2026-11-23" }, key: `${rereadPrefix(s.id)}run00001:start`, reread: "run00001" });
    expect(job.payload).toMatchObject({ reread: "run00001", from: "2026-06-04", to: "2026-07-01", end: "2026-11-23", mode: "backfill" });
    const { source: on } = await stamp(s);
    meta.fetchAdWindow.mockResolvedValue(answer("2026-06-04", "2026-07-01"));
    await runDataSync(job.payload, lease(job.id));
    expect(meta.fetchAdWindow).toHaveBeenCalledWith("EAAB-secret", "act_1", "2026-06-04", "2026-07-01");

    for (const bad of [
      { from: "2026-02-30", to: "2026-03-01", end: "2026-11-23" },
      { from: "2026-06-01", to: "2026-06-29", end: "2026-11-23" }, // 29 days
      { from: "2026-06-10", to: "2026-06-01", end: "2026-11-23" },
      { from: "2026-06-01", to: "2026-06-10", end: "2026-06-05" },
      { from: "2026-06-01", to: "2026-06-10" },
    ]) {
      await expect(runDataSync({ ...payload(on, "run00001", "x", "x", "x"), end: undefined, ...bad }, lease())).rejects.toThrow();
    }
    await expect(runDataSync({ ...payload(on, "run00001", "2026-06-04", "2026-06-10", "2026-11-23"), mode: "daily" }, lease())).rejects.toThrow();
    await expect(runDataSync(payload(on, "BAD ID!", "2026-06-04", "2026-06-10", "2026-11-23"), lease())).rejects.toThrow();
  });

  it("clamps the payload's days to the stamp's start, end and through", async () => {
    const { source: s } = await stamp(await source("rr-a"), { through: "2026-06-09" });
    meta.fetchAdWindow.mockImplementation(async (_t, _a, from: string, to: string) => answer(from, to));
    await runDataSync(payload(s, "run00001", "2026-05-20", "2026-06-15", "2026-11-23"), lease());
    expect(meta.fetchAdWindow.mock.calls[0].slice(2, 4)).toEqual(["2026-06-10", "2026-06-15"]);
    await runDataSync(payload(s, "run00001", "2026-11-20", "2026-12-10", "2026-12-31"), lease("job-2"));
    expect(meta.fetchAdWindow.mock.calls[1].slice(2, 4)).toEqual(["2026-11-20", "2026-11-23"]);
    // Another run's id, or a stamp of another account: nothing read.
    await runDataSync(payload(s, "run00002", "2026-06-10", "2026-06-15", "2026-11-23"), lease("job-3"));
    expect(meta.fetchAdWindow).toHaveBeenCalledTimes(2);
  });
});

describe("the sweep", () => {
  it("starts it once for a complete backfill with unread days: stamp, end at syncedThrough − 6, first window after the spread", async () => {
    const s = await source("rr-a");
    await days("rr-a", [["2026-06-10", "111", "5.00"], ["2026-11-29", "111", "5.00"]]);
    await enqueueDailyDataSyncs(NOW);
    await enqueueDailyDataSyncs(NOW); // a double sweep queues one
    const st = await stampOf(s.id);
    expect(st).toMatchObject({ account: "act_1", start: "2026-06-10", end: "2026-11-24", through: null });
    expect(st!.doneAt).toBeUndefined();
    expect(st!.id).toMatch(/^[a-z0-9]{8,32}$/);
    const jobs = await rereadJobs(s.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].payload).toMatchObject({ mode: "backfill", from: "2026-06-10", to: "2026-07-07", end: "2026-11-24", reread: st!.id });
    expect(jobs[0].runAt.getTime()).toBe(chainStart(s.id, NOW.getTime()).getTime());
    await expectQuiet(s);
  });

  it("never starts before the 37 months Meta gives, also from an older stamp", async () => {
    const limit = "2023-11-02"; // 37 months before 1 Dec 2026, less a day
    const s = await source("rr-a");
    await days("rr-a", [["2023-06-01", "111", "5.00"], ["2026-06-10", "111", "5.00"]]);
    await enqueueDailyDataSyncs(NOW);
    expect(await stampOf(s.id)).toMatchObject({ start: limit });
    expect((await rereadJobs(s.id))[0].payload).toMatchObject({ from: limit });
    await prisma.job.deleteMany({});
    await stamp(s, { start: "2023-06-01" });
    await enqueueDailyDataSyncs(NOW);
    expect((await rereadJobs(s.id))[0].payload).toMatchObject({ from: limit });
  });

  it("stamps it done without a job when nothing is unread, and asks nothing once done", async () => {
    const s = await source("rr-a", { settings: { history: { doneAt: "2026-11-30T00:00:00.000Z" } } });
    await days("rr-a", [["2026-06-10", "111", "5.00"]]);
    await prisma.adDay.updateMany({ data: { addsToCart: 0, paymentInfo: 0 } });
    await enqueueDailyDataSyncs(NOW);
    expect((await stampOf(s.id))!.doneAt).toBeTruthy();
    expect(await rereadJobs(s.id)).toHaveLength(0);
    const raw = vi.spyOn(prisma, "$queryRaw");
    const find = vi.spyOn(prisma.job, "findFirst");
    await enqueueDailyDataSyncs(new Date("2026-12-02T03:00:00Z"));
    expect(raw).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
    raw.mockRestore();
    find.mockRestore();
  });

  it("never starts while the backfill is unfinished, or with nothing synced (syncedThrough stays null)", async () => {
    const half = await source("rr-a", { syncedThrough: "2026-09-01" });
    const none = await source("rr-b", { syncedThrough: null });
    await days("rr-a", [["2026-06-10", "111", "5.00"]]);
    await enqueueDailyDataSyncs(NOW);
    expect(await rereadJobs(half.id)).toHaveLength(0);
    expect(await rereadJobs(none.id)).toHaveLength(0);
    expect(await stampOf(half.id)).toBeUndefined();
    expect((await prisma.dataSource.findUniqueOrThrow({ where: { id: none.id } })).syncedThrough).toBeNull();
  });

  it("restarts a dead chain from its stamp: after a failed (DEAD_LETTER) job at X, and after a dropped one", async () => {
    const { source: s } = await stamp(await source("rr-a"));
    await prisma.job.create({ data: { type: DATA_SYNC_JOB, status: "DEAD_LETTER", payload: payload(s, "run00001", "2026-06-04", "2026-07-01", "2026-11-23"), idempotencyKey: `${rereadPrefix(s.id)}run00001:start` } });
    await enqueueDailyDataSyncs(NOW);
    let pending = (await rereadJobs(s.id)).filter((j) => j.status === "PENDING");
    expect(pending).toHaveLength(1);
    expect(pending[0].payload).toMatchObject({ from: "2026-06-04", reread: "run00001" });
    expect(pending[0].idempotencyKey).toBe(`${rereadPrefix(s.id)}run00001:restart:2026-12-01`);

    // A dropped chain (no job left) that had stamped through 2026-07-01 carries on from the 2nd.
    await prisma.job.deleteMany({});
    await stamp(s, { through: "2026-07-01" });
    await enqueueDailyDataSyncs(new Date("2026-12-02T03:00:00Z"));
    pending = (await rereadJobs(s.id)).filter((j) => j.status === "PENDING");
    expect(pending).toHaveLength(1);
    expect(pending[0].payload).toMatchObject({ from: "2026-07-02", to: "2026-07-29", reread: "run00001" });
  });

  it("starts one for each brand on the same ad account, each with its own stamp", async () => {
    const a = await source("rr-a");
    const b = await source("rr-b");
    const c = await source("rr-c", { workspaceId: ws2 });
    await days("rr-a", [["2026-06-10", "111", "5.00"]]);
    await days("rr-b", [["2026-07-10", "111", "5.00"]]);
    await days("rr-c", [["2026-08-10", "111", "5.00"]], ws2);
    await enqueueDailyDataSyncs(NOW);
    const stamps = await Promise.all([a, b, c].map((s) => stampOf(s.id)));
    expect(stamps.map((x) => x!.start)).toEqual(["2026-06-10", "2026-07-10", "2026-08-10"]);
    expect(new Set(stamps.map((x) => x!.id)).size).toBe(3);
    for (const s of [a, b, c]) expect(await rereadJobs(s.id)).toHaveLength(1);
  });
});

describe("a window", () => {
  it("updates the funnel and inserts ad sets; never deletes, inserts AdDay or changes spend; stays quiet", async () => {
    const { source: s } = await stamp(await source("rr-a"));
    await days("rr-a", [["2026-06-05", "111", "12.34"], ["2026-06-05", "112", "7.00"], ["2026-06-06", "111", "3.00"]]);
    const spendBefore = (await prisma.adDay.findMany({ orderBy: [{ day: "asc" }, { campaignId: "asc" }] })).map((d) => [d.campaignId, d.spend.toFixed(2)]);
    meta.fetchAdWindow.mockResolvedValue(answer("2026-06-04", "2026-07-01", ["2026-06-05"]));
    await runDataSync(payload(s, "run00001", "2026-06-04", "2026-07-01", "2026-11-23"), lease("job-1"));

    const after = await prisma.adDay.findMany({ orderBy: [{ day: "asc" }, { campaignId: "asc" }] });
    expect(after.map((d) => [d.campaignId, d.spend.toFixed(2)])).toEqual(spendBefore); // same rows, same spend; "999" not inserted
    expect(after.map((d) => [d.day.toISOString().slice(0, 10), d.campaignId, d.addsToCart, d.paymentInfo])).toEqual([
      ["2026-06-05", "111", 5, 2],
      ["2026-06-05", "112", null, null], // Meta didn't return it: stays null
      ["2026-06-06", "111", null, null], // Meta returned no campaign that day
    ]);
    const sets = await prisma.adSetDay.findMany({});
    expect(sets).toHaveLength(1);
    expect(sets[0]).toMatchObject({ workspaceId: ws, brandId: "rr-a", accountId: "act_1", campaignId: "111", adSetId: "222", adSetName: "Women FR", currency: "EUR" });
    expect((await stampOf(s.id))!.through).toBe("2026-07-01");
    await expectQuiet(s);

    // The next window, oldest first, 28 days, 10 minutes on, keyed by this job.
    const [next] = await rereadJobs(s.id);
    expect(next.payload).toMatchObject({ from: "2026-07-02", to: "2026-07-29", end: "2026-11-23", reread: "run00001" });
    expect(next.idempotencyKey).toBe(`${rereadPrefix(s.id)}run00001:2026-07-02:job-1`);
    expect(next.runAt.getTime() - Date.now()).toBeGreaterThan(9 * 60_000);
  });

  it("the last window stamps doneAt and queues nothing", async () => {
    const { source: s } = await stamp(await source("rr-a"), { through: "2026-11-01" });
    meta.fetchAdWindow.mockResolvedValue(answer("2026-11-02", "2026-11-23"));
    await runDataSync(payload(s, "run00001", "2026-11-02", "2026-11-29", "2026-11-29"), lease());
    expect(meta.fetchAdWindow.mock.calls[0].slice(2, 4)).toEqual(["2026-11-02", "2026-11-23"]);
    const st = await stampOf(s.id);
    expect(st!.doneAt).toBeTruthy();
    expect(st!.through).toBe("2026-11-23");
    expect(await rereadJobs(s.id)).toHaveLength(0);
    await expectQuiet(s);
  });

  it("a failed read writes nothing, is rethrown for the queue's attempts, logs no error object, and stays quiet", async () => {
    const { source: s } = await stamp(await source("rr-a"));
    await days("rr-a", [["2026-06-05", "111", "12.34"]]);
    meta.fetchAdWindow.mockResolvedValue({ ...answer("2026-06-04", "2026-06-10", ["2026-06-05"]), stoppedReason: "failed" });
    await expect(runDataSync(payload(s, "run00001", "2026-06-04", "2026-07-01", "2026-11-23"), lease())).rejects.toThrow();
    expect((await prisma.adDay.findFirstOrThrow({})).addsToCart).toBeNull();
    expect(await prisma.adSetDay.count()).toBe(0);
    expect(warn).toHaveBeenCalledWith("[data] reread failed", "rr-a", "meta read failed");
    await expectQuiet(s);
  });

  it("rate limited or capped: keeps the chunks read, then retries the rest from the stamp an hour later, carrying `reread`", async () => {
    const { source: s } = await stamp(await source("rr-a"));
    await days("rr-a", [["2026-06-05", "111", "12.34"], ["2026-06-12", "111", "1.00"]]);
    // The first chunk (7 days) came back, then Meta's time cap.
    meta.fetchAdWindow.mockResolvedValueOnce({ ...answer("2026-06-04", "2026-06-10", ["2026-06-05"]), stoppedReason: "capped" });
    await runDataSync(payload(s, "run00001", "2026-06-04", "2026-07-01", "2026-11-23"), lease("job-1"));
    expect((await stampOf(s.id))!.through).toBe("2026-06-10");
    let [retry] = await rereadJobs(s.id);
    expect(retry.payload).toMatchObject({ from: "2026-06-11", to: "2026-07-01", end: "2026-11-23", reread: "run00001", retry: 1 });
    expect(retry.idempotencyKey).toBe(`${rereadPrefix(s.id)}run00001:2026-06-11:job-1:r1`);
    expect(retry.runAt.getTime() - Date.now()).toBeGreaterThan(59 * 60_000);
    await expectQuiet(s);

    // The retry resumes from the stamped chunk.
    meta.fetchAdWindow.mockResolvedValueOnce({ ...answer("2026-06-11", "2026-06-17", ["2026-06-12"]), stoppedReason: "rate_limited" });
    await runDataSync(retry.payload, lease(retry.id));
    expect(meta.fetchAdWindow.mock.calls[1].slice(2, 4)).toEqual(["2026-06-11", "2026-07-01"]);
    expect((await prisma.adDay.findMany({ orderBy: { day: "asc" } })).map((d) => d.addsToCart)).toEqual([5, 5]);
    [, retry] = await rereadJobs(s.id);
    expect(retry.payload).toMatchObject({ from: "2026-06-18", retry: 2 });

    // After the last retry, nothing more is queued: the next sweep restarts it.
    await prisma.job.deleteMany({});
    meta.fetchAdWindow.mockResolvedValueOnce({ ...answer("2026-06-18", "2026-06-18"), days: [], stoppedReason: "rate_limited" });
    await runDataSync({ ...retry.payload as object, retry: 3 }, lease("job-9"));
    expect(await rereadJobs(s.id)).toHaveLength(0);
    await expectQuiet(s);
  });

  it("only touches its own brand's rows on an ad account another brand shares, in this workspace or another", async () => {
    const { source: a } = await stamp(await source("rr-a"));
    await source("rr-b");
    await source("rr-c", { workspaceId: ws2 });
    for (const [b, w] of [["rr-a", ws], ["rr-b", ws], ["rr-c", ws2]] as const) await days(b, [["2026-06-05", "111", "12.34"]], w);
    meta.fetchAdWindow.mockResolvedValue(answer("2026-06-04", "2026-07-01", ["2026-06-05"]));
    await runDataSync(payload(a, "run00001", "2026-06-04", "2026-07-01", "2026-11-23"), lease());
    const rows = await prisma.adDay.findMany({ orderBy: { brandId: "asc" } });
    expect(rows.map((r) => [r.brandId, r.addsToCart])).toEqual([["rr-a", 5], ["rr-b", null], ["rr-c", null]]);
    expect((await prisma.adSetDay.findMany({})).map((r) => r.brandId)).toEqual(["rr-a"]);
  });
});

describe("no overlap with the daily run", () => {
  it("a daily run claimed while a re-read runs waits", async () => {
    const { source: s } = await stamp(await source("rr-a"));
    await prisma.job.create({ data: { type: DATA_SYNC_JOB, status: "RUNNING", workspaceId: ws, brandId: "rr-a", leasedUntil: new Date(Date.now() + 60_000), payload: payload(s, "run00001", "2026-06-04", "2026-07-01", "2026-11-23"), idempotencyKey: `${rereadPrefix(s.id)}run00001:start` } });
    await runDataSync({ dataSourceId: s.id, workspaceId: ws, brandId: "rr-a", kind: "META_ADS", mode: "daily" }, lease("daily-1"));
    expect(meta.fetchAdWindow).not.toHaveBeenCalled();
    const wait = await prisma.job.findFirst({ where: { idempotencyKey: { startsWith: `data:${s.id}:wait:` } } });
    expect(wait?.payload).toMatchObject({ mode: "daily" });
    expect((await prisma.dataSource.findUniqueOrThrow({ where: { id: s.id } })).lastResult).toEqual(LAST);
  });

  it("a re-read claimed while a daily run runs waits seven minutes and a per-source second, keeping its run id", async () => {
    const { source: s } = await stamp(await source("rr-a"));
    await prisma.job.create({ data: { type: DATA_SYNC_JOB, status: "RUNNING", workspaceId: ws, brandId: "rr-a", leasedUntil: new Date(Date.now() + 60_000), payload: { dataSourceId: s.id, workspaceId: ws, brandId: "rr-a", kind: "META_ADS", mode: "daily" }, idempotencyKey: `data:${s.id}:2026-12-01` } });
    const before = Date.now();
    await runDataSync(payload(s, "run00001", "2026-06-04", "2026-07-01", "2026-11-23"), lease("reread-1"));
    expect(meta.fetchAdWindow).not.toHaveBeenCalled();
    const [wait] = await rereadJobs(s.id);
    expect(wait.idempotencyKey).toMatch(new RegExp(`^${rereadPrefix(s.id)}run00001:wait:`));
    expect(wait.payload).toMatchObject({ reread: "run00001", from: "2026-06-04", to: "2026-07-01" });
    expect(wait.runAt.getTime() - before).toBeGreaterThanOrEqual(7 * 60_000);
    expect(wait.runAt.getUTCSeconds()).toBe(spreadSecs(s.id) % 60);
    // Apart from where a daily run claimed in the same poll would wait (5 minutes, on the minute): no livelock.
    expect(wait.runAt.getTime() - Math.ceil((before + 5 * 60_000) / 60_000) * 60_000).toBeGreaterThanOrEqual(60_000);
    await expectQuiet(s);
  });

  it("ends six days before syncedThrough, so the daily run's days are not its days", async () => {
    const s = await source("rr-a", { syncedThrough: "2026-11-30" });
    await days("rr-a", [["2026-11-20", "111", "5.00"], ["2026-11-27", "111", "5.00"]]);
    await enqueueDailyDataSyncs(NOW);
    const st = (await stampOf(s.id))!;
    expect(st.end).toBe("2026-11-24");
    const { source: on } = await stamp(s, { id: st.id, start: st.start, end: st.end });
    meta.fetchAdWindow.mockImplementation(async (_t, _a, from: string, to: string) => answer(from, to, dayList(from, to)));
    await runDataSync(payload(on, st.id, "2026-11-20", "2026-11-30", "2026-11-30"), lease());
    expect(meta.fetchAdWindow.mock.calls[0].slice(2, 4)).toEqual(["2026-11-20", "2026-11-24"]);
    const rows = await prisma.adDay.findMany({ orderBy: { day: "asc" } });
    expect(rows.map((r) => r.addsToCart)).toEqual([5, null]); // 2026-11-27 is the daily run's
  });

  it("leaves no day to neither run when syncedThrough is two days back: S − 6 is inside the re-read", async () => {
    // At the sweep syncedThrough is zoneToday − 2; today's daily run rewrites zoneToday − 7 .. − 1 (S − 5 .. S + 1).
    const s = await source("rr-a", { syncedThrough: "2026-11-29", settings: { backfill: { ...PLAN, end: "2026-11-29" } } });
    await days("rr-a", [["2026-11-10", "111", "5.00"], ["2026-11-23", "111", "5.00"]]);
    await enqueueDailyDataSyncs(NOW);
    const st = (await stampOf(s.id))!;
    expect(st.start <= "2026-11-23" && "2026-11-23" <= st.end).toBe(true);
    expect(st.end).toBe("2026-11-23");
    const { source: on } = await stamp(s, { id: st.id, start: st.start, end: st.end });
    meta.fetchAdWindow.mockImplementation(async (_t, _a, from: string, to: string) => answer(from, to, dayList(from, to)));
    await runDataSync(payload(on, st.id, "2026-11-10", "2026-11-23", "2026-11-23"), lease());
    expect((await prisma.adDay.findMany({ orderBy: { day: "asc" } })).map((r) => r.addsToCart)).toEqual([5, 5]);
  });
});

describe("a re-pick or switch-off", () => {
  it("drops the pending re-read jobs with the backfill's", async () => {
    const s = await source("rr-a");
    await days("rr-a", [["2026-06-10", "111", "5.00"]]);
    await enqueueDailyDataSyncs(NOW);
    expect(await rereadJobs(s.id)).toHaveLength(1);
    await saveAdSource({ workspaceId: ws, brandId: "rr-a", userId: "u1" }, { kind: "META_ADS", externalId: "act_2", connectionId: conns["rr-a"].id, label: "Other", settings: { currency: "EUR", reportsIn: "Europe/Paris", backfill: PLAN } });
    expect(await rereadJobs(s.id)).toHaveLength(0);
  });

  it("stops a running one: the stamp updates 0 rows, so nothing is written or queued", async () => {
    const { source: s } = await stamp(await source("rr-a"));
    await days("rr-a", [["2026-06-05", "111", "12.34"]]);
    meta.fetchAdWindow.mockImplementation(async () => {
      // Chosen again while Meta answered: saveAdSource replaces the settings (no stamp any more).
      await prisma.dataSource.update({ where: { id: s.id }, data: { settings: { currency: "EUR", reportsIn: "Europe/Paris", backfill: PLAN }, syncedThrough: null } });
      return answer("2026-06-04", "2026-07-01", ["2026-06-05"]);
    });
    await runDataSync(payload(s, "run00001", "2026-06-04", "2026-07-01", "2026-11-23"), lease());
    expect((await prisma.adDay.findFirstOrThrow({})).addsToCart).toBeNull();
    expect(await prisma.adSetDay.count()).toBe(0);
    expect(await rereadJobs(s.id)).toHaveLength(0);
    expect(await stampOf(s.id)).toBeUndefined();
  });

  it("does nothing for a source that is OFF", async () => {
    const { source: s } = await stamp(await source("rr-a"));
    await prisma.dataSource.update({ where: { id: s.id }, data: { status: "OFF" } });
    await runDataSync(payload(s, "run00001", "2026-06-04", "2026-07-01", "2026-11-23"), lease());
    expect(meta.fetchAdWindow).not.toHaveBeenCalled();
  });
});

describe("the sync indicator", () => {
  it("never shows the re-read as a sync", async () => {
    const { listDataSources } = await import("@/server/data/sources");
    const { source: s } = await stamp(await source("rr-a"));
    await prisma.job.create({ data: { type: DATA_SYNC_JOB, status: "RUNNING", workspaceId: ws, brandId: "rr-a", leasedUntil: new Date(Date.now() + 60_000), payload: payload(s, "run00001", "2026-06-04", "2026-07-01", "2026-11-23"), idempotencyKey: `${rereadPrefix(s.id)}run00001:start` } });
    const [dto] = await listDataSources({ workspaceId: ws, brandId: "rr-a" }, new Set(["ads.read"]));
    expect(dto.sync).toBeNull();
  });
});
