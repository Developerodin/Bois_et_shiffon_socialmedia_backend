import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/api/brand-route", () => ({
  authorizeBrandRoute: vi.fn(async () => ({ userId: auth.userId, workspaceId: ws, brandId: B, perms: new Set(["analytics.read"]), clientReviewer: false })),
}));
vi.mock("@/server/services/connections", async (orig) => ({ ...(await orig<object>()), accessToken: vi.fn(async () => "tok"), renewed: vi.fn(async () => "tok") }));

import { prisma } from "@/server/db/prisma";
import { SEARCH_CONSOLE_ZONE, type PermissionKey } from "@/shared";
import { addDays, dayDate, runDataSync, zoneToday } from "@/server/data/sources";
import { chooseSearchSite } from "@/server/data/search-sync";
import { searchPages, searchQueries, searchSummary, searchThrough } from "@/server/data/search-read";
import { SEO_DECLINES_JOB } from "@/server/seo/declines";
import { urlHistory, urlHistoryRange } from "@/server/seo/url-history";
import { GET as getSources } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/data-sources/route";

/** Search figures end on the last day Google has finished counting: kept by the sync, followed by every reader. */
const B = "sfd-a";
const SITE = "https://sfd.test/";
const PAGE = `${SITE}x`;
let ws: string;
let connectionId: string;
const lease = { jobId: "no-job", leasedBy: null };
const today = zoneToday(SEARCH_CONSOLE_ZONE);
const ago = (n: number) => addDays(today, -n);

/** Google's answers: 10 clicks a day, 2 on the days it is still counting. `counting`: what it names in its by-date answer. */
let counting: string | null;
/** Google answers 429 to these calls. */
let refused: (dimensions: string[]) => boolean = () => false;
const rowsOf = (b: { startDate: string; endDate: string; dimensions: string[] }) => {
  const row = (day: string, keys: string[]) => ({ keys, clicks: counting && day >= counting ? 2 : 10, impressions: 100, position: 3 });
  if (b.dimensions[0] !== "date") return [row(b.startDate, b.dimensions.map((d) => (d === "page" ? PAGE : "shoes")))];
  const out = [];
  for (let d = b.startDate; d <= b.endDate; d = addDays(d, 1)) out.push(row(d, [d]));
  return out;
};
vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
  if (url.endsWith("/sites")) return Response.json({ siteEntry: [{ siteUrl: SITE, permissionLevel: "siteOwner" }] });
  const b = JSON.parse(String(init.body));
  if (refused(b.dimensions)) return Response.json({ error: { message: "slow down" } }, { status: 429 });
  const named = b.dimensions[0] === "date" && counting && b.endDate >= counting ? { metadata: { first_incomplete_date: counting } } : {};
  return Response.json({ rows: rowsOf(b), ...named });
}));

const scope = () => ({ workspaceId: ws, brandId: B });
const source = () => prisma.dataSource.findFirstOrThrow({ where: { brandId: B } });
const kept = async () => ((await source()).settings as { firstIncomplete?: string }).firstIncomplete;
async function run(mode: "daily" | "backfill", from?: string, to?: string) {
  const s = await source();
  await runDataSync({ dataSourceId: s.id, workspaceId: ws, brandId: B, kind: "SEARCH_CONSOLE", mode, ...(from && { from, to, end: to }) }, lease);
}

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-sfd" } })).id;
  auth.userId = (await prisma.user.create({ data: { email: "u@sfd.test", name: "u" } })).id;
  await prisma.brand.create({ data: { id: B, workspaceId: ws, slug: B, displayName: B } });
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: B, websiteUrl: SITE } });
  connectionId = (await prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: B, provider: "GOOGLE", externalAccountId: "sfd", displayName: "G", scopes: ["https://www.googleapis.com/auth/webmasters.readonly"], status: "ACTIVE", credentialKeyVersion: 1, connectedByUserId: auth.userId, encryptedCredentials: "x" },
  })).id;
});
beforeEach(async () => {
  counting = null;
  refused = () => false;
  await prisma.searchDay.deleteMany({ where: { brandId: B } });
  await prisma.searchQueryDay.deleteMany({ where: { brandId: B } });
  await prisma.job.deleteMany({ where: { brandId: B } });
  await prisma.dataSource.deleteMany({ where: { brandId: B } });
  // Held up to 4 days ago, so a daily run goes on from there.
  await prisma.dataSource.create({ data: { workspaceId: ws, brandId: B, kind: "SEARCH_CONSOLE", externalId: SITE, connectionId, syncedThrough: dayDate(ago(4)), settings: { reportsIn: SEARCH_CONSOLE_ZONE, backfill: { start: ago(90), end: ago(4), days: 30 } } } });
  await prisma.searchDay.createMany({ data: Array.from({ length: 20 }, (_, i) => ({ workspaceId: ws, brandId: B, siteUrl: SITE, dimension: "SITE" as const, page: "", day: dayDate(ago(4 + i)), clicks: 10, impressions: 100, positionSum: 300 })) });
});

describe("the first day Google is still counting", () => {
  it("is kept by the sync beside the other settings, moves on, and goes when Google names none", async () => {
    counting = ago(2);
    await run("daily");
    expect((await source()).settings).toEqual({ reportsIn: SEARCH_CONSOLE_ZONE, backfill: { start: ago(90), end: ago(4), days: 30 }, firstIncomplete: ago(2) });
    counting = ago(1);
    await run("daily");
    expect(await kept()).toBe(ago(1));
    counting = null;
    await run("daily");
    expect(await kept()).toBeUndefined();
    expect(await searchThrough(scope())).toBe(ago(1));
  });

  it("an older window with nothing unfinished in it says nothing about the newest days", async () => {
    counting = ago(2);
    await run("daily");
    await run("backfill", ago(40), ago(30));
    expect(await kept()).toBe(ago(2));
  });

  it("goes when a later window up to the last synced day has it finished, so it hides no days for good", async () => {
    await prisma.dataSource.updateMany({ where: { brandId: B }, data: { syncedThrough: dayDate(ago(40)), settings: { firstIncomplete: ago(41) } } });
    await run("backfill", ago(39), ago(20));
    expect(await kept()).toBeUndefined();
    expect(await searchThrough(scope())).toBe(ago(20));
  });

  /** Yesterday's sync: synced to 2 days ago, that day and the one before half counted. */
  const yesterday = (firstIncomplete = ago(3)) => prisma.dataSource.updateMany({ where: { brandId: B }, data: { syncedThrough: dayDate(ago(2)), settings: { firstIncomplete } } });

  it.each([["names a later day", 1], ["names none", 0]])("stays when a sync stops before it read the days again and Google %s", async (_, n) => {
    await yesterday();
    counting = n ? ago(n) : null;
    refused = (d) => d[0] === "page";
    await run("daily");
    expect(await kept()).toBe(ago(3));
    expect(await searchThrough(scope())).toBe(ago(4));
  });

  it.each([["names a later day", 1], ["names none", 0]])("moves no further than the first day whose search terms weren't read when Google %s", async (_, n) => {
    await yesterday();
    counting = n ? ago(n) : null;
    refused = (d) => d[0] === "query";
    await run("daily");
    expect(await kept()).toBe(ago(3));
    refused = () => false;
    await run("daily");
    expect(await kept()).toBe(n ? ago(n) : undefined);
  });

  it("isn't held at a day no run reads again, so terms that always fail hide 3 days at most", async () => {
    await yesterday(ago(20));
    counting = ago(1);
    refused = (d) => d[0] === "query";
    await run("daily");
    expect(await kept()).toBe(ago(3));
  });

  it("doesn't carry over when the site is chosen again", async () => {
    counting = ago(2);
    await run("daily");
    await prisma.dataSource.updateMany({ where: { brandId: B }, data: { status: "OFF" } });
    await chooseSearchSite({ ...scope(), userId: auth.userId }, { connectionId, siteUrl: SITE });
    expect(await kept()).toBeUndefined();
  });
});

describe("the readers", () => {
  const week = { from: ago(7), to: ago(1) };
  const read = async () => {
    const [summary, pages, queries] = await Promise.all([
      searchSummary(scope(), week, { manage: false }),
      searchPages(scope(), week, { sort: "clicks", offset: 0 }),
      searchQueries(scope(), week, { sort: "clicks", offset: 0 }),
    ]);
    return { summary, page: pages.pages[0]?.clicks, query: queries.queries[0]?.clicks };
  };

  it("end the day before it: totals, comparison, lists, the page's history and the tab's own end", async () => {
    counting = ago(2);
    await run("daily"); // reads 3 days: one finished
    const { summary, page, query } = await read();
    expect(summary).toMatchObject({ range: { from: ago(7), to: ago(3) }, previousRange: { from: ago(12), to: ago(8) }, totals: { clicks: 50 }, previous: { clicks: 50 }, previousCovered: true });
    expect([page, query]).toEqual([10, 10]);
    const list = await (await getSources(new Request("http://x/api"), { params: Promise.resolve({ workspaceId: ws, brandId: B }) })).json();
    expect(list.sources[0]).toMatchObject({ syncedThrough: ago(1), reportedThrough: ago(3) });
    const reader = { ...scope(), userId: auth.userId, perms: new Set<PermissionKey>(["analytics.read"]), clientReviewer: false };
    const url = await urlHistory(reader, PAGE, await urlHistoryRange(reader, week));
    expect(url.range.to).toBe(ago(3));
    expect(url.search).toMatchObject({ totals: { clicks: 10 } });
  });

  it("show nothing for a range Google has finished none of", async () => {
    counting = ago(2);
    await run("daily");
    const late = { from: ago(2), to: ago(1) };
    expect(await searchSummary(scope(), late, { manage: false })).toMatchObject({ days: [], totals: { clicks: 0 }, previousCovered: false });
    expect((await searchPages(scope(), late, { sort: "clicks", offset: 0 })).pages).toEqual([]);
    expect((await searchQueries(scope(), late, { sort: "clicks", offset: 0 })).queries).toEqual([]);
  });

  it("read as before for a source not synced since the day is kept", async () => {
    counting = ago(2);
    await run("daily");
    await prisma.dataSource.updateMany({ where: { brandId: B }, data: { settings: {} } });
    expect((await read()).summary).toMatchObject({ range: week, totals: { clicks: 54 } });
  });
});

describe("pages losing traffic", () => {
  const jobs = () => prisma.job.count({ where: { brandId: B, type: SEO_DECLINES_JOB } });
  it("are not looked for while Google still counts the last day compared, and are the next time", async () => {
    counting = ago(4); // the recent window ends 3 days before the last synced day
    await run("daily");
    expect(await jobs()).toBe(0);
    counting = ago(2);
    await run("daily");
    expect(await jobs()).toBe(1);
  });
});
