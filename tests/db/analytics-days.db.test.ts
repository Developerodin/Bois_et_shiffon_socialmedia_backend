import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const google = vi.hoisted(() => ({
  ranges: [] as { from: string; to: string }[],
  /** What a read of this range does instead of answering: a stop, or "cut". */
  stop: (() => null) as (r: { from: string; to: string }) => string | null,
  pages: (): [string, number, number][] => [["https://a.test/x", 1, 12]],
  impressions: 10,
  live: null as null | (() => Promise<unknown>),
  lives: 0,
}));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));
vi.mock("@/server/services/connections", async (orig) => ({ ...(await orig<object>()), accessToken: vi.fn(async () => "tok") }));
vi.mock("@/server/data/search-console", async (orig) => {
  const real = await orig<typeof import("@/server/data/search-console")>();
  return {
    ...real,
    fetchSearchAi: vi.fn(async () => { google.lives++; return google.live!(); }),
    fetchSearchAiDays: vi.fn(async (_t: string, _s: string, r: { from: string; to: string }) => {
      google.ranges.push(r);
      const stop = google.stop(r);
      if (stop === "refused") throw new real.SearchConsoleError("failed", undefined, true);
      if (stop && stop !== "cut") throw new real.SearchConsoleError(stop as "failed");
      const n = google.impressions;
      return { cut: stop === "cut", days: daysOf(r.from, r.to).map((day) => ({ day, data: { total: { web: [n ? 1 : 0, n], webMultimodal: [0, 2] }, devices: [["MOBILE", 1, n]], countries: [["fra", 1, n]], pages: google.pages() } })) };
    }),
  };
});

import { spawnSync } from "node:child_process";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { ANALYTICS_DAYS_JOB, deleteSearchDays, enqueueSearchAiDays, runAnalyticsDays, savedSearchAi } from "@/server/data/analytics-days";
import { SearchConsoleError, type SearchWindow } from "@/server/data/search-console";
import * as client from "@/server/data/search-console";
import "@/server/data/search-sync"; // registers the SEARCH_CONSOLE sync
import { addDays, DATA_SYNC_JOB, runDataSync } from "@/server/data/sources";
import { claimNextJob } from "@/server/jobs/queue";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";
import { searchAi } from "@/server/services/search-sources";

/** The saved days of Google's AI results (server/data/analytics-days.ts) and the report made of them, against Postgres. Google is faked. */
const SITE = "https://a.test/";
const BRAND = "ad-a";
const OTHER = "ad-b";
const NOW = new Date("2026-12-21T10:00:00Z");
const THROUGH = "2026-12-20";
let ws: string;
let ws2: string;
let userId: string;
let conn: string;
let sourceId: string;
const scope = () => ({ workspaceId: ws, brandId: BRAND });
function daysOf(from: string, to: string) {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}
const at = (d: string) => new Date(`${d}T00:00:00Z`);
const sites = (from: string, to: string, over: Partial<Prisma.SearchDayCreateManyInput> = {}) =>
  prisma.searchDay.createMany({ data: daysOf(from, to).map((d) => ({ ...scope(), siteUrl: SITE, dimension: "SITE" as const, page: "", clicks: 20, impressions: 100, positionSum: 1, day: at(d), ...over })) });
const save = (from: string, to: string, over: Partial<Prisma.AnalyticsDayCreateManyInput> = {}) =>
  prisma.analyticsDay.createMany({ data: daysOf(from, to).map((d) => ({ ...scope(), source: "search-ai", accountId: SITE, day: at(d), readAt: at(addDays(d, 8)), data: { total: { web: [2, 50] }, devices: [], countries: [], pages: [] }, ...over })) });
const held = async () => (await prisma.analyticsDay.findMany({ where: { brandId: BRAND }, orderBy: { day: "asc" } })).map((r) => r.day.toISOString().slice(0, 10));
const pending = () => prisma.job.findMany({ where: { type: ANALYTICS_DAYS_JOB, status: "PENDING" }, orderBy: { runAt: "asc" } });
const started = () => prisma.dataSource.findUniqueOrThrow({ where: { id: sourceId } }).then(enqueueSearchAiDays);
/** Runs the queued job and those it queues; how many ran. */
const runAll = async () => {
  for (let i = 0; i < 100; i++) {
    const [job] = await pending();
    if (!job) return i;
    await runAnalyticsDays(job.payload, { jobId: job.id, leasedBy: "w" });
    await prisma.job.update({ where: { id: job.id }, data: { status: "COMPLETED" } });
  }
  throw new Error("never ended");
};
/** The same on a later day, after that day's sync. */
const onDay = async (day: string) => {
  vi.setSystemTime(new Date(`${day}T10:00:00Z`));
  const through = addDays(day, -1);
  const last = (await prisma.searchDay.findFirstOrThrow({ where: { brandId: BRAND }, orderBy: { day: "desc" } })).day.toISOString().slice(0, 10);
  if (last < through) await sites(addDays(last, 1), through);
  await prisma.dataSource.update({ where: { id: sourceId }, data: { syncedThrough: at(through) } });
  google.ranges = [];
  await started();
  return runAll();
};

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-analytics-days" } })).id;
  ws2 = (await prisma.workspace.create({ data: { name: "W2", slug: "w-analytics-days-2" } })).id;
  userId = (await prisma.user.create({ data: { email: "u@analytics-days.test", name: "u" } })).id;
  await prisma.brand.create({ data: { id: BRAND, workspaceId: ws, slug: BRAND, displayName: BRAND } });
  await prisma.brand.create({ data: { id: OTHER, workspaceId: ws2, slug: OTHER, displayName: OTHER } });
});
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(accessToken).mockReset().mockResolvedValue("tok");
  Object.assign(google, { ranges: [], stop: () => null, pages: () => [["https://a.test/x", 1, 12]], impressions: 10, lives: 0, live: async () => { throw new SearchConsoleError("failed", "provider-down"); } });
  for (const t of [prisma.analyticsDay, prisma.searchDay, prisma.searchQueryDay, prisma.job, prisma.dataSource, prisma.integrationConnection, prisma.rateLimitBucket, prisma.transientEntry]) await (t as typeof prisma.job).deleteMany({});
  await prisma.brand.update({ where: { id: BRAND }, data: { status: "ACTIVE" } });
  conn = (await prisma.integrationConnection.create({ data: { ...scope(), provider: "GOOGLE", externalAccountId: "g", displayName: "G", scopes: [], status: "ACTIVE", credentialKeyVersion: 1, connectedByUserId: userId, encryptedCredentials: "x" } })).id;
  sourceId = (await prisma.dataSource.create({ data: { ...scope(), kind: "SEARCH_CONSOLE", externalId: SITE, connectionId: conn, syncedThrough: at(THROUGH), settings: {} } })).id;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("saving the days", () => {
  it("fills them newest first, 7 a job, 10 minutes apart, back to Google's first AI day; the same day again reads nothing", async () => {
    await sites("2026-05-10", THROUGH);
    await started();
    expect(await runAll()).toBe(31);
    expect(google.ranges[0]).toEqual({ from: "2026-12-14", to: THROUGH });
    expect(await held()).toEqual(daysOf("2026-05-18", THROUGH));
    const jobs = await prisma.job.findMany({ where: { type: ANALYTICS_DAYS_JOB }, orderBy: { runAt: "asc" } });
    expect(jobs[1].runAt.getTime() - NOW.getTime()).toBe(10 * 60_000);
    const [last] = jobs;
    await runAnalyticsDays(last.payload, { jobId: "again", leasedBy: "w" });
    expect(google.ranges).toHaveLength(31);
  });

  it("only days the search sync holds, none it is still to read", async () => {
    await sites("2026-12-01", "2026-12-03");
    await sites("2026-12-10", "2026-12-25");
    await started();
    await runAll();
    expect(await held()).toEqual([...daysOf("2026-12-01", "2026-12-03"), ...daysOf("2026-12-10", THROUGH)]);
  });

  it("reads the last 7 days again every day, in one window", async () => {
    await sites("2026-12-01", THROUGH);
    await started();
    await runAll();
    google.impressions = 99;
    expect(await onDay("2026-12-22")).toBe(1);
    expect(google.ranges).toEqual([{ from: "2026-12-15", to: "2026-12-21" }]);
    expect((await prisma.analyticsDay.findFirstOrThrow({ where: { day: at("2026-12-20") } })).data).toMatchObject({ total: { web: [1, 99] } });
  });

  it("a day read early, then a long gap, is read once more and never again", async () => {
    await sites("2026-11-10", "2026-12-20");
    await save("2026-11-10", "2026-11-17");
    await save("2026-11-18", "2026-11-19", { readAt: new Date("2026-11-20T05:00:00Z") });
    await started();
    await runAll();
    const read = google.ranges.flatMap((r) => daysOf(r.from, r.to));
    expect(read).toEqual(expect.arrayContaining(["2026-11-18", "2026-11-19"]));
    expect(read).not.toContain("2026-11-17");
    await onDay("2026-12-22");
    expect(google.ranges).toHaveLength(1);
  });

  it("a day that always fails is left and the older ones go on; the next day tries it again", async () => {
    await sites("2026-12-01", THROUGH);
    google.stop = (r) => (r.from <= "2026-12-16" && r.to >= "2026-12-16" ? "failed" : null);
    await started();
    await runAll();
    expect(await held()).toEqual(daysOf("2026-12-01", THROUGH).filter((d) => d !== "2026-12-16"));
    expect(google.ranges.filter((r) => r.from === "2026-12-14" && r.to === THROUGH)).toHaveLength(3);
    expect(await prisma.job.count({ where: { status: "DEAD_LETTER" } })).toBe(0);
    google.stop = () => null;
    await onDay("2026-12-22");
    expect(await held()).toEqual(daysOf("2026-12-01", "2026-12-21"));
  });

  it("stops until the next day when Google fails two weeks of days in a row", async () => {
    await sites("2026-09-01", THROUGH);
    google.stop = () => "failed";
    await started();
    expect(await runAll()).toBe(8); // two windows: 3 tries, then their days
    expect(await held()).toEqual([]);
  });

  it("a cut answer is read again day by day, and a single day that is cut is kept", async () => {
    await sites("2026-12-14", THROUGH);
    google.stop = () => "cut";
    await started();
    expect(await runAll()).toBe(1);
    expect(google.ranges).toHaveLength(8);
    expect(await held()).toEqual(daysOf("2026-12-14", THROUGH));
  });

  it.each(["rate_limited", "permission", "reconnect", "refused"])("ends quietly on %s, with nothing written or queued", async (stop) => {
    await sites("2026-12-01", THROUGH);
    google.stop = () => stop;
    await started();
    expect(await runAll()).toBe(1);
    expect(await held()).toEqual([]);
  });

  it("a refused login isn't an error of the job", async () => {
    await sites("2026-12-01", THROUGH);
    vi.mocked(accessToken).mockRejectedValue(new ReconnectNeeded("no"));
    await started();
    expect(await runAll()).toBe(1);
    expect(google.ranges).toEqual([]);
  });

  it("queues one read a day and none beside one going; lets a sync go first; leaves an archived business alone", async () => {
    await sites("2026-12-01", THROUGH);
    await started();
    vi.setSystemTime(new Date("2026-12-22T01:00:00Z"));
    await started();
    expect(await pending()).toHaveLength(1);
    const sync = await prisma.job.create({ data: { type: DATA_SYNC_JOB, brandId: BRAND, payload: {}, runAt: NOW } });
    const [job] = await pending();
    await runAnalyticsDays(job.payload, { jobId: job.id, leasedBy: "w" });
    expect(google.ranges).toEqual([]);
    expect(await pending()).toHaveLength(2);
    await prisma.job.delete({ where: { id: sync.id } });
    await prisma.brand.update({ where: { id: BRAND }, data: { status: "ARCHIVED" } });
    await runAll();
    expect(google.ranges).toEqual([]);
  });

  it("takes the one runner of the older days", async () => {
    await prisma.job.create({ data: { type: "data.history", payload: {}, status: "RUNNING", leasedUntil: new Date(Date.now() + 3_600_000 * 24 * 3650) } });
    await started();
    await prisma.job.updateMany({ where: { type: ANALYTICS_DAYS_JOB }, data: { runAt: new Date(0) } });
    expect(await claimNextJob("w")).toBeNull();
  });

  it("the site's daily sync queues it", async () => {
    const window: SearchWindow = { days: daysOf("2026-12-18", THROUGH).map((day) => ({ day, site: { clicks: 1, impressions: 1, positionSum: 1 }, pages: [], skippedPages: 0, complete: true, queries: [], queryPages: [], skippedQueries: 0, queriesComplete: true })) };
    vi.spyOn(client, "fetchSearchWindow").mockResolvedValue(window);
    await runDataSync({ dataSourceId: sourceId, ...scope(), kind: "SEARCH_CONSOLE", mode: "daily" }, { jobId: "s", leasedBy: "w" });
    expect(await pending()).toHaveLength(1);
  });

  it("keeps no order, account or gift card address and no e-mail, and adds up pages that become one", async () => {
    await sites(THROUGH, THROUGH);
    google.pages = () => [["https://a.test/account/orders/1", 1, 10], ["https://a.test/fr/orders/abc?key=1", 1, 5], ["https://a.test/fr/orders/def", 2, 6], ["https://a.test/gift_cards/1/x", 0, 1], ["https://a.test/cart/c/x?key=y", 0, 1], ["https://a.test/?e=me%40x.fr", 1, 1], ["https://a.test/p?a=b", 3, 7], [`https://a.test/${"x".repeat(1000)}`, 1, 1]];
    await started();
    await runAll();
    expect((await prisma.analyticsDay.findFirstOrThrow()).data).toMatchObject({ pages: [["https://a.test/account/…", 1, 10], ["https://a.test/fr/orders/…", 3, 11], ["https://a.test/gift_cards/…", 0, 1], ["https://a.test/cart/c/…", 0, 1], ["https://a.test/p?a=b", 3, 7]] });
  });
});

describe("the report from the saved days", () => {
  const range = { from: "2026-12-01", to: "2026-12-10" };
  it("adds up what the days hold, as the live one does", async () => {
    await sites("2026-12-01", "2026-12-02");
    await save("2026-12-01", "2026-12-01", { data: { total: { web: [2, 50], webMultimodal: [1, 9] }, devices: [["MOBILE", 2, 50]], countries: [["fra", 2, 40], ["zzz", 0, 10]], pages: [["p1", 2, 30], ["p2", 0, 40]] } });
    await save("2026-12-02", "2026-12-02", { data: { total: { web: [3, 150] }, devices: [["MOBILE", 3, 150]], countries: [["fra", 3, 150]], pages: [["p1", 3, 60]] } });
    expect(await savedSearchAi(scope(), SITE, range)).toEqual({
      from: "2026-12-01", to: "2026-12-02", totals: { clicks: 5, impressions: 200, ctr: 0.025 }, previous: null, previousRange: { from: "2026-11-29", to: "2026-11-30" }, allClicks: 40,
      days: [{ day: "2026-12-01", clicks: 2, impressions: 50, ctr: 0.04 }, { day: "2026-12-02", clicks: 3, impressions: 150, ctr: 0.02 }],
      pages: [{ name: "p1", clicks: 5, impressions: 90, ctr: 5 / 90 }, { name: "p2", clicks: 0, impressions: 40, ctr: 0 }],
      countries: [{ name: "FR", clicks: 5, impressions: 190, ctr: 5 / 190 }, { name: "ZZZ", clicks: 0, impressions: 10, ctr: 0 }],
      devices: [{ name: "MOBILE", clicks: 5, impressions: 200, ctr: 0.025 }],
      places: [{ name: "web", clicks: 5, impressions: 200, ctr: 0.025 }, { name: "webMultimodal", clicks: 1, impressions: 9, ctr: 1 / 9 }],
    });
  });

  it("ends on the last day Google had reported and starts after a hole, but a hole outside the days asked for costs nothing", async () => {
    const nothing = { total: { web: [0, 0] }, devices: [], countries: [], pages: [] };
    await save("2026-11-01", "2026-11-20");
    await save("2026-12-04", "2026-12-06");
    await save("2026-12-07", "2026-12-07", { data: nothing });
    await save("2026-12-08", "2026-12-09", { data: nothing, readAt: new Date("2026-12-10T05:00:00Z") });
    expect(await savedSearchAi(scope(), SITE, { from: "2026-11-15", to: "2026-12-10" })).toMatchObject({ from: "2026-12-04", to: "2026-12-07", totals: { clicks: 6 } });
    expect(await savedSearchAi(scope(), SITE, { from: "2026-11-05", to: "2026-11-15" })).toMatchObject({ from: "2026-11-05", to: "2026-11-15" });
    expect(await savedSearchAi(scope(), SITE, { from: "2026-11-22", to: "2026-11-30" })).toBeNull();
  });

  it("ends before the days Google was still counting when they were read, however long ago that was", async () => {
    await save("2026-12-10", "2026-12-16");
    await save("2026-12-17", "2026-12-20", { readAt: new Date("2026-12-21T05:00:00Z"), data: { total: { web: [1, 5] }, devices: [], countries: [], pages: [] } });
    // The 18th is three days old at that read, the 19th and 20th aren't.
    expect(await savedSearchAi(scope(), SITE, { from: "2026-12-10", to: "2026-12-20" })).toMatchObject({ from: "2026-12-10", to: "2026-12-18" });
    expect(await savedSearchAi(scope(), SITE, { from: "2026-12-19", to: "2026-12-20" })).toBeNull();
    // Three days old, but with nothing in it: Google may not have reported it yet.
    await prisma.analyticsDay.update({ where: { brandId_source_accountId_day: { brandId: BRAND, source: "search-ai", accountId: SITE, day: at("2026-12-18") } }, data: { data: { total: { web: [0, 0] }, devices: [], countries: [], pages: [] } } });
    expect(await savedSearchAi(scope(), SITE, { from: "2026-12-10", to: "2026-12-20" })).toMatchObject({ to: "2026-12-17" });
  });

  it("ends before the first day Google was still counting at the last sync, however old", async () => {
    await save("2026-12-01", "2026-12-08");
    await prisma.dataSource.update({ where: { id: sourceId }, data: { settings: { firstIncomplete: "2026-12-07" } } });
    expect(await searchAi(scope(), range, { saved: true })).toMatchObject({ stored: { why: "no-answer" }, report: { from: "2026-12-01", to: "2026-12-06", totals: { clicks: 12 } } });
    expect(await savedSearchAi(scope(), SITE, { from: "2026-12-07", to: "2026-12-08" }, "2026-12-07")).toBeNull();
  });

  it("never reads another workspace's days of the same site", async () => {
    await save("2026-12-01", "2026-12-10", { workspaceId: ws2, brandId: OTHER });
    expect(await savedSearchAi(scope(), SITE, range)).toBeNull();
    expect(await savedSearchAi({ workspaceId: ws, brandId: OTHER }, SITE, range)).toBeNull();
  });
});

describe("when Google can't be read", () => {
  const range = { from: "2026-12-01", to: "2026-12-10" };
  beforeEach(() => save("2026-12-01", "2026-12-08"));

  it("answers from the saved days when the page asks for them, and only then", async () => {
    expect(await searchAi(scope(), range, { saved: true })).toMatchObject({ hasSite: true, stored: { why: "no-answer" }, report: { to: "2026-12-08", totals: { clicks: 16 } } });
    await expect(searchAi(scope(), range)).rejects.toMatchObject({ status: 502 });
    google.live = async () => null;
    await prisma.transientEntry.deleteMany({});
    expect(await searchAi(scope(), range, { saved: true })).toEqual({ hasSite: true, report: null });
  });

  it("says a lost login or permission as such, and asks Google again at once after a reconnect", async () => {
    google.live = async () => { throw new SearchConsoleError("permission", "google-site-access"); };
    expect((await searchAi(scope(), range, { saved: true })).stored).toEqual({ why: "permission", cause: "google-site-access" });
    await prisma.integrationConnection.update({ where: { id: conn }, data: { status: "REVOKED" } });
    expect((await searchAi(scope(), range, { saved: true })).stored).toEqual({ why: "login" });
    await prisma.integrationConnection.update({ where: { id: conn }, data: { status: "ACTIVE" } });
    google.live = async () => null;
    expect((await searchAi(scope(), range, { saved: true })).stored).toBeUndefined();
  });

  it("keeps answering through a long outage: a failure is remembered 5 minutes, so our own limit isn't used up", async () => {
    for (let i = 0; i < 70; i++) expect((await searchAi(scope(), { from: "2026-12-01", to: addDays("2026-12-02", i) }, { saved: true })).stored).toBeDefined();
    expect(google.lives).toBe(1);
    vi.setSystemTime(new Date(NOW.getTime() + 6 * 60_000));
    await searchAi(scope(), range, { saved: true });
    expect(google.lives).toBe(2);
  });

  it("days we have none of don't use up the hour's reads either, and keep the reason", async () => {
    const none = { from: "2026-12-09", to: "2026-12-10" };
    for (let i = 0; i < 61; i++) await expect(searchAi(scope(), none, { saved: true })).rejects.toMatchObject({ status: 502, problem: "provider-down" });
    expect(google.lives).toBe(1);
    expect((await searchAi(scope(), range, { saved: true })).stored).toEqual({ why: "no-answer" });
    await prisma.transientEntry.deleteMany({});
    google.live = async () => { throw new SearchConsoleError("permission", "google-site-access"); };
    for (let i = 0; i < 2; i++) await expect(searchAi(scope(), none, { saved: true })).rejects.toMatchObject({ status: 409, problem: "google-site-access" });
    await prisma.integrationConnection.update({ where: { id: conn }, data: { status: "REVOKED" } });
    for (let i = 0; i < 2; i++) await expect(searchAi(scope(), none, { saved: true })).rejects.toBeInstanceOf(ReconnectNeeded);
  });

  it("days Google answered this hour stay live when another range fails, but not once it is disconnected", async () => {
    const down = google.live;
    google.live = async () => null;
    await searchAi(scope(), range, { saved: true });
    google.live = down;
    expect((await searchAi(scope(), { from: "2026-12-02", to: "2026-12-10" }, { saved: true })).stored).toBeDefined();
    expect(await searchAi(scope(), range, { saved: true })).toEqual({ hasSite: true, report: null });
    await prisma.integrationConnection.update({ where: { id: conn }, data: { status: "REVOKED" } });
    for (let i = 0; i < 2; i++) expect((await searchAi(scope(), range, { saved: true })).stored).toEqual({ why: "login" });
  });

  it("our own limit alone shows no saved numbers", async () => {
    await prisma.rateLimitBucket.deleteMany({});
    google.live = async () => null;
    for (let i = 0; i < 60; i++) await searchAi(scope(), { from: "2026-12-01", to: addDays("2026-12-02", i) }, { saved: true });
    await expect(searchAi(scope(), { from: "2026-11-01", to: "2026-12-10" }, { saved: true })).rejects.toMatchObject({ status: 429 });
  });

  it("without saved days, or while they can't be read (the table isn't there yet), Google's own error stays", async () => {
    await expect(searchAi(scope(), { from: "2026-12-09", to: "2026-12-10" }, { saved: true })).rejects.toMatchObject({ status: 502 });
    await prisma.$executeRaw`ALTER TABLE "AnalyticsDay" RENAME TO "AnalyticsDayAway"`;
    try {
      await expect(searchAi(scope(), range, { saved: true })).rejects.toMatchObject({ status: 502 });
    } finally {
      await prisma.$executeRaw`ALTER TABLE "AnalyticsDayAway" RENAME TO "AnalyticsDay"`;
    }
  });
});

describe("deleting them", () => {
  const disconnect = () => prisma.integrationConnection.update({ where: { id: conn }, data: { status: "REVOKED" } });
  it("refuses while a working login reads the site, else deletes that site's days and switches it off", async () => {
    await sites("2026-12-01", "2026-12-03");
    await sites("2026-12-01", "2026-12-01", { siteUrl: "https://old.test/" });
    await save("2026-12-01", "2026-12-03");
    await save("2026-12-01", "2026-12-01", { workspaceId: ws2, brandId: OTHER });
    expect(await deleteSearchDays(BRAND, SITE)).toBe("login");
    expect(await deleteSearchDays(BRAND)).toBe("login");
    await disconnect();
    expect(await deleteSearchDays(BRAND, SITE)).toEqual({ aiDays: 3, searchRows: 3, queryRows: 0 });
    expect((await prisma.dataSource.findUniqueOrThrow({ where: { id: sourceId } })).status).toBe("OFF");
    expect(await prisma.searchDay.count()).toBe(1);
    expect(await prisma.analyticsDay.count()).toBe(1);
    expect(await deleteSearchDays(BRAND)).toEqual({ aiDays: 0, searchRows: 1, queryRows: 0 });
  });

  it.each(["data.days", "data.sync", "data.history"])("refuses while a %s job of the site is running, as it would write its days back, even once the site is off", async (type) => {
    await save("2026-12-01", "2026-12-03");
    await disconnect();
    const job = await prisma.job.create({ data: { type, brandId: BRAND, status: "RUNNING", payload: { dataSourceId: sourceId } } });
    expect(await deleteSearchDays(BRAND, SITE)).toBe("running");
    await prisma.dataSource.update({ where: { id: sourceId }, data: { status: "OFF" } });
    expect(await deleteSearchDays(BRAND)).toBe("running");
    expect(await prisma.analyticsDay.count()).toBe(3);
    await prisma.job.update({ where: { id: job.id }, data: { status: "PENDING", payload: { dataSourceId: "another" } } });
    expect(await deleteSearchDays(BRAND)).toMatchObject({ aiDays: 3 });
  });

  it("the script shows the business, its sites and their rows, deletes only with --yes, and fails on an unknown business or site", async () => {
    vi.useRealTimers();
    const run = (...args: string[]) => {
      const { status, stdout, stderr } = spawnSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "--conditions=react-server", "scripts/delete-search-days.ts", ...args], { encoding: "utf8" });
      return { code: status, out: stdout + stderr };
    };
    await sites("2026-12-01", "2026-12-03");
    await save("2026-12-01", "2026-12-02");
    await sites("2026-12-01", "2026-12-01", { siteUrl: "https://old.test/" });
    await disconnect();
    const look = run(BRAND);
    for (const s of [`Business: ${BRAND}`, `${SITE}: 2 AI days, 3 search rows, 0 search term rows`, "https://old.test/: 0 AI days, 1 search rows", "Nothing deleted", "--yes"]) expect(look.out).toContain(s);
    expect(look.code).toBe(0);
    expect(run("nobody", "--yes")).toMatchObject({ code: 1, out: expect.stringContaining("No business") });
    const wrong = run(BRAND, SITE.slice(0, -1), "--yes");
    expect(wrong).toMatchObject({ code: 1, out: expect.stringContaining(SITE) });
    expect(wrong.out).toContain("nothing deleted");
    expect(await prisma.searchDay.count()).toBe(4);
    expect(run(BRAND, SITE, "--yes")).toMatchObject({ code: 0, out: expect.stringContaining("Deleted 2 AI days, 3 search rows") });
    expect((await prisma.searchDay.findMany()).map((r) => r.siteUrl)).toEqual(["https://old.test/"]);
  }, 60_000);
});
