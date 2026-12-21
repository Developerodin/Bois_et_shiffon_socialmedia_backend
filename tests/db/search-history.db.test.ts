import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SearchDayResult, SearchWindow } from "@/server/data/search-console";

const google = vi.hoisted(() => ({
  /** The first day Google has data for (null: none). */
  first: null as string | null,
  /** Stops the read before this day (walking newest first). */
  stopAt: null as null | { day: string; reason: string },
  windows: [] as { from: string; to: string; queriesFrom?: string; queriesOnly?: boolean }[],
  probes: 0,
  probeStop: null as string | null,
}));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));
vi.mock("@/server/services/connections", async (orig) => ({ ...(await orig<object>()), accessToken: vi.fn(async () => "tok"), renewed: vi.fn(async () => "tok") }));
vi.mock("@/server/data/search-console", async (orig) => {
  const real = await orig<typeof import("@/server/data/search-console")>();
  return {
    ...real,
    listSites: vi.fn(async () => [SITE, OTHER].map((siteUrl) => ({ siteUrl, permissionLevel: "siteOwner" }))),
    firstSearchDay: vi.fn(async (_t: string, _s: string, r: { from: string; to: string }) => {
      google.probes++;
      if (google.probeStop) throw new real.SearchConsoleError(google.probeStop as "permission");
      const first = google.first && google.first > r.from ? google.first : google.first && r.from;
      return first && first <= r.to ? first : null;
    }),
    fetchSearchWindow: vi.fn(async (_t: string, _s: string, from: string, to: string, history?: { queriesFrom: string; queriesOnly?: boolean }): Promise<SearchWindow> => {
      google.windows.push({ from, to, queriesFrom: history?.queriesFrom, ...(history?.queriesOnly && { queriesOnly: true }) });
      const days: SearchDayResult[] = daysOf(from, to).map((d) => {
        const m = { clicks: 7, impressions: 70, positionSum: 140 };
        const asked = !history || d >= history.queriesFrom;
        return { day: d, site: m, pages: [{ page: `${SITE}x`, ...m }], skippedPages: 0, complete: !google.stopAt || d > google.stopAt.day, queries: asked ? [{ query: "oak", page: "", ...m }] : [], queryPages: [], skippedQueries: 0, queriesComplete: asked };
      });
      return { days, ...(google.stopAt && google.stopAt.day >= from && { stoppedReason: google.stopAt.reason as "failed" }) };
    }),
  };
});

import type { DataSource, Job, Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { runHistory } from "@/server/data/history";
import { searchPages, searchQueries, siteDataFrom, searchSummary } from "@/server/data/search-read";
import { chooseSearchSite } from "@/server/data/search-sync";
import { addDays, DATA_HISTORY_JOB, DATA_SYNC_JOB, enqueueDailyDataSyncs, requestSourceSync, runDataSync } from "@/server/data/sources";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";

/** The quiet read of the days Google keeps before the first 90 (server/data/search-history.ts) against Postgres. Google is faked. */
const SITE = "https://a.test/";
const OTHER = "https://b.test/";
const BRAND = "sh-a";
const NOW = new Date("2026-12-21T10:00:00Z"); // 02:00 on 21 Dec in Google's zone
const THROUGH = "2026-12-20";
const START = "2026-09-22"; // 90 days
let ws: string;
let userId: string;
let conn: string;
const scope = () => ({ workspaceId: ws, brandId: BRAND });
function daysOf(from: string, to: string) {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}
const at = (d: string) => new Date(`${d}T00:00:00Z`);
const ymd = (d: Date) => d.toISOString().slice(0, 10);

async function store(from: string, to: string, opts: { queries?: boolean; siteUrl?: string; clicks?: number } = {}) {
  const base = { workspaceId: ws, brandId: BRAND, siteUrl: opts.siteUrl ?? SITE, clicks: opts.clicks ?? 1, impressions: 10, positionSum: 20, page: "" };
  await prisma.searchDay.createMany({ data: daysOf(from, to).map((d) => ({ ...base, dimension: "SITE" as const, day: at(d) })) });
  if (opts.queries !== false) await prisma.searchQueryDay.createMany({ data: daysOf(from, to).map((d) => ({ ...base, dimension: "QUERY" as const, query: "q", day: at(d) })) });
}
const LAST = { at: "2026-12-21T05:00:00.000Z", startedAt: null, okAt: "2026-12-21T05:00:00.000Z", reason: null, count: 3, error: null };
const source = (over: Partial<Prisma.DataSourceUncheckedCreateInput> = {}) =>
  prisma.dataSource.create({
    data: { ...scope(), kind: "SEARCH_CONSOLE", externalId: SITE, connectionId: conn, syncedThrough: at(THROUGH), lastResult: LAST, settings: { reportsIn: "America/Los_Angeles", declinesSeenFor: SITE, backfill: { start: START, end: THROUGH, days: 30 } }, ...over },
  });
const reload = (s: DataSource) => prisma.dataSource.findUniqueOrThrow({ where: { id: s.id } });
const historyOf = async (s: DataSource) => ((await reload(s)).settings as { history?: { through?: string; doneAt?: string } }).history;
const pending = () => prisma.job.findMany({ where: { type: DATA_HISTORY_JOB, status: "PENDING" }, orderBy: { runAt: "asc" } });
const siteDays = async () => (await prisma.searchDay.findMany({ where: { brandId: BRAND, siteUrl: SITE, dimension: "SITE" }, orderBy: { day: "asc" } })).map((r) => ymd(r.day));
const run = async (job: Job) => {
  await runHistory(job.payload, { jobId: job.id, leasedBy: "w" });
  await prisma.job.update({ where: { id: job.id }, data: { status: "COMPLETED" } });
};
/** Queues it through the sweep and hands back the job. */
const started = async () => {
  await enqueueDailyDataSyncs(new Date());
  await prisma.job.deleteMany({ where: { type: DATA_SYNC_JOB } });
  const [job] = await pending();
  return job;
};
const runAll = async () => {
  for (let i = 0; i < 100; i++) {
    const [job] = await pending();
    if (!job) return i;
    await run(job);
  }
  throw new Error("never ended");
};
async function expectQuiet(before: DataSource) {
  const quiet = (s: DataSource) => ({ status: s.status, lastResult: s.lastResult, syncedThrough: s.syncedThrough, updatedAt: s.updatedAt, connectionId: s.connectionId });
  expect(quiet(await reload(before))).toEqual(quiet(before));
}

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-search-history" } })).id;
  userId = (await prisma.user.create({ data: { email: "u@search-history.test", name: "u" } })).id;
  await prisma.brand.create({ data: { id: BRAND, workspaceId: ws, slug: BRAND, displayName: BRAND } });
});
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.mocked(accessToken).mockResolvedValue("tok");
  Object.assign(google, { first: "2020-01-01", stopAt: null, windows: [], probes: 0, probeStop: null });
  for (const t of [prisma.searchDay, prisma.searchQueryDay, prisma.job, prisma.dataSource, prisma.integrationConnection, prisma.rateLimitBucket]) await (t as typeof prisma.job).deleteMany({});
  conn = (await prisma.integrationConnection.create({ data: { ...scope(), provider: "GOOGLE", externalAccountId: "g", displayName: "G", scopes: [], status: "ACTIVE", credentialKeyVersion: 1, connectedByUserId: userId, encryptedCredentials: "x" } })).id;
});
afterEach(() => {
  warn.mockRestore();
  vi.useRealTimers();
});

describe("the sweep", () => {
  it("queues it once for a site whose first 90 days are in, after the daily runs; not before, and not for one that is done", async () => {
    const s = await source();
    await enqueueDailyDataSyncs(NOW);
    await enqueueDailyDataSyncs(NOW);
    const jobs = await pending();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].runAt.getTime()).toBeGreaterThanOrEqual(NOW.getTime() + 2 * 3_600_000);
    await prisma.job.deleteMany({});
    await prisma.dataSource.update({ where: { id: s.id }, data: { syncedThrough: at("2026-11-01") } });
    await enqueueDailyDataSyncs(NOW);
    expect(await pending()).toHaveLength(0);
    await prisma.dataSource.update({ where: { id: s.id }, data: { syncedThrough: at(THROUGH), settings: { ...(s.settings as object), history: { doneAt: "x" } } } });
    await enqueueDailyDataSyncs(NOW);
    expect(await pending()).toHaveLength(0);
  });
});

describe("the read", () => {
  it("goes newest to oldest, a week at a time and spaced out, and leaves the source's sync state alone", async () => {
    const s = await source();
    await store(START, THROUGH);
    await run(await started());
    expect(google.windows).toEqual([{ from: "2026-09-15", to: "2026-09-21", queriesFrom: "2025-11-17" }]);
    expect((await siteDays())[0]).toBe("2026-09-15");
    expect(await historyOf(s)).toEqual({ through: "2026-09-15" });
    const [next] = await pending();
    expect(next.runAt.getTime()).toBe(NOW.getTime() + 10 * 60_000);
    await run(next);
    expect(google.windows[1]).toMatchObject({ from: "2026-09-08", to: "2026-09-14" });
    await expectQuiet(s);
    expect((await reload(s)).settings).toMatchObject({ declinesSeenFor: SITE, backfill: { start: START } });
  });

  it("ends 16 months back with every day there, no queries past their 400 days, and never starts again", async () => {
    const s = await source();
    await store(START, THROUGH);
    await started();
    const jobs = await runAll();
    expect(await siteDays()).toEqual(daysOf("2025-08-21", THROUGH));
    expect(jobs).toBe(58); // 397 days, a week each, and the one that finds nothing left
    const queries = await prisma.searchQueryDay.findFirst({ where: { brandId: BRAND }, orderBy: { day: "asc" } });
    expect(ymd(queries!.day)).toBe("2025-11-17");
    expect((await historyOf(s))!.doneAt).toBeTruthy();
    await prisma.job.deleteMany({});
    await enqueueDailyDataSyncs(new Date("2026-12-22T10:00:00Z"));
    expect(await pending()).toHaveLength(0);
    await expectQuiet(s);
  }, 60_000);

  it("a young site: stops at Google's first day and is finished", async () => {
    google.first = "2026-09-18";
    const s = await source();
    await store(START, THROUGH);
    await started();
    expect(await runAll()).toBe(2);
    expect((await siteDays())[0]).toBe("2026-09-18");
    expect((await historyOf(s))!.doneAt).toBeTruthy();
    expect(await searchSummary(scope(), { from: "2026-01-01", to: THROUGH }, { manage: false })).toMatchObject({ dataFrom: "2026-09-18", historyRead: true });
  });

  it("fills the queries of days stored before queries were read, once each", async () => {
    google.first = START;
    await source();
    await store(START, "2026-10-01", { queries: false });
    const before = await prisma.searchDay.findMany({ orderBy: { id: "asc" } });
    await store("2026-10-02", THROUGH);
    await started();
    await runAll();
    expect(google.windows.map((w) => [w.from, w.to])).toEqual([["2026-09-25", "2026-10-01"], [START, "2026-09-24"]]);
    expect(google.windows.every((w) => w.queriesOnly)).toBe(true);
    // The site and page rows of those days are the very same ones.
    expect(await prisma.searchDay.findMany({ where: { day: { lt: at("2026-10-02") } }, orderBy: { id: "asc" } })).toEqual(before);
    expect(await prisma.searchQueryDay.count({ where: { day: { lt: at("2026-10-02") } } })).toBe(10);
  });
});

describe("stops", () => {
  it.each([["rate_limited", "at the next sweep, so the daily sync gets the quota"], ["capped", "in an hour"]])("%s: keeps the newest days read, writes none past the gap, and goes on from there %s", async (reason) => {
    const s = await source();
    await store(START, THROUGH);
    google.stopAt = { day: "2026-09-18", reason };
    await run(await started());
    expect((await siteDays())[0]).toBe("2026-09-19");
    if (reason === "rate_limited") {
      expect(await pending()).toHaveLength(0);
      await enqueueDailyDataSyncs(new Date("2026-12-22T10:00:00Z"));
    }
    const [next] = await pending();
    if (reason === "capped") expect(next.runAt.getTime()).toBe(NOW.getTime() + 60 * 60_000);
    google.stopAt = null;
    await run(next);
    expect(google.windows[1]).toMatchObject({ from: "2026-09-12", to: "2026-09-18" });
    await expectQuiet(s);
  });

  it("limited before a single day: leaves it to the next day's sweep, so the daily sync gets the quota", async () => {
    const s = await source();
    await store(START, THROUGH);
    google.probeStop = "rate_limited";
    await run(await started());
    expect(await pending()).toHaveLength(0);
    google.probeStop = null;
    await enqueueDailyDataSyncs(new Date("2026-12-22T10:00:00Z"));
    expect(await pending()).toHaveLength(1);
    await expectQuiet(s);
  });

  it("a failed read is thrown (the queue retries), with the days before it kept", async () => {
    await source();
    await store(START, THROUGH);
    google.stopAt = { day: "2026-09-18", reason: "failed" };
    const job = await started();
    await expect(run(job)).rejects.toThrow();
    google.stopAt = null;
    await run(job);
    expect(google.windows[1]).toMatchObject({ from: "2026-09-12", to: "2026-09-18" });
  });

  it("a revoked login, a refused one or a lost permission: stops quietly, and goes on after reconnecting", async () => {
    const s = await source();
    await store(START, THROUGH);
    const job = await started();
    await prisma.integrationConnection.update({ where: { id: conn }, data: { status: "REVOKED" } });
    await run(job);
    await prisma.integrationConnection.update({ where: { id: conn }, data: { status: "ACTIVE" } });
    vi.mocked(accessToken).mockRejectedValueOnce(new ReconnectNeeded("x"));
    await run(job);
    google.probeStop = "permission";
    await run(job);
    google.probeStop = null;
    expect(google.windows).toHaveLength(0);
    expect(await pending()).toHaveLength(0);
    await expectQuiet(s);
    await prisma.job.deleteMany({});
    await run(await started());
    expect(google.windows).toHaveLength(1);
  });
});

describe("beside other work", () => {
  it("never holds back Sync now or a daily run, and waits while a sync is due", async () => {
    const s = await source({ lastResult: undefined });
    await store(START, THROUGH);
    const job = await started();
    await prisma.job.update({ where: { id: job.id }, data: { status: "RUNNING", leasedUntil: new Date(NOW.getTime() + 60_000) } });
    expect(await requestSourceSync({ ...scope(), userId }, "SEARCH_CONSOLE")).toMatchObject({ queued: true });
    const manual = await prisma.job.findFirstOrThrow({ where: { type: DATA_SYNC_JOB } });
    await prisma.job.update({ where: { id: manual.id }, data: { runAt: NOW } }); // the database gave it the real time
    await runHistory(job.payload, { jobId: job.id, leasedBy: "w" });
    expect(google.windows).toHaveLength(0); // the manual run is due: history steps aside
    expect(await pending()).toHaveLength(1);
    await runDataSync(manual.payload, { jobId: manual.id, leasedBy: "w" });
    expect(google.windows).toEqual([{ from: "2026-12-18", to: THROUGH, queriesFrom: undefined }]); // ran at once
    expect((await reload(s)).lastResult).toMatchObject({ reason: null });
  });

  it("the same job twice, also at once: one row per day, one job after it", async () => {
    await source();
    await store(START, THROUGH);
    const job = await started();
    const lease = { jobId: job.id, leasedBy: "w" };
    await Promise.allSettled([runHistory(job.payload, lease), runHistory(job.payload, lease)]);
    const days = await siteDays();
    expect(new Set(days).size).toBe(days.length);
    expect(days).toEqual(daysOf(days[0], THROUGH));
    expect(await prisma.job.count({ where: { type: DATA_HISTORY_JOB, id: { not: job.id } } })).toBe(1);
  });
});

describe("changing the site", () => {
  const choose = (siteUrl: string) => chooseSearchSite({ ...scope(), userId }, { connectionId: conn, siteUrl }, NOW);

  it("another site: the old one's pending history is dropped, and a run already going writes nothing more", async () => {
    await source();
    await store(START, THROUGH);
    const job = await started();
    await choose(OTHER);
    expect(await pending()).toHaveLength(0);
    await runHistory(job.payload, { jobId: job.id, leasedBy: "w" });
    expect(google.windows).toHaveLength(0);
  });

  it("back to a site read before: only the days missing since are read, and until then nothing claims to be complete", async () => {
    const s = await source({ status: "OFF", settings: { history: { through: "2025-08-21", doneAt: "x" } } });
    await store("2025-08-21", "2026-09-10", { clicks: 5 });
    google.first = "2025-08-21";
    await choose(SITE);
    await store(START, THROUGH);
    await prisma.dataSource.update({ where: { id: s.id }, data: { syncedThrough: at(THROUGH) } });
    await prisma.job.deleteMany({});
    expect(await siteDataFrom(scope(), SITE)).toBe(START);
    const year = { from: "2025-12-21", to: THROUGH };
    // The lists add up the same days as the totals.
    await prisma.searchDay.createMany({ data: ["2026-09-10", START].map((d) => ({ workspaceId: ws, brandId: BRAND, siteUrl: SITE, dimension: "PAGE" as const, page: `${SITE}x`, day: at(d), clicks: 3, impressions: 10, positionSum: 20 })) });
    expect((await searchPages(scope(), year, { sort: "clicks", offset: 0 })).pages.map((p) => p.clicks)).toEqual([3]);
    const terms = await searchQueries(scope(), year, { sort: "clicks", offset: 0 });
    expect([terms.since, terms.queries.map((q) => q.clicks), terms.coverage.clicks]).toEqual([START, [90], 1]);
    expect(await searchSummary(scope(), year, { manage: false })).toMatchObject({ dataFrom: START, historyRead: false, totals: { clicks: 90 } });
    await started();
    await runAll();
    expect(google.windows.map((w) => [w.from, w.to])).toEqual([["2026-09-15", "2026-09-21"], ["2026-09-11", "2026-09-14"]]);
    expect(await siteDataFrom(scope(), SITE)).toBe("2025-08-21");
  });
});
