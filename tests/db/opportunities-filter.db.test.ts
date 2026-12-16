import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import type { OpportunityStatus } from "@prisma/client";
import { limitKey, resetRateLimit } from "@/server/auth/rate-limit";
import { prisma } from "@/server/db/prisma";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/route";
import { GET as GET_ONE } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/[opportunityId]/route";
import { matchesPlatforms, type PlatformSelection } from "@/server/content/platform-filter";
import { IDEAS_PAGE_SIZE, PLATFORM_KEYS, type PlatformKey } from "@/shared";

/** GET opportunities with filters and paging, through the real brand guard, against 130 ideas with many sort ties. */
let ws: string;
let brand: string;
let other: string;
let empty: string;
let crowded: string;
const users: Record<string, string> = {};
type Idea = { id: string; status: OpportunityStatus; channels: string[]; score: number; createdAt: string; inWorkflow: boolean };
type Page = { opportunities: Idea[]; nextCursor?: string | null; total?: number; facets?: { platforms: { key: PlatformKey; count: number }[]; unassigned: number; shortlisted: number; shortlistedFree: number; ideas: number; tabs: Record<string, number>; stale: number } };
const seeded: { id: string; status: OpportunityStatus; channels: string[] }[] = [];

const COMBOS = [["INSTAGRAM_POST"], ["INSTAGRAM_CAROUSEL", "PINTEREST_PIN"], ["FACEBOOK_POST"], ["PINTEREST_PIN"], [], ["INSTAGRAM_POST", "INSTAGRAM_STORY"], ["THREADS_POST", "FACEBOOK_POST"], ["OLD_UNKNOWN_CHANNEL"]];
const STATUSES: OpportunityStatus[] = ["NEW", "SHORTLISTED", "DISMISSED", "PLANNED", "NEW"];
const OPEN: OpportunityStatus[] = ["NEW", "SHORTLISTED"];

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ideas-filter" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  other = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b2", displayName: "B2" } })).id;
  empty = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b3", displayName: "B3" } })).id;
  const reader = await prisma.role.create({ data: { workspaceId: ws, slug: "viewer", name: "viewer", permissions: ["brand.read"] } });
  const none = await prisma.role.create({ data: { workspaceId: ws, slug: "nobody", name: "nobody", permissions: [] } });
  const writer = await prisma.role.create({ data: { workspaceId: ws, slug: "writer", name: "writer", permissions: ["brand.read", "content.create"] } });
  for (const [k, roleId] of [["reader", reader.id], ["writer", writer.id], ["noRead", none.id]] as const) {
    const u = await prisma.user.create({ data: { email: `${k}@ideas-filter.test`, name: k } });
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId } });
    users[k] = u.id;
  }
  // Someone from another workspace with brand.read there.
  const ws2 = (await prisma.workspace.create({ data: { name: "W2", slug: "w2-ideas-filter" } })).id;
  const r2 = await prisma.role.create({ data: { workspaceId: ws2, slug: "viewer", name: "viewer", permissions: ["brand.read"] } });
  const outsider = await prisma.user.create({ data: { email: "outsider@ideas-filter.test", name: "outsider" } });
  await prisma.workspaceMember.create({ data: { workspaceId: ws2, userId: outsider.id, roleId: r2.id } });
  users.outsider = outsider.id;

  // 130 ideas: the first 110 share one score and one createdAt (a Scout batch), so the id alone orders them.
  const batch = new Date("2026-11-01T10:00:00.000Z");
  const data = Array.from({ length: 130 }, (_, i) => ({
    workspaceId: ws, brandId: brand, dedupeKey: `k${i}`, title: `Idea ${i}`, summary: "s", angle: "a", reason: "r", decision: "RECOMMEND" as const,
    channels: COMBOS[i % COMBOS.length], status: STATUSES[i % STATUSES.length], score: i < 110 ? 50 : i - 30, createdAt: i < 110 ? batch : new Date(batch.getTime() + i * 1000),
  }));
  await prisma.opportunity.createMany({ data });
  seeded.push(...(await prisma.opportunity.findMany({ where: { brandId: brand }, select: { id: true, status: true, channels: true } })));
  // Another brand's ideas, on every platform: never listed or counted here.
  await prisma.opportunity.createMany({ data: COMBOS.map((channels, i) => ({ workspaceId: ws, brandId: other, dedupeKey: `o${i}`, title: `Theirs ${i}`, summary: "s", angle: "a", reason: "r", decision: "RECOMMEND" as const, channels, score: 99 })) });
  // Plan posts past 100 ideas: 105 higher-scored planned or dismissed ideas above 3 shortlisted ones, one of them
  // held by a workflow still reviewing its ideas.
  crowded = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b4", displayName: "B4" } })).id;
  const base = { workspaceId: ws, brandId: crowded, summary: "s", angle: "a", reason: "r", decision: "RECOMMEND" as const, channels: ["INSTAGRAM_POST"] };
  await prisma.opportunity.createMany({ data: Array.from({ length: 105 }, (_, i) => ({ ...base, dedupeKey: `c${i}`, title: `Done ${i}`, score: 90, status: (i % 2 ? "PLANNED" : "DISMISSED") as OpportunityStatus })) });
  const wf = await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: crowded, requestId: "held", source: "web-wizard", status: "REVIEW_IDEAS", input: {} } });
  await prisma.opportunity.createMany({ data: [1, 2, 3].map((i) => ({ ...base, dedupeKey: `s${i}`, title: `Short ${i}`, score: 10 + i, status: "SHORTLISTED" as const, workflowId: i === 3 ? wf.id : null })) });
  who.userId = users.writer;
});
// The paged GET allows 300 reads a minute per person: each test starts with a fresh budget.
beforeEach(() => resetRateLimit(limitKey("ideas-read", who.userId)));

const get = async (query = "", b = brand) => {
  const res = await GET(new Request(`http://x/api/v1/workspaces/${ws}/brands/${b}/opportunities${query}`), { params: Promise.resolve({ workspaceId: ws, brandId: b }) });
  return { status: res.status, body: (await res.json()) as Page };
};
/** Every page of a query, following nextCursor; the first page's answer too. */
async function all(query: string, limit = 7) {
  const sep = query ? "&" : "?";
  const first = await get(`${query}${sep}limit=${limit}`);
  expect(first.status).toBe(200);
  const ids = first.body.opportunities.map((o) => o.id);
  const rows = [...first.body.opportunities];
  let cursor = first.body.nextCursor;
  for (let n = 0; cursor; n++) {
    expect(n).toBeLessThan(200);
    const next = await get(`${query}${sep}limit=${limit}&cursor=${cursor}`);
    expect(next.status).toBe(200);
    expect(next.body.facets).toBeUndefined();
    expect(next.body.total).toBeUndefined();
    ids.push(...next.body.opportunities.map((o) => o.id));
    rows.push(...next.body.opportunities);
    cursor = next.body.nextCursor;
  }
  return { first: first.body, ids, rows };
}
const expected = (statuses: OpportunityStatus[], sel: PlatformSelection) => seeded.filter((o) => statuses.includes(o.status) && matchesPlatforms(o.channels, sel)).map((o) => o.id).sort();
const sel = (platforms: PlatformKey[] = [], unassigned = false): PlatformSelection => ({ platforms, unassigned });
const qs = (status: "open" | "all", s: PlatformSelection) => `?status=${status}${s.platforms.length ? `&platforms=${s.platforms.join(",")}` : ""}${s.unassigned ? "&unassigned=1" : ""}`;

describe("GET opportunities without paging parameters", () => {
  it("answers as before: the best 100 of every status, nothing else", async () => {
    const { status, body } = await get();
    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(["opportunities"]);
    expect(body.opportunities).toHaveLength(100);
    expect(body.opportunities[0].score).toBe(99);
    expect(body.opportunities.every((o) => typeof o.inWorkflow === "boolean")).toBe(true);
  });
});

describe("GET opportunities for Plan posts", () => {
  it("finds every shortlisted idea under 100+ higher-scored planned and dismissed ones, and counts the free ones", async () => {
    // The best-100 list the wizard used to read has none of them.
    expect((await get("", crowded)).body.opportunities.filter((o) => o.status === "SHORTLISTED")).toHaveLength(0);
    const open = (await get("?status=open&limit=100", crowded)).body;
    const short = (await get("?status=shortlisted&limit=10", crowded)).body;
    expect(open.opportunities.map((o) => o.status)).toEqual(["SHORTLISTED", "SHORTLISTED", "SHORTLISTED"]);
    expect(short.opportunities.map((o) => o.score)).toEqual([13, 12, 11]);
    expect(short.opportunities.map((o) => o.inWorkflow)).toEqual([true, false, false]);
    expect(short.total).toBe(3);
    expect(short.facets).toMatchObject({ shortlisted: 3, shortlistedFree: 2 });
  });
});

describe("GET opportunities, filtered and paged", () => {
  it("pages past 100 ideas with no duplicates or gaps, best first, across a 110-way tie", async () => {
    const { first, ids, rows } = await all("?status=all", 11);
    expect(first.total).toBe(130);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(seeded.map((o) => o.id).sort());
    for (let i = 1; i < rows.length; i++) expect(rows[i - 1].score).toBeGreaterThanOrEqual(rows[i].score);
    // Default page size.
    expect((await get("?status=all")).body.opportunities).toHaveLength(IDEAS_PAGE_SIZE);
  });

  it("combines status AND (platform OR platform), each idea matching when any chosen platform is on it", async () => {
    for (const s of [sel(["instagram"]), sel(["instagram", "pinterest"]), sel(["facebook"], true), sel([], true), sel(["threads", "x"])]) {
      for (const status of ["open", "all"] as const) {
        const { first, ids } = await all(qs(status, s));
        const want = expected(status === "open" ? OPEN : STATUSES, s);
        expect([...ids].sort(), `${status} ${qs(status, s)}`).toEqual(want);
        expect(first.total).toBe(want.length);
      }
    }
    // A carousel + Pin idea is in both Instagram and Pinterest, once in their OR.
    const both = seeded.find((o) => o.channels.includes("INSTAGRAM_CAROUSEL"))!;
    const { ids } = await all(qs("all", sel(["instagram", "pinterest"])));
    expect(ids.filter((id) => id === both.id)).toHaveLength(1);
  });

  it("counts each option as the list it would show: the status filter applies, the platform selection doesn't", async () => {
    for (const status of ["open", "all"] as const) {
      // Facets ignore the selection: picking Facebook doesn't change any count.
      const plain = (await get(`?status=${status}`)).body.facets!;
      const picked = (await get(`?status=${status}&platforms=facebook`)).body.facets!;
      expect(picked).toEqual(plain);
      for (const key of PLATFORM_KEYS) {
        const listed = (await all(qs(status, sel([key])))).ids.length;
        expect(plain.platforms.find((p) => p.key === key)?.count ?? 0, `${status} ${key}`).toBe(listed);
      }
      expect(plain.unassigned).toBe((await all(qs(status, sel([], true)))).ids.length);
      // Only the platforms the ideas are on: no YouTube, LinkedIn or X option.
      expect(plain.platforms.map((p) => p.key)).toEqual(["instagram", "facebook", "pinterest", "threads"]);
    }
    const facets = (await get("?status=open")).body.facets!;
    expect(facets.shortlisted).toBe(seeded.filter((o) => o.status === "SHORTLISTED").length);
    expect(facets.ideas).toBe(130);
    // Instagram post + story on one idea counts it once.
    expect(facets.platforms.find((p) => p.key === "instagram")!.count).toBe(expected(OPEN, sel(["instagram"])).length);
  });

  it("facets=0 keeps the total and skips the counts (a background poll)", async () => {
    const polled = (await get("?status=open&facets=0")).body;
    expect(polled.total).toBe(expected(OPEN, sel()).length);
    expect(polled.facets).toBeUndefined();
  });

  it("an empty result is a 200 with nothing, and a brand with no ideas has no options", async () => {
    const none = await get("?status=all&platforms=youtube");
    expect(none.status).toBe(200);
    expect(none.body).toMatchObject({ opportunities: [], nextCursor: null, total: 0 });
    const bare = await get("?status=open", empty);
    expect(bare.body).toEqual({ opportunities: [], nextCursor: null, total: 0, facets: { platforms: [], unassigned: 0, shortlisted: 0, shortlistedFree: 0, ideas: 0, tabs: { review: 0, shortlisted: 0, snoozed: 0, planned: 0, history: 0 }, stale: 0 } });
  });

  it("lists and counts only this brand's ideas", async () => {
    const { ids } = await all("?status=all&platforms=instagram,facebook,pinterest,threads&unassigned=1");
    const theirs = new Set((await prisma.opportunity.findMany({ where: { brandId: other }, select: { id: true } })).map((o) => o.id));
    expect(ids.some((id) => theirs.has(id))).toBe(false);
    expect(ids).toHaveLength(130);
    const otherFacets = (await get("?status=all", other)).body.facets!;
    expect(otherFacets.ideas).toBe(COMBOS.length);
  });

  it("refuses made-up platforms, Meta, a bad status, limit or cursor with a 400", async () => {
    for (const q of ["?status=SHORTLISTED", "?platforms=meta", "?platforms=instagram,myspace", "?status=NEW", "?limit=500", "?cursor=zzz", "?unassigned=maybe"]) {
      const r = await get(q);
      expect(r.status, q).toBe(400);
    }
  });

  it("needs brand.read on this brand's workspace", async () => {
    who.userId = users.noRead;
    expect((await get("?status=open")).status).toBe(403);
    expect((await get()).status).toBe(403);
    who.userId = users.outsider;
    expect((await get("?status=open")).status).toBe(403);
    who.userId = users.writer;
    expect((await get("?status=open")).status).toBe(200);
  });

  it("shows an idea's catalogue products (this brand's, not archived, with Scout's reason) and its signals", async () => {
    const mine = await prisma.product.create({ data: { workspaceId: ws, brandId: empty, source: "MANUAL", title: "Oak bed", sku: "OB-1" } });
    const gone = await prisma.product.create({ data: { workspaceId: ws, brandId: empty, source: "MANUAL", title: "Old", archivedAt: new Date() } });
    const theirs = await prisma.product.create({ data: { workspaceId: ws, brandId: other, source: "MANUAL", title: "Theirs" } });
    await prisma.opportunity.create({
      data: { workspaceId: ws, brandId: empty, dedupeKey: "p1", title: "Bed care", summary: "s", angle: "a", reason: "r", decision: "HOLD", score: 50, timing: "Evergreen", channels: [],
        productIds: [theirs.id, gone.id, mine.id, "missing"], productReasons: { [mine.id]: "Solid oak needs oil" } },
    });
    type Row = { products: { id: string; title: string; sku: string | null; reason: string | null }[]; signals: { key: string }[] };
    for (const q of ["", "?status=all"]) {
      const [row] = (await get(q, empty)).body.opportunities as unknown as Row[];
      expect(row.products, q).toEqual([{ id: mine.id, title: "Oak bed", sku: "OB-1", imageUrl: null, reason: "Solid oak needs oil" }]);
      expect(row.signals.map((s) => s.key), q).toEqual(["product_fit", "evergreen", "needs_verification"]);
    }
    await prisma.opportunity.deleteMany({ where: { brandId: empty } });
    await prisma.product.deleteMany({ where: { id: { in: [mine.id, gone.id, theirs.id] } } });
  });
});

describe("someone who can't decide on ideas (a client reviewer)", () => {
  const as = async <T>(userId: string, run: () => Promise<T>): Promise<T> => {
    const before = who.userId;
    who.userId = userId;
    await resetRateLimit(limitKey("ideas-read", userId));
    try {
      return await run();
    } finally {
      who.userId = before;
    }
  };
  const count = (...statuses: OpportunityStatus[]) => seeded.filter((o) => statuses.includes(o.status)).length;

  it("never meets a dismissed idea in a list, and the counts leave it out", async () => {
    await as(users.reader, async () => {
      const everything = await all("?status=all", 40);
      expect(everything.ids.sort()).toEqual(expected(["NEW", "SHORTLISTED", "PLANNED"], sel()));
      expect(everything.first.total).toBe(130 - count("DISMISSED"));
      expect(everything.first.facets).toMatchObject({ ideas: 130 - count("DISMISSED"), unassigned: expected(["NEW", "SHORTLISTED", "PLANNED"], sel([], true)).length });
      for (const { key, count: n } of everything.first.facets!.platforms) expect(n).toBe(expected(["NEW", "SHORTLISTED", "PLANNED"], sel([key])).length);
      const history = await get("?status=history");
      expect(history.body).toMatchObject({ opportunities: [], total: 0, nextCursor: null });
      expect(history.body.facets!.tabs.history).toBe(0);
      expect((await get()).body.opportunities.some((o) => o.status === "DISMISSED")).toBe(false);
    });
    // The same list for someone who decides.
    const history = await get("?status=history");
    expect(history.body.total).toBe(count("DISMISSED"));
    expect(history.body.facets!.tabs.history).toBe(count("DISMISSED"));
    expect((await get()).body.opportunities.some((o) => o.status === "DISMISSED")).toBe(true);
  });

  it("can't open one, and one that became a post reads as planned", async () => {
    const [plain, posted] = await Promise.all(["plain", "posted"].map((k) => prisma.opportunity.create({ data: { workspaceId: ws, brandId: empty, dedupeKey: `hide-${k}`, title: k, summary: "s", angle: "a", reason: "r", decision: "RECOMMEND", channels: ["INSTAGRAM_POST"], score: 50, status: "DISMISSED" } })));
    await prisma.contentItem.create({ data: { workspaceId: ws, brandId: empty, title: "Its post", channel: "INSTAGRAM_POST", status: "PLANNED", opportunityId: posted.id } });
    const one = async (id: string) => {
      const res = await GET_ONE(new Request(`http://x/api/v1/workspaces/${ws}/brands/${empty}/opportunities/${id}`), { params: Promise.resolve({ workspaceId: ws, brandId: empty, opportunityId: id }) });
      return { status: res.status, idea: ((await res.json()) as { opportunity?: { status: string } }).opportunity?.status };
    };
    await as(users.reader, async () => {
      expect(await one(plain.id)).toEqual({ status: 404, idea: undefined });
      expect(await one(posted.id)).toEqual({ status: 200, idea: "PLANNED" });
    });
    expect(await one(plain.id)).toEqual({ status: 200, idea: "DISMISSED" });
    expect(await one(posted.id)).toEqual({ status: 200, idea: "DISMISSED" });
  });
});
