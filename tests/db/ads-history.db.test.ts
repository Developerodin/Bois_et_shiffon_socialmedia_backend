import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));
const meta = vi.hoisted(() => ({ fetchAdWindow: vi.fn() }));
vi.mock("@/server/data/meta-ads", async (orig) => ({ ...(await orig<object>()), fetchAdWindow: meta.fetchAdWindow }));
vi.mock("@/server/services/connections", async (orig) => ({ ...(await orig<object>()), accessToken: vi.fn(async () => "EAAB-secret") }));

import type { DataSource, Job, Prisma } from "@prisma/client";
import { encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { saveAdSource } from "@/server/data/ad-sources";
import type { AdDayResult, AdWindow } from "@/server/data/ad-window";
import { adsCampaigns, adsDaysView, adsSummary, syncedWindows } from "@/server/data/ads-read";
import { runHistory } from "@/server/data/history";
import { addDays, DATA_HISTORY_JOB, DATA_SYNC_JOB, enqueueDailyDataSyncs, historyOf, liveAds, runDataSync } from "@/server/data/sources";
import { rereadPrefix } from "@/server/data/meta-ads-reread";
import "@/server/data/meta-ads-sync";

/** The quiet read of a Meta ad account's older days, those already held first (server/data/meta-ads-history.ts) against Postgres. Meta is faked. */
const NOW = new Date("2026-12-21T10:00:00Z");
const PLAN = { start: "2026-06-24", end: "2026-12-20", days: 7 };
/** 37 months before today, less a day: Meta refuses anything older. */
const OLDEST = "2023-11-22";
const LAST = { at: "2026-12-21T05:00:00.000Z", okAt: "2026-12-21T05:00:00.000Z", reason: null, count: 12, error: null };
const BRAND = "ah-a";
let ws: string;
let conn: string;
const scope = () => ({ workspaceId: ws, brandId: BRAND });
const at = (d: string) => new Date(`${d}T00:00:00Z`);
const reread = { id: "run00001", account: "act_1", start: PLAN.start, end: "2026-12-14", through: "2026-12-14", doneAt: "2026-12-15T00:00:00.000Z" };

async function source(settings: Record<string, unknown> = {}, over: Partial<Prisma.DataSourceUncheckedCreateInput> = {}) {
  return prisma.dataSource.create({
    data: {
      ...scope(), kind: "META_ADS", connectionId: conn, externalId: "act_1", label: "Acct", syncedThrough: at("2026-12-20"), lastResult: LAST,
      settings: { currency: "EUR", reportsIn: "Europe/Paris", backfill: PLAN, reread, ...settings } as Prisma.InputJsonValue, ...over,
    },
  });
}
const row = (day: string, over: Partial<Prisma.AdDayCreateManyInput> = {}): Prisma.AdDayCreateManyInput => ({
  ...scope(), platform: "META", accountId: "act_1", campaignId: "111", campaignName: "C", day: at(day), currency: "EUR", spend: "5.00", impressions: 1, clicks: 1, purchases: "0", purchaseValue: "0", addsToCart: 0, paymentInfo: 0, ...over,
});
/** Meta's answer: every day read, campaign 111 and one ad set on the days `spends` says. */
const answer = (from: string, to: string, spends: (day: string) => boolean = () => true): AdWindow => {
  const days: AdDayResult[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const f = { spend: "2.00", impressions: 10, clicks: 1, purchases: "1", purchaseValue: "9.00" };
    days.push(spends(day) ? { day, campaigns: [{ campaignId: "111", name: "C", ...f, addsToCart: 3, paymentInfo: 1 }], adSets: [{ campaignId: "111", adSetId: "222", name: "S", ...f }] } : { day, campaigns: [], adSets: [] });
  }
  return { days, currency: "EUR", timeZone: "Europe/Paris" };
};
const jobs = () => prisma.job.findMany({ where: { type: DATA_HISTORY_JOB }, orderBy: { createdAt: "asc" } });
const run = (job: Job) => runHistory(job.payload, { jobId: job.id, leasedBy: "w1" });
const fresh = (s: DataSource) => prisma.dataSource.findUniqueOrThrow({ where: { id: s.id } });
/** The sweep's job, then every window it queues, until none is left. */
async function drain(max = 200) {
  for (let i = 0; i < max; i++) {
    const [next] = await prisma.job.findMany({ where: { type: DATA_HISTORY_JOB, status: "PENDING" }, take: 1 });
    if (!next) return i;
    await run(next);
    await prisma.job.update({ where: { id: next.id }, data: { status: "COMPLETED" } });
  }
  throw new Error("never ends");
}
const quiet = (s: DataSource) => ({ status: s.status, lastResult: s.lastResult, syncedThrough: s.syncedThrough, updatedAt: s.updatedAt, backfill: (s.settings as { backfill: unknown }).backfill });

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ads-history" } })).id;
  await prisma.brand.create({ data: { id: BRAND, workspaceId: ws, slug: BRAND, displayName: BRAND } });
  conn = (await prisma.integrationConnection.create({
    data: { ...scope(), provider: "META_ADS", externalAccountId: "act_1", displayName: "Acct", scopes: ["ads_read"], encryptedCredentials: encryptCredentials({ accessToken: "EAAB-secret" }, 1), credentialKeyVersion: 1, connectedByUserId: "u1" },
  })).id;
});
beforeEach(async () => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  meta.fetchAdWindow.mockReset().mockImplementation(async (_t: string, _a: string, from: string, to: string) => answer(from, to));
  await prisma.adDay.deleteMany({});
  await prisma.adSetDay.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.dataSource.deleteMany({});
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("a Meta ad account's older days", () => {
  it("the sweep starts it; it reads newest to oldest, a week a job, to 37 months back, both levels, once, and quietly", async () => {
    // Spends for two months, then never: the end is the date, not a quiet stretch.
    meta.fetchAdWindow.mockImplementation(async (_t: string, _a: string, from: string, to: string) => answer(from, to, (d) => d >= "2026-05-01"));
    const s = await source();
    await prisma.adDay.createMany({ data: [row("2026-06-30")] });
    await enqueueDailyDataSyncs(NOW);
    expect(await jobs()).toHaveLength(1);
    await prisma.job.updateMany({ where: { type: { not: DATA_HISTORY_JOB } }, data: { status: "COMPLETED" } });
    expect(await drain()).toBe(161); // 160 windows, then the one that finds nothing left
    const calls = meta.fetchAdWindow.mock.calls;
    expect(calls[0].slice(2)).toEqual(["2026-12-08", "2026-12-14", { created: true }]);
    expect(calls[1].slice(2, 4)).toEqual(["2026-12-01", "2026-12-07"]);
    expect(calls.at(-1)![2]).toBe(OLDEST);
    // The held days too: an archived campaign the first read left out is in them now.
    expect(await prisma.adDay.count()).toBe(228);
    expect(await prisma.adSetDay.count()).toBe(228);
    expect(await prisma.adDay.findFirst({ where: { day: at("2026-05-01") } })).toMatchObject({ addsToCart: 3, paymentInfo: 1 });
    const after = await fresh(s);
    expect(quiet(after)).toEqual(quiet(s));
    expect(historyOf(after.settings)).toEqual({ start: PLAN.start, through: OLDEST, doneAt: NOW.toISOString() });
    await prisma.job.deleteMany({});
    await enqueueDailyDataSyncs(NOW);
    expect(await jobs()).toHaveLength(0);
    // Days before the first spend are known zeros, so they count as covered.
    expect((await syncedWindows(scope(), await liveAds(scope()))).META).toEqual({ from: OLDEST, through: "2026-12-20", historyRead: true });
  }, 20_000); // 161 jobs, one after another

  it("while it fills, the history starts at the last window read, not at the first stored row", async () => {
    await source({ history: { through: "2026-06-10" } });
    await prisma.adDay.createMany({ data: [row("2026-06-15")] });
    expect((await syncedWindows(scope(), await liveAds(scope()))).META).toEqual({ from: "2026-06-10", through: "2026-12-20" });
  });

  it("re-reading the held days forgets none of them: the window, totals and comparison stay as they were", async () => {
    // A gap refill rewrote the plan before this: the first stored row still says how far back the days go.
    const s = await source({ backfill: { start: "2026-12-08", end: "2026-12-20", days: 7 } });
    await prisma.adDay.createMany({ data: [row("2026-06-24"), row("2026-10-05")] });
    await runHistory({ dataSourceId: s.id, ...scope() }, { jobId: "j", leasedBy: "w" });
    expect(historyOf((await fresh(s)).settings)).toEqual({ start: "2026-06-24", through: "2026-12-08" });
    const live = await liveAds(scope());
    expect((await syncedWindows(scope(), live)).META).toEqual({ from: "2026-06-24", through: "2026-12-20" });
    expect((await adsSummary(scope(), { from: "2026-11-01", to: "2026-11-30" }, { live })).previousCovered).toBe(true);
    expect((await adsSummary(scope(), { from: "2026-10-01", to: "2026-10-31" }, { live })).totals[0].spend).toBe("5.00");
  });

  it("ends at the account's first day when Meta gives it, and reads nothing before it", async () => {
    const s = await source({ history: { start: PLAN.start, through: "2026-06-10" } });
    meta.fetchAdWindow.mockImplementation(async (_t: string, _a: string, _f: string, to: string) => answer("2026-06-07", to));
    await runHistory({ dataSourceId: s.id, ...scope() }, { jobId: "j", leasedBy: "w" });
    expect(historyOf((await fresh(s)).settings)).toEqual({ start: PLAN.start, through: "2026-06-07", doneAt: NOW.toISOString() });
    expect(await jobs()).toHaveLength(0);
    expect((await syncedWindows(scope(), await liveAds(scope()))).META).toEqual({ from: "2026-06-07", through: "2026-12-20", historyRead: true });
  });

  it("refused for its dates before the first stored day: finished; among the held days, and for any other reason, it is a failure", async () => {
    const refused = { days: [], currency: "EUR", timeZone: "Europe/Paris", stoppedReason: "failed" as const, refusedDates: true as const };
    const s = await source();
    meta.fetchAdWindow.mockResolvedValue(refused);
    const go = () => runHistory({ dataSourceId: s.id, ...scope() }, { jobId: "j", leasedBy: "w" });
    await expect(go()).rejects.toThrow();
    await prisma.dataSource.update({ where: { id: s.id }, data: { settings: { ...(s.settings as object), history: { start: PLAN.start, through: PLAN.start } } } });
    meta.fetchAdWindow.mockResolvedValueOnce({ ...refused, refusedDates: undefined });
    await expect(go()).rejects.toThrow();
    await go();
    expect(historyOf((await fresh(s)).settings)).toMatchObject({ start: PLAN.start, through: PLAN.start, doneAt: NOW.toISOString() });
    expect(await jobs()).toHaveLength(0);
  });

  it("waits an hour while the funnel re-read has a job, and goes ahead once it has none", async () => {
    const s = await source({ reread: { ...reread, doneAt: undefined } });
    const job = await prisma.job.create({ data: { type: DATA_SYNC_JOB, ...scope(), payload: {}, runAt: new Date(NOW.getTime() + 600_000), idempotencyKey: `${rereadPrefix(s.id)}run00001:x` } });
    await runHistory({ dataSourceId: s.id, ...scope() }, { jobId: "j", leasedBy: "w" });
    expect(meta.fetchAdWindow).not.toHaveBeenCalled();
    expect((await jobs())[0].runAt).toEqual(new Date(NOW.getTime() + 3_600_000));
    await prisma.job.update({ where: { id: job.id }, data: { status: "DEAD_LETTER" } });
    await runHistory({ dataSourceId: s.id, ...scope() }, { jobId: "k", leasedBy: "w" });
    expect(meta.fetchAdWindow).toHaveBeenCalledTimes(1);
  });

  it("a stopped window writes nothing and leaves the stamp; the sweep reads the same window again", async () => {
    const s = await source();
    for (const stop of ["rate_limited", "capped", "permission", "reconnect"] as const) {
      meta.fetchAdWindow.mockImplementationOnce(async (_t: string, _a: string, from: string) => ({ ...answer(from, addDays(from, 2)), stoppedReason: stop }));
      await runHistory({ dataSourceId: s.id, ...scope() }, { jobId: stop, leasedBy: "w" });
    }
    meta.fetchAdWindow.mockImplementationOnce(async () => ({ days: [], currency: null, timeZone: null, stoppedReason: "failed" }));
    await expect(runHistory({ dataSourceId: s.id, ...scope() }, { jobId: "f", leasedBy: "w" })).rejects.toThrow();
    // Its currency changed at Meta: nothing of it belongs with the stored days (the daily sync says so).
    meta.fetchAdWindow.mockImplementationOnce(async (_t: string, _a: string, from: string, to: string) => ({ ...answer(from, to), currency: "USD" }));
    await runHistory({ dataSourceId: s.id, ...scope() }, { jobId: "c", leasedBy: "w" });
    expect(await prisma.adDay.count()).toBe(0);
    expect(await jobs()).toHaveLength(0);
    // Not even Meta's account answered: that isn't counted against the week.
    expect(await fresh(s)).toEqual(s);
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn } })).status).toBe("ACTIVE");
    await enqueueDailyDataSyncs(NOW);
    expect(await jobs()).toHaveLength(1);
  });

  it("Meta nearly at its limit: the next window waits an hour; run twice, a job queues one and rewrites the same days", async () => {
    const s = await source();
    meta.fetchAdWindow.mockImplementation(async (_t: string, _a: string, from: string, to: string) => ({ ...answer(from, to), busy: true }));
    await Promise.all([1, 2].map(() => runHistory({ dataSourceId: s.id, ...scope() }, { jobId: "same", leasedBy: "w" })));
    expect((await jobs()).map((j) => j.runAt)).toEqual([new Date(NOW.getTime() + 3_600_000)]);
    expect(await prisma.adDay.count()).toBe(7);
    expect(historyOf((await fresh(s)).settings)).toEqual({ start: PLAN.start, through: "2026-12-08" });
  });
});

it("a gap refill keeps the plan's first day", async () => {
  const s = await source({}, { syncedThrough: at("2026-11-30") });
  await runDataSync({ dataSourceId: s.id, ...scope(), kind: "META_ADS", mode: "daily" }, { jobId: "d", leasedBy: "w" });
  const plan = ((await fresh(s)).settings as { backfill: unknown }).backfill;
  expect(plan).toEqual({ start: PLAN.start, end: "2026-12-20", days: 7 });
  const [job] = await prisma.job.findMany({ where: { idempotencyKey: { contains: ":backfill:gap:" } } });
  expect(job.payload).toMatchObject({ from: "2026-12-01", to: "2026-12-07", end: "2026-12-20" });
});

it("a campaign Meta's answer leaves out keeps the days held of it; one it gives is replaced", async () => {
  const s = await source();
  await prisma.adDay.createMany({ data: [row("2026-12-09", { spend: "77.00" }), row("2026-12-09", { campaignId: "gone", spend: "31.00" })] });
  const f = { workspaceId: ws, brandId: BRAND, accountId: "act_1", day: at("2026-12-09"), currency: "EUR", spend: "31.00", impressions: 1, clicks: 1, purchases: "0", purchaseValue: "0" };
  await prisma.adSetDay.createMany({ data: [{ ...f, campaignId: "gone", adSetId: "g1", adSetName: "G" }, { ...f, campaignId: "111", adSetId: "old", adSetName: "O" }] });
  await runHistory({ dataSourceId: s.id, ...scope() }, { jobId: "j", leasedBy: "w" });
  const on = { where: { day: at("2026-12-09") }, orderBy: { campaignId: "asc" as const } };
  expect((await prisma.adDay.findMany(on)).map((r) => [r.campaignId, r.spend.toFixed(2)])).toEqual([["111", "2.00"], ["gone", "31.00"]]);
  expect((await prisma.adSetDay.findMany(on)).map((r) => r.adSetId)).toEqual(["222", "g1"]);
});

describe("a week Meta always refuses", () => {
  const refused = { days: [], currency: "EUR", timeZone: "Europe/Paris", stoppedReason: "failed" as const };
  /** The daily sync, before the history's hour: it reads the same way, and worked that day. */
  const dailyOk = (s: DataSource) => prisma.dataSource.update({ where: { id: s.id }, data: { lastResult: { ...LAST, okAt: new Date(Date.now() - 5 * 3_600_000).toISOString() } } });
  /** One day's try and the queue's own second one. */
  const tryOn = async (s: DataSource, day: string, daily = true) => {
    vi.setSystemTime(new Date(`${day}T10:00:00Z`));
    if (daily) await dailyOk(s);
    await expect(runHistory({ dataSourceId: s.id, ...scope() }, { jobId: day, leasedBy: "w" })).rejects.toThrow();
    await expect(runHistory({ dataSourceId: s.id, ...scope() }, { jobId: day, leasedBy: "w" })).rejects.toThrow();
  };
  const sixDays = async (s: DataSource) => { for (let i = 0; i < 6; i++) await tryOn(s, addDays("2026-12-21", i)); vi.setSystemTime(new Date("2026-12-27T10:00:00Z")); await dailyOk(s); };
  const next = (s: DataSource) => runHistory({ dataSourceId: s.id, ...scope() }, { jobId: "last", leasedBy: "w" });

  it("older than the days held: skipped on its seventh day, said as missing, and the history goes on", async () => {
    const s = await source({ history: { start: PLAN.start, through: "2026-06-10" } });
    meta.fetchAdWindow.mockResolvedValue(refused);
    await sixDays(s);
    expect(historyOf((await fresh(s)).settings)).toMatchObject({ through: "2026-06-10" });
    await next(s);
    const week = { from: "2026-06-03", to: "2026-06-09" };
    expect(historyOf((await fresh(s)).settings)).toMatchObject({ through: "2026-06-03", skipped: [week] });
    expect(await jobs()).toHaveLength(1);
    meta.fetchAdWindow.mockImplementation(async (_t: string, _a: string, from: string, to: string) => answer(from, to));
    await next(s);
    expect(historyOf((await fresh(s)).settings)).toMatchObject({ through: "2026-05-27", skipped: [week] });
    const live = await liveAds(scope());
    expect((await syncedWindows(scope(), live)).META).toEqual({ from: "2026-05-27", through: "2026-12-20", skipped: [week] });
    const { currencies: [c] } = await adsDaysView(scope(), { from: "2026-06-01", to: "2026-06-05" }, live);
    expect(c.days.map((d) => d.state)).toEqual(["full", "full", "unsynced", "unsynced", "unsynced"]);
    // Neither side of a comparison may hold it.
    expect((await adsSummary(scope(), { from: "2026-06-10", to: "2026-06-12" }, { live })).previousCovered).toBe(false);
    expect((await adsSummary(scope(), { from: "2026-06-03", to: "2026-06-05" }, { live })).previousCovered).toBe(false);
    expect((await adsSummary(scope(), { from: "2026-06-13", to: "2026-06-15" }, { live })).previousCovered).toBe(true);
  });

  it("among the days held: they stay as they are, still covered, and it goes on below them", async () => {
    const s = await source({ history: { start: PLAN.start, through: "2026-06-28" } });
    await prisma.adDay.createMany({ data: [row("2026-06-25")] });
    meta.fetchAdWindow.mockResolvedValue(refused);
    await sixDays(s);
    await next(s);
    const h = historyOf((await fresh(s)).settings)!;
    // Only down to the first day held: the ones before it were never read, so they are asked for on their own.
    expect(h.through).toBe(PLAN.start);
    expect(h.skipped).toBeUndefined();
    expect((await prisma.adDay.findMany()).map((r) => r.spend.toFixed(2))).toEqual(["5.00"]);
  });

  it("a week that always answers 500 while the daily sync works is skipped in the end", async () => {
    const s = await source({ history: { start: PLAN.start, through: "2026-06-10" } });
    meta.fetchAdWindow.mockResolvedValue({ ...refused, problem: "provider-down" });
    await sixDays(s);
    await next(s);
    expect(historyOf((await fresh(s)).settings)).toMatchObject({ through: "2026-06-03", skipped: [{ from: "2026-06-03", to: "2026-06-09" }] });
  });

  it.each([
    ["an outage or a timeout", { problem: "provider-down" }],
    ["no data list, or rows in another currency", {}],
    ["Application limit reached", { problem: "provider-busy" }],
    ["App not active", { problem: "ours" }],
  ])("%s, the daily sync failing too: never skipped, and read once it is over", async (_what, why) => {
    const s = await source({ history: { start: PLAN.start, through: "2026-06-10" } });
    meta.fetchAdWindow.mockResolvedValue({ ...refused, ...why });
    for (let i = 0; i < 12; i++) await tryOn(s, addDays("2026-12-21", i), false);
    // The history's own failures are not the daily sync's: its last result stands.
    expect(quiet(await fresh(s))).toEqual(quiet(s));
    // The daily sync is back, the history's first try after it isn't yet.
    await tryOn(s, "2027-01-02");
    expect(historyOf((await fresh(s)).settings)).toMatchObject({ through: "2026-06-10" });
    meta.fetchAdWindow.mockImplementation(async (_t: string, _a: string, from: string, to: string) => answer(from, to));
    await next(s);
    const h = historyOf((await fresh(s)).settings)!;
    expect(h.through).toBe("2026-06-03");
    expect(h.skipped).toBeUndefined();
  });

  it.each(["provider-busy", "ours"])("%s never counts, even while the daily sync works", async (problem) => {
    const s = await source({ history: { start: PLAN.start, through: "2026-06-10" } });
    meta.fetchAdWindow.mockResolvedValue({ ...refused, problem });
    for (let i = 0; i < 9; i++) await tryOn(s, addDays("2026-12-21", i));
    expect(historyOf((await fresh(s)).settings)).toEqual({ start: PLAN.start, through: "2026-06-10" });
  });

  it("read in the end: the next week starts its own count", async () => {
    const s = await source({ history: { start: PLAN.start, through: "2026-06-10" } });
    meta.fetchAdWindow.mockResolvedValue(refused);
    await sixDays(s);
    meta.fetchAdWindow.mockImplementationOnce(async (_t: string, _a: string, from: string, to: string) => answer(from, to));
    await next(s);
    await expect(next(s)).rejects.toThrow();
    expect(historyOf((await fresh(s)).settings)).toMatchObject({ through: "2026-06-03", failed: { days: 1 } });
  });
});

describe("the account chosen again", () => {
  const plan = { start: "2026-07-01", end: "2026-12-27", days: 7 };
  const again = (settings: Record<string, unknown> = {}) => saveAdSource({ ...scope(), userId: "u1" }, { kind: "META_ADS", externalId: "act_1", connectionId: conn, label: "Acct", settings: { currency: "EUR", reportsIn: "Europe/Paris", backfill: plan, ...settings } });
  const history = { through: OLDEST, doneAt: "2026-12-20T00:00:00.000Z" };
  const off = { status: "OFF" as const };

  it("keeps what was read when the new first sync reaches back to it", async () => {
    const s = await source({ history }, off);
    await again();
    expect(historyOf((await fresh(s)).settings)).toEqual(history);
  });

  it("changed and changed back before its first window ends: what was read is kept, unless its first sync starts elsewhere", async () => {
    const s = await source({ history }, off);
    await again();
    expect((await fresh(s)).syncedThrough).toBeNull();
    await prisma.dataSource.update({ where: { id: s.id }, data: off });
    await again();
    expect(historyOf((await fresh(s)).settings)).toEqual(history);
    await prisma.dataSource.update({ where: { id: s.id }, data: off });
    await again({ backfill: { ...plan, start: "2026-07-02" } });
    expect(historyOf((await fresh(s)).settings)).toEqual({ through: "2026-07-02" });
  });

  it("reads it again when days in between are missing, or the currency is another", async () => {
    const s = await source({ history }, { ...off, syncedThrough: at("2026-06-29") });
    await again();
    expect(historyOf((await fresh(s)).settings)).toEqual({ through: plan.start });
    await prisma.dataSource.update({ where: { id: s.id }, data: { ...off, syncedThrough: at("2026-12-20"), settings: { currency: "EUR", reportsIn: "Europe/Paris", backfill: PLAN, history } } });
    await again({ currency: "USD" });
    expect(historyOf((await fresh(s)).settings)).toEqual({ through: plan.start });
  });

  it("chosen again after months off: the totals, tiles and campaigns leave out the old days, as the label says", async () => {
    await prisma.adDay.createMany({ data: [row("2026-01-10", { campaignId: "old", spend: "210.00" }), row("2026-08-10", { spend: "900.00" })] });
    const s = await source({}, { ...off, syncedThrough: at("2026-01-31") });
    await again({ backfill: PLAN });
    await prisma.dataSource.update({ where: { id: s.id }, data: { syncedThrough: at("2026-12-20") } });
    const live = await liveAds(scope());
    const year = { from: "2025-12-21", to: "2026-12-20" };
    expect((await syncedWindows(scope(), live)).META).toEqual({ from: PLAN.start, through: "2026-12-20" });
    for (const report of [false, true]) expect((await adsSummary(scope(), year, { live, report })).totals.map((t) => t.spend)).toEqual(["900.00"]);
    expect((await adsSummary(scope(), year, { live, report: true })).report!.counts.now.campaigns).toBe(1);
    expect((await adsCampaigns(scope(), year, live)).map((c) => c.campaignId)).toEqual(["111"]);
  });

  it("another account: the old one's waiting history jobs go, the new one starts its own", async () => {
    await source();
    await enqueueDailyDataSyncs(NOW);
    expect(await jobs()).toHaveLength(1);
    const id = await saveAdSource({ ...scope(), userId: "u1" }, { kind: "META_ADS", externalId: "act_2", connectionId: conn, label: "B", settings: { currency: "EUR", reportsIn: "Europe/Paris", backfill: plan } });
    expect(await jobs()).toHaveLength(0);
    expect(historyOf((await prisma.dataSource.findUniqueOrThrow({ where: { id } })).settings)).toEqual({ through: plan.start });
  });
});
