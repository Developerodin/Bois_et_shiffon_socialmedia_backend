import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ perms: new Set<string>(["analytics.read"]), brandId: "pm-a" }));
vi.mock("@/server/api/brand-route", async () => {
  const { AccessDeniedError } = await import("@/server/auth/errors");
  return {
    authorizeBrandRoute: vi.fn(async (_r: Request, _p: unknown, key: string) => {
      if (!auth.perms.has(key)) throw new AccessDeniedError(`Missing permission ${key}`);
      return { userId: "u1", workspaceId: ws, brandId: auth.brandId, perms: auth.perms, clientReviewer: false };
    }),
  };
});
const client = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@/server/data/post-metrics", async (orig) => ({ ...(await orig<object>()), readPostMetrics: client.read }));
vi.mock("@/server/services/connections", async (orig) => ({ ...(await orig<object>()), accessToken: vi.fn(async () => "tok") }));

import { prisma } from "@/server/db/prisma";
import { duePosts, ensurePostMetricSources, syncPostMetrics, upsertMetrics } from "@/server/data/post-metric-sync";
import type { ConnectionToRead } from "@/server/data/post-metrics";
import { postsWithMetrics } from "@/server/data/post-metrics-read";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/insights/posts/route";

/** Post metrics against Postgres: the due-post decay, the per-day upsert, the monthly reads to a year and the read route. */
let ws: string;
let user: string;
const DAY = 86_400_000;
const now = new Date("2026-11-23T06:00:00Z");
const ago = (days: number) => new Date(now.getTime() - days * DAY);
const metrics = (reach: number) => ({ views: reach * 2, reach, likes: 1, comments: null, shares: 0, saves: null, interactions: 1 });

async function brand(id: string) {
  await prisma.brand.create({ data: { id, workspaceId: ws, slug: id, displayName: id } });
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: id, websiteUrl: `https://${id}.test`, timeZone: "Europe/Paris" } });
  await prisma.integrationConnection.create({
    data: { id: `${id}-ig`, workspaceId: ws, brandId: id, provider: "INSTAGRAM", externalAccountId: id, displayName: id, scopes: [], status: "ACTIVE", credentialKeyVersion: 1, connectedByUserId: user },
  });
}
let n = 0;
async function post(brandId: string, publishedAt: Date, extra: { channel?: "INSTAGRAM_POST" | "INSTAGRAM_STORY"; provider?: "INSTAGRAM" | "META" | "THREADS"; externalId?: string; title?: string } = {}) {
  const id = `${brandId}-p${++n}`;
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId, title: extra.title ?? id, channel: extra.channel ?? "INSTAGRAM_POST" } });
  await prisma.publicationAttempt.create({
    data: {
      id, workspaceId: ws, brandId, contentItemId: item.id, contentVersionId: `${id}-v`, packageHash: "h", connectionId: `${brandId}-ig`,
      provider: extra.provider ?? "INSTAGRAM", target: {}, status: "PUBLISHED", runAt: publishedAt, publishedAt, externalId: extra.externalId ?? `ext-${n}`, createdByUserId: user,
    },
  });
  return id;
}
const read = (attemptId: string, readAt: Date, reach = 10) =>
  prisma.postMetric.create({ data: { workspaceId: ws, brandId: "pm-a", publicationAttemptId: attemptId, day: new Date(readAt.toISOString().slice(0, 10)), readAt, ...metrics(reach) } });

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-post-metrics" } })).id;
  user = (await prisma.user.create({ data: { email: "u@post-metrics.test", name: "u" } })).id;
  await brand("pm-a");
  await brand("pm-b");
});
beforeEach(async () => {
  await prisma.postMetric.deleteMany({});
  await prisma.publicationAttempt.deleteMany({});
  await prisma.dataSource.deleteMany({});
  client.read.mockReset();
  auth.perms = new Set(["analytics.read"]);
  auth.brandId = "pm-a";
});

describe("duePosts", () => {
  it("applies the decay at its boundaries, oldest read first, never stories, bare Facebook ids or another brand's posts", async () => {
    const fresh = await post("pm-a", ago(2)); // never read
    const day3ReadToday = await post("pm-a", ago(3));
    await read(day3ReadToday, ago(0.5));
    const day5ReadYesterday = await post("pm-a", ago(5));
    await read(day5ReadYesterday, ago(1));
    const day10Read2DaysAgo = await post("pm-a", ago(10));
    await read(day10Read2DaysAgo, ago(2)); // every 3 days: not yet
    const day10Read3DaysAgo = await post("pm-a", ago(10.5));
    await read(day10Read3DaysAgo, ago(3));
    const day20Read6DaysAgo = await post("pm-a", ago(20));
    await read(day20Read6DaysAgo, ago(6)); // weekly: not yet
    const day20Read7DaysAgo = await post("pm-a", ago(21));
    await read(day20Read7DaysAgo, ago(7));
    await post("pm-a", ago(33.1)); // past the first 3 days of its 30-day step: not until day 60
    await post("pm-a", ago(1), { channel: "INSTAGRAM_STORY" });
    await post("pm-a", ago(1), { provider: "META", externalId: "123" });
    const fbPost = await post("pm-a", ago(1), { provider: "META", externalId: "1_2" });
    await post("pm-b", ago(1));

    const due = (await duePosts({ workspaceId: ws, brandId: "pm-a" }, now)).map((d) => d.id);
    expect(due.slice(0, 2).sort()).toEqual([fbPost, fresh].sort()); // never read first
    expect(due.slice(2)).toEqual([day20Read7DaysAgo, day10Read3DaysAgo, day5ReadYesterday]);
  });
});

describe("syncPostMetrics", () => {
  it("writes one row per post per brand-local day, however often it runs, and only for the brand's posts", async () => {
    const a = await post("pm-a", ago(2));
    const b = await post("pm-b", ago(2));
    client.read.mockImplementation(async (conns: ConnectionToRead[]) =>
      conns.map((c) => ({ connectionId: c.connectionId, provider: c.provider, stoppedReason: undefined, unread: [], posts: c.posts.map((p) => ({ attemptId: p.attemptId, ok: true, metrics: metrics(5) })) })));
    const source = { workspaceId: ws, brandId: "pm-a" } as never;
    // 23:30 UTC is the next day in Paris.
    const late = new Date("2026-11-22T23:30:00Z");
    expect(await syncPostMetrics({ source }, late)).toEqual({ count: 1, reason: null });
    // The same brand-local day again: the row is replaced, not added.
    await upsertMetrics({ workspaceId: ws, brandId: "pm-a" }, "2026-11-23", now, [{ attemptId: a, metrics: metrics(9) }]);
    const rows = await prisma.postMetric.findMany({});
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ publicationAttemptId: a, brandId: "pm-a", reach: 9, comments: null, day: new Date("2026-11-23T00:00:00Z") });
    const asked = client.read.mock.calls.flatMap(([conns]) => (conns as ConnectionToRead[]).flatMap((c) => c.posts.map((p) => p.attemptId)));
    expect(asked).not.toContain(b);
  });

  it("a rate limit on a connection is the run's reason and keeps what was read", async () => {
    const a = await post("pm-a", ago(2));
    client.read.mockResolvedValue([{ connectionId: "pm-a-ig", provider: "INSTAGRAM", stoppedReason: "rate_limited", unread: [], posts: [{ attemptId: a, ok: true, metrics: metrics(3) }] }]);
    expect(await syncPostMetrics({ source: { workspaceId: ws, brandId: "pm-a" } as never }, now)).toEqual({ count: 1, reason: "rate_limited" });
  });

  it("a refused token marks that connection only, and the run still saves the others", async () => {
    const a = await post("pm-a", ago(2));
    client.read.mockResolvedValue([
      { connectionId: "pm-a-ig", provider: "INSTAGRAM", stoppedReason: "reconnect", unread: [a], posts: [] },
    ]);
    expect(await syncPostMetrics({ source: { workspaceId: ws, brandId: "pm-a" } as never }, now)).toEqual({ count: 0, reason: "partial", cause: "account-skipped" });
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: "pm-a-ig" } })).status).toBe("ERROR");
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: "pm-b-ig" } })).status).toBe("ACTIVE");
    await prisma.integrationConnection.update({ where: { id: "pm-a-ig" }, data: { status: "ACTIVE", lastError: null } });
  });
});

describe("past day 30", () => {
  const scope = () => ({ workspaceId: ws, brandId: "pm-a" });
  const due = async (at = now) => (await duePosts(scope(), at)).map((d) => d.id);
  const source = () => ({ source: scope() as never });
  /** Every post reads fine, but those of `refused`. */
  const answer = (refused: string[] = [], reason = "permission") =>
    client.read.mockImplementation(async (conns: ConnectionToRead[]) =>
      conns.map((c) => ({ connectionId: c.connectionId, provider: c.provider, unread: [], posts: c.posts.map((p) => (refused.includes(p.attemptId) ? { attemptId: p.attemptId, ok: false, reason, code: null } : { attemptId: p.attemptId, ok: true, metrics: metrics(5) })) })));
  /** The days (of the post's age) a daily run reads it, from day 0.5 to day 399.5. */
  async function year(id: string, ok: boolean) {
    const days: number[] = [];
    for (let d = 0; d < 400; d++) {
      const at = new Date(now.getTime() + (d + 0.5) * DAY);
      if (!(await due(at)).includes(id)) continue;
      days.push(d);
      if (ok) await read(id, at);
    }
    return days;
  }

  it("a post is read once in each 30-day step until it is a year old", async () => {
    expect(await year(await post("pm-a", now), true)).toEqual([0, 1, 2, 3, 4, 5, 6, 9, 12, 19, 26, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330, 360]);
  });

  it("one whose reads always fail is tried on the first 3 days of each step only", async () => {
    const days = (await year(await post("pm-a", now), false)).filter((d) => d >= 30);
    expect(days).toEqual([30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330, 360].flatMap((d) => [d, d + 1, d + 2]));
  });

  it("a read that came late in one step doesn't put off the next", async () => {
    const id = await post("pm-a", ago(90.5));
    await read(id, ago(28)); // day 62.5
    expect(await due()).toEqual([id]);
  });

  it("younger posts come first, also before an older one never read, and are read before any account's old ones", async () => {
    const old = await post("pm-a", ago(60.5));
    const young = await post("pm-a", ago(20));
    await read(young, ago(8));
    expect(await due()).toEqual([young, old]);
    expect((await duePosts(scope(), now, 1)).map((d) => d.id)).toEqual([young]);
    answer();
    expect(await syncPostMetrics(source(), now)).toEqual({ count: 2, reason: null });
    expect(client.read.mock.calls.map(([conns]) => (conns as ConnectionToRead[]).flatMap((c) => c.posts.map((p) => p.attemptId)))).toEqual([[young], [old]]);
  });

  it("an account that stopped on its young posts isn't asked for its old ones", async () => {
    await post("pm-a", ago(60.5));
    const young = await post("pm-a", ago(2));
    client.read.mockResolvedValue([{ connectionId: "pm-a-ig", provider: "INSTAGRAM", stoppedReason: "rate_limited", unread: [young], posts: [] }]);
    expect(await syncPostMetrics(source(), now)).toEqual({ count: 0, reason: "rate_limited" });
    expect(client.read).toHaveBeenCalledTimes(1);
  });

  it("a refused old post isn't the run's problem; a refused young one is", async () => {
    const old = await post("pm-a", ago(60.5));
    answer([old]);
    expect(await syncPostMetrics(source(), now)).toEqual({ count: 0, reason: null });
    // The whole account refused, with only old posts to read.
    client.read.mockResolvedValue([{ connectionId: "pm-a-ig", provider: "INSTAGRAM", stoppedReason: "permission", unread: [old], posts: [] }]);
    expect(await syncPostMetrics(source(), now)).toEqual({ count: 0, reason: null });
    const young = await post("pm-a", ago(2));
    answer([old, young]);
    expect(await syncPostMetrics(source(), now)).toEqual({ count: 0, reason: "permission", cause: "meta-permission" });
  });

  it("every row is kept, and the post still counts once, with its latest numbers", async () => {
    const id = await post("pm-a", ago(60.5));
    for (const d of [59, 45, 31]) await read(id, ago(d), 100 - d);
    answer();
    await syncPostMetrics(source(), now);
    expect(await prisma.postMetric.count({ where: { publicationAttemptId: id } })).toBe(4);
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const range = { from: day(ago(70)), to: day(now) };
    expect(await postsWithMetrics(scope(), range, now)).toMatchObject([{ attemptId: id, metrics: { reach: 5 }, final: false }]);
    expect(await postsWithMetrics(scope(), range, new Date(now.getTime() + 310 * DAY))).toMatchObject([{ attemptId: id, final: true }]);
  });
});

describe("an answer without numbers", () => {
  const scope = () => ({ workspaceId: ws, brandId: "pm-a" });
  const range = { from: "2026-09-01", to: "2026-11-23" };
  const shown = async () => (await postsWithMetrics(scope(), range, now))[0];
  /** A sync whose provider answers every post with `body`, through the real client. */
  async function answered(body: unknown) {
    const { readPostMetrics } = await vi.importActual<typeof import("@/server/data/post-metrics")>("@/server/data/post-metrics");
    const fetch = async (_url: unknown, init?: RequestInit) => new Response(JSON.stringify(init?.method === "POST" ? [{ code: 200, body: JSON.stringify(body) }] : body));
    client.read.mockImplementation((conns: ConnectionToRead[]) => readPostMetrics(conns, { fetch: fetch as typeof globalThis.fetch }));
    expect(await syncPostMetrics({ source: scope() as never }, now)).toEqual({ count: 1, reason: null });
  }

  it.each([
    ["INSTAGRAM", { data: [] }, null],
    ["META", { id: "1_2" }, 0], // Facebook leaves `shares` out when there are none, so it is stored as 0
    ["THREADS", { data: [] }, null],
  ] as const)("%s: the earlier figures stay, with their own read date, and it isn't read again for them", async (provider, body, shares) => {
    const id = await post("pm-a", ago(60.5), { provider, externalId: "1_2" });
    await read(id, ago(40), 400);
    await read(id, ago(31), 500);
    await answered(body);
    expect(await prisma.postMetric.findFirst({ where: { publicationAttemptId: id }, orderBy: { day: "desc" } })).toMatchObject({ readAt: now, views: null, reach: null, likes: null, shares });
    expect(await shown()).toMatchObject({ metrics: { reach: 500, views: 1000 }, readAt: ago(31).toISOString() });
    expect(await duePosts(scope(), new Date(now.getTime() + DAY))).toEqual([]);
  });

  it("a post whose every row is empty shows its latest read", async () => {
    const id = await post("pm-a", ago(60.5));
    await prisma.postMetric.create({ data: { ...scope(), publicationAttemptId: id, day: new Date("2026-10-20"), readAt: ago(34) } });
    await answered({ data: [] });
    expect(await shown()).toMatchObject({ metrics: { views: null, reach: null, likes: null }, readAt: now.toISOString() });
  });

  it("a true zero is a number", async () => {
    const id = await post("pm-a", ago(60.5));
    await read(id, ago(31), 500);
    await answered({ data: [{ name: "views", values: [{ value: 0 }] }] });
    expect(await shown()).toMatchObject({ metrics: { views: 0, reach: null }, readAt: now.toISOString() });
  });
});

describe("ensurePostMetricSources", () => {
  it("one POST_METRICS source per brand with published posts, created once", async () => {
    await post("pm-a", ago(1));
    await post("pm-a", ago(2));
    expect(await ensurePostMetricSources()).toBe(1);
    expect(await ensurePostMetricSources()).toBe(0);
    expect(await prisma.dataSource.findMany({ select: { brandId: true, kind: true, externalId: true, connectionId: true } }))
      .toEqual([{ brandId: "pm-a", kind: "POST_METRICS", externalId: "", connectionId: null }]);
  });
});

describe("GET insights/posts", () => {
  const get = (q: string) => GET(new Request(`http://x/insights/posts?${q}`), { params: Promise.resolve({ workspaceId: ws, brandId: "pm-a" }) });

  it("needs analytics.read", async () => {
    auth.perms = new Set(["brand.read"]);
    expect((await get("from=2026-11-01&to=2026-11-23")).status).toBe(403);
  });

  it("rejects a bad or too long range", async () => {
    expect((await get("from=2026-11-23&to=2026-11-01")).status).toBe(422);
    // The cap is 366 days, both ends counted (Performance page's long ranges, owner 2026-12-08): 366 ok, 367 refused.
    expect((await get("from=2025-11-23&to=2026-11-23")).status).toBe(200);
    expect((await get("from=2025-11-22&to=2026-11-23")).status).toBe(422);
    expect((await get("from=x&to=2026-11-23")).status).toBe(422);
  });

  it("the brand's posts in range with their latest read, most reach first, never another brand's", async () => {
    const low = await post("pm-a", new Date("2026-11-10T10:00:00Z"), { title: "Low" });
    await read(low, new Date("2026-11-11T10:00:00Z"), 50);
    await read(low, new Date("2026-11-12T10:00:00Z"), 60); // latest wins
    const high = await post("pm-a", new Date("2026-11-15T10:00:00Z"), { title: "High" });
    await read(high, new Date("2026-11-16T10:00:00Z"), 500);
    const unread = await post("pm-a", new Date("2026-11-20T10:00:00Z"));
    await post("pm-a", new Date("2026-10-01T10:00:00Z")); // out of range
    await post("pm-b", new Date("2026-11-15T10:00:00Z"));
    // The route reads the clock for `final` (a year after publishing), so it is held at this file's `now`.
    vi.useFakeTimers({ toFake: ["Date"], now });
    const res = await get("from=2026-11-01&to=2026-11-23").finally(() => vi.useRealTimers());
    expect(res.status).toBe(200);
    const { posts } = await res.json();
    expect(posts.map((p: { attemptId: string }) => p.attemptId)).toEqual([high, low, unread]);
    expect(posts[1]).toMatchObject({ title: "Low", channel: "INSTAGRAM_POST", metrics: { reach: 60, comments: null }, readAt: "2026-11-12T10:00:00.000Z", final: false });
    expect(posts[2]).toMatchObject({ metrics: null, readAt: null });
  });

  it("a post published 23:30 UTC on the 31st belongs to the 1st in Paris", async () => {
    const p = await post("pm-a", new Date("2026-10-31T23:30:00Z"));
    const { posts } = await (await get("from=2026-11-01&to=2026-11-01")).json();
    expect(posts.map((x: { attemptId: string }) => x.attemptId)).toEqual([p]);
  });
});
