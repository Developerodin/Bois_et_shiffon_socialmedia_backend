import { beforeAll, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import type { OpportunityStatus } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/route";

/**
 * GET opportunities' search, narrowing filters and sorts through the real route and brand guard: 130 ideas with many
 * evidence-date ties, every sort paged end to end, filters ANDed, nothing from another brand; the To review tab
 * without ideas a workflow holds; the stale facet.
 */
let ws: string;
let brand: string;
let other: string;
let mine: { product: string; archived: string };
let theirs: string;
const DAY = 86_400_000;
const NOW = Date.now();
const ago = (days: number) => new Date(NOW - days * DAY);
type Row = { id: string; status: OpportunityStatus; score: number; createdAt: string; evidenceAt: string; inWorkflow: boolean; title: string };
type Page = { opportunities: Row[]; nextCursor: string | null; total?: number; facets?: { tabs: Record<string, number>; stale: number } };
type Seed = { id: string; title: string; status: OpportunityStatus; channels: string[]; evidenceAt: Date; timing: string | null; productIds: string[] };
const seeded: Seed[] = [];

const STATUSES: OpportunityStatus[] = ["NEW", "SHORTLISTED", "NEW", "DISMISSED", "NEW"];
const CHANNELS = [["INSTAGRAM_POST"], ["INSTAGRAM_CAROUSEL", "FACEBOOK_POST"], ["PINTEREST_PIN"], ["INSTAGRAM_REEL"], ["YOUTUBE_VIDEO"], []];
const AGES = [1, 3, 10, 20, 45, 45, 45];
const TIMINGS = [null, "Evergreen", "late November", "Toute l'année", "ANY TIME of year"];

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-idea-narrow" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  other = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b2", displayName: "B2" } })).id;
  const reader = await prisma.role.create({ data: { workspaceId: ws, slug: "viewer", name: "viewer", permissions: ["brand.read", "content.create"] } });
  const u = await prisma.user.create({ data: { email: "reader@idea-narrow.test", name: "reader" } });
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId: reader.id } });
  who.userId = u.id;
  const product = (b: string, title: string, archivedAt: Date | null = null) =>
    prisma.product.create({ data: { workspaceId: ws, brandId: b, source: "MANUAL", title, inStock: true, archivedAt } }).then((p) => p.id);
  mine = { product: await product(brand, "Oak table"), archived: await product(brand, "Old chair", new Date()) };
  theirs = await product(other, "Their lamp");

  // 130 ideas: evidence ages repeat (45 days three times in seven), so the sorts on evidenceAt meet many ties.
  const data = Array.from({ length: 130 }, (_, i) => ({
    workspaceId: ws, brandId: brand, dedupeKey: `n${i}`, title: `Idea ${i}`, summary: "s", angle: "a", reason: "r", decision: "RECOMMEND" as const,
    status: STATUSES[i % STATUSES.length]!, channels: CHANNELS[i % CHANNELS.length]!, score: i % 4 * 10, evidenceAt: ago(AGES[i % AGES.length]!),
    timing: TIMINGS[i % TIMINGS.length]!, productIds: i % 10 === 0 ? [mine.product] : i % 10 === 1 ? [mine.archived] : i % 10 === 2 ? [theirs] : [],
  }));
  // Titles the search must take literally.
  Object.assign(data[0]!, { title: "50% off oak" });
  Object.assign(data[1]!, { title: "50 off oak" });
  Object.assign(data[2]!, { title: "a_b chairs" });
  Object.assign(data[3]!, { title: "axb chairs" });
  Object.assign(data[4]!, { title: "back\\slash sale" });
  Object.assign(data[5]!, { title: "BACKslash sale" });
  await prisma.opportunity.createMany({ data });
  seeded.push(...(await prisma.opportunity.findMany({ where: { brandId: brand }, select: { id: true, title: true, status: true, channels: true, evidenceAt: true, timing: true, productIds: true } })));
  // Another brand's ideas that every filter here would match.
  await prisma.opportunity.createMany({
    data: [0, 1].map((i) => ({ workspaceId: ws, brandId: other, dedupeKey: `o${i}`, title: "50% off oak", summary: "s", angle: "a", reason: "r", decision: "RECOMMEND" as const, channels: ["INSTAGRAM_CAROUSEL"], score: 99, timing: "evergreen", evidenceAt: ago(45), productIds: [theirs] })),
  });
});

const get = async (query: string, b = brand) => {
  const res = await GET(new Request(`http://x/api?${query}`), { params: Promise.resolve({ workspaceId: ws, brandId: b }) });
  return { status: res.status, body: (await res.json()) as Page & { detail?: string } };
};
/** Every page of a query, following nextCursor. */
async function all(query: string, limit = 9) {
  const first = await get(`${query}&limit=${limit}`);
  expect(first.status, first.body.detail).toBe(200);
  const rows = [...first.body.opportunities];
  let cursor = first.body.nextCursor;
  for (let n = 0; cursor; n++) {
    expect(n).toBeLessThan(100);
    const next = await get(`${query}&limit=${limit}&cursor=${cursor}`);
    expect(next.status, next.body.detail).toBe(200);
    rows.push(...next.body.opportunities);
    cursor = next.body.nextCursor;
  }
  return { total: first.body.total, rows, ids: rows.map((r) => r.id) };
}
const ids = (pred: (s: Seed) => boolean) => seeded.filter(pred).map((s) => s.id).sort();
const LEGACY: OpportunityStatus[] = ["NEW", "SHORTLISTED", "DISMISSED", "PLANNED"];

describe("sorts", () => {
  it("pages every sort end to end with no duplicates or gaps, in its order", async () => {
    for (const sort of ["best", "recent", "overlooked"] as const) {
      const { total, rows, ids: got } = await all(`status=all&sort=${sort}`);
      expect(new Set(got).size, sort).toBe(got.length);
      const want = sort === "overlooked" ? ids((s) => s.status === "NEW") : ids((s) => LEGACY.includes(s.status));
      expect([...got].sort(), sort).toEqual(want);
      expect(total, sort).toBe(want.length);
      for (let i = 1; i < rows.length; i++) {
        const [a, b] = [rows[i - 1]!, rows[i]!];
        if (sort === "best") expect(a.score >= b.score).toBe(true);
        if (sort === "recent") expect(a.evidenceAt > b.evidenceAt || (a.evidenceAt === b.evidenceAt && a.id > b.id)).toBe(true);
        if (sort === "overlooked") expect(a.evidenceAt < b.evidenceAt || (a.evidenceAt === b.evidenceAt && a.id < b.id)).toBe(true);
      }
    }
  });

  it("refuses a cursor from another sort, and reads a cursor from before sorts as best's", async () => {
    const recent = await get("status=all&sort=recent&limit=5");
    expect((await get(`status=all&sort=best&cursor=${recent.body.nextCursor}`)).status).toBe(400);
    expect((await get(`status=all&cursor=${recent.body.nextCursor}`)).status).toBe(400); // no sort is best
    const best = await get("status=all&limit=5");
    const old = JSON.parse(Buffer.from(best.body.nextCursor!, "base64url").toString()) as Record<string, unknown>;
    delete old.o;
    const legacy = Buffer.from(JSON.stringify(old)).toString("base64url");
    const viaOld = await get(`status=all&limit=5&cursor=${legacy}`);
    expect(viaOld.status).toBe(200);
    expect(viaOld.body.opportunities.map((o) => o.id)).toEqual((await get(`status=all&limit=5&cursor=${best.body.nextCursor}`)).body.opportunities.map((o) => o.id));
    expect((await get(`status=all&sort=recent&cursor=${legacy}`)).status).toBe(400);
  });
});

describe("search and filters", () => {
  it("searches titles case-insensitively, taking %, _ and \\ literally", async () => {
    const titles = async (q: string) => (await all(`status=all&q=${encodeURIComponent(q)}`)).rows.map((r) => r.title).sort();
    expect(await titles("50%")).toEqual(["50% off oak"]);
    expect(await titles("A_B")).toEqual(["a_b chairs"]);
    expect(await titles("k\\s")).toEqual(["back\\slash sale"]);
    expect(await titles("OAK")).toEqual(["50 off oak", "50% off oak"]); // and never the other brand's "50% off oak"
    expect((await get("status=all&q=%20%20")).body.total).toBe(ids((s) => LEGACY.includes(s.status)).length); // blank: no filter
  });

  it("filters by this brand's live product only: another brand's or an archived product matches nothing", async () => {
    expect((await all(`status=all&product=${mine.product}`)).ids.sort()).toEqual(ids((s) => LEGACY.includes(s.status) && s.productIds.includes(mine.product)));
    expect((await all(`status=all&product=${theirs}`)).ids).toEqual([]);
    expect((await all(`status=all&product=${mine.archived}`)).ids).toEqual([]);
    expect((await get("status=all&product=nope")).body.total).toBe(0);
  });

  it("filters by format (OR), ANDed with the platforms", async () => {
    const on = (s: Seed, ...ch: string[]) => s.channels.some((c) => ch.includes(c));
    expect((await all("status=all&format=carousel,video")).ids.sort()).toEqual(ids((s) => LEGACY.includes(s.status) && on(s, "INSTAGRAM_CAROUSEL", "YOUTUBE_VIDEO")));
    expect((await all("status=all&format=post")).ids.sort()).toEqual(ids((s) => LEGACY.includes(s.status) && on(s, "INSTAGRAM_POST", "FACEBOOK_POST")));
    // Facebook AND a carousel: only the ideas with both.
    expect((await all("status=all&platforms=facebook&format=carousel")).ids.sort()).toEqual(ids((s) => LEGACY.includes(s.status) && on(s, "FACEBOOK_POST") && on(s, "INSTAGRAM_CAROUSEL")));
    expect((await all("status=all&platforms=pinterest&format=reel")).ids).toEqual([]);
  });

  it("filters by freshness on evidenceAt: new up to 7 days, recent 8 to 30, stale older", async () => {
    const age = (s: Seed) => (NOW - s.evidenceAt.getTime()) / DAY;
    for (const [fresh, test] of [["new", (d: number) => d <= 7], ["recent", (d: number) => d > 7 && d <= 30], ["stale", (d: number) => d > 30]] as const) {
      const want = ids((s) => LEGACY.includes(s.status) && test(age(s)));
      expect(want.length, fresh).toBeGreaterThan(0);
      expect((await all(`status=all&fresh=${fresh}`)).ids.sort(), fresh).toEqual(want);
    }
  });

  it("filters evergreen ideas by the shared words, any case", async () => {
    const want = ids((s) => LEGACY.includes(s.status) && !!s.timing && s.timing !== "late November");
    expect((await all("status=all&timing=evergreen")).ids.sort()).toEqual(want);
  });

  it("ANDs every filter, and the total counts them all", async () => {
    const q = `status=all&format=post&fresh=new&timing=evergreen&sort=recent`;
    const want = ids((s) => LEGACY.includes(s.status) && s.channels.some((c) => c.endsWith("_POST")) && NOW - s.evidenceAt.getTime() <= 7 * DAY && !!s.timing && s.timing !== "late November");
    const { total, ids: got } = await all(q, 2);
    expect(got.sort()).toEqual(want);
    expect(total).toBe(want.length);
  });

  it("refuses a bad value with a 400 naming what it takes", async () => {
    for (const [q, word] of [["sort=worst", "sort"], ["fresh=old", "fresh"], ["timing=timely", "timing"], ["format=post,gif", "format"], ["format=", "format"], [`q=${"x".repeat(201)}`, "q"], [`product=${"p".repeat(65)}`, "product"]]) {
      const res = await get(`status=all&${q}`);
      expect(res.status, q).toBe(400);
      expect(res.body.detail, q).toMatch(new RegExp(`^${word}:`));
    }
  });
});

describe("the To review tab", () => {
  it("shows NEEDS_REFRESH, leaves out ideas a running workflow holds, and counts what it lists; stale counts what fresh=stale lists", async () => {
    const b = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b-review", displayName: "R" } })).id;
    const held = await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: b, requestId: "held-review", source: "web-wizard", status: "REVIEW_IDEAS", input: {} } });
    const done = await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: b, requestId: "done-review", source: "web-wizard", status: "DONE", input: {} } });
    const make = (key: string, status: OpportunityStatus, extra: object = {}) =>
      prisma.opportunity.create({ data: { workspaceId: ws, brandId: b, dedupeKey: key, title: key, summary: "s", angle: "a", reason: "r", decision: "RECOMMEND", channels: [], score: 1, status, ...extra } }).then((o) => o.id);
    const fresh = await make("fresh", "NEW");
    const old = await make("old", "NEW", { evidenceAt: ago(40) });
    const refresh = await make("refresh", "NEEDS_REFRESH", { evidenceAt: ago(100) });
    const heldNew = await make("held", "NEW", { workflowId: held.id, evidenceAt: ago(40) });
    const released = await make("released", "NEW", { workflowId: done.id });
    await make("short-old", "SHORTLISTED", { evidenceAt: ago(40) });
    await make("snoozed-old", "SNOOZED", { evidenceAt: ago(40), snoozedUntil: new Date(NOW + DAY) });
    const res = await get(`status=review&limit=100`, b);
    const listed = res.body.opportunities.map((o) => o.id).sort();
    expect(listed).toEqual([fresh, old, refresh, released].sort());
    expect(listed).not.toContain(heldNew);
    expect(res.body.opportunities.every((o) => !o.inWorkflow)).toBe(true);
    expect(res.body.total).toBe(4);
    expect(res.body.facets!.tabs.review).toBe(4);
    // stale is To review with fresh=stale: old and NEEDS_REFRESH ideas, not the held one, nor shortlisted or snoozed ones.
    expect(res.body.facets!.stale).toBe(2);
    const stale = await get(`status=review&fresh=stale`, b);
    expect(stale.body.opportunities.map((o) => o.id).sort()).toEqual([old, refresh].sort());
    expect(stale.body.total).toBe(res.body.facets!.stale);
    // The workflow ends: its idea is back in To review, and counted.
    await prisma.contentWorkflow.update({ where: { id: held.id }, data: { status: "DONE" } });
    const after = await get(`status=review&limit=100`, b);
    expect(after.body.opportunities.map((o) => o.id)).toContain(heldNew);
    expect([after.body.total, after.body.facets!.tabs.review, after.body.facets!.stale]).toEqual([5, 5, 3]);
  });
});
