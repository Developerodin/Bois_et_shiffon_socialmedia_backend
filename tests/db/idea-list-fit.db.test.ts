import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import type { OpportunityStatus } from "@prisma/client";
import { resetRateLimit, limitKey } from "@/server/auth/rate-limit";
import { prisma } from "@/server/db/prisma";
import { IDEAS_READS_PER_MINUTE } from "@/server/content/opportunity-list";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/route";

/**
 * "Best first" (sort=fit), signal=product_fit and kind=expired through the real route and brand guard: 150 ideas over
 * the six tiers (advice, then a live catalogue product), paged at several sizes with no duplicates or gaps, tiers in
 * order and best's order inside each; product fit agreeing with the card's chip; "Window passed" agreeing with the
 * card; nothing from another brand; the read limit.
 */
let ws: string;
let brand: string;
let other: string;
let live: string;
let archived: string;
let theirs: string;
const DAY = 86_400_000;
const NOW = Date.now();
type Row = { id: string; status: OpportunityStatus; decision: "RECOMMEND" | "HOLD" | "REJECT"; score: number; createdAt: string; productIds: string[]; signals: { key: string }[] };
type Page = { opportunities: Row[]; nextCursor: string | null; total?: number };

const DECISIONS = ["RECOMMEND", "HOLD", "REJECT"] as const;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-idea-fit" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  other = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b2", displayName: "B2" } })).id;
  const reader = await prisma.role.create({ data: { workspaceId: ws, slug: "viewer", name: "viewer", permissions: ["brand.read", "content.create"] } });
  const u = await prisma.user.create({ data: { email: "reader@idea-fit.test", name: "reader" } });
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId: reader.id } });
  who.userId = u.id;
  const product = (b: string, title: string, archivedAt: Date | null = null) =>
    prisma.product.create({ data: { workspaceId: ws, brandId: b, source: "MANUAL", title, inStock: true, archivedAt } }).then((p) => p.id);
  live = await product(brand, "Oak table");
  archived = await product(brand, "Old chair", new Date());
  theirs = await product(other, "Their lamp");
  // Products by i % 5: live, archived only, another brand's, none, live + archived. Scores tie in fours.
  const products = (i: number) => [[live], [archived], [theirs], [], [archived, live]][i % 5]!;
  await prisma.opportunity.createMany({
    data: Array.from({ length: 150 }, (_, i) => ({
      workspaceId: ws, brandId: brand, dedupeKey: `f${i}`, title: `Idea ${i}`, summary: "s", angle: "a", reason: "r",
      decision: DECISIONS[i % 3]!, status: "NEW" as const, channels: ["INSTAGRAM_POST"], score: Math.floor(i / 4) % 10 * 10,
      createdAt: new Date(NOW - (i % 7) * DAY), productIds: products(i),
    })),
  });
  // Another brand's ideas every filter here would match, with the top score.
  await prisma.opportunity.createMany({
    data: [0, 1].map((i) => ({ workspaceId: ws, brandId: other, dedupeKey: `o${i}`, title: "theirs", summary: "s", angle: "a", reason: "r", decision: "RECOMMEND" as const, channels: [], score: 100, productIds: [theirs] })),
  });
});
beforeEach(() => resetRateLimit(limitKey("ideas-read", who.userId)));

const get = async (query: string, b = brand) => {
  const res = await GET(new Request(`http://x/api?${query}`), { params: Promise.resolve({ workspaceId: ws, brandId: b }) });
  return { status: res.status, body: (await res.json()) as Page & { detail?: string } };
};
async function all(query: string, limit: number) {
  const first = await get(`${query}&limit=${limit}`);
  expect(first.status, first.body.detail).toBe(200);
  const rows = [...first.body.opportunities];
  let cursor = first.body.nextCursor;
  for (let n = 0; cursor; n++) {
    expect(n).toBeLessThan(200);
    await resetRateLimit(limitKey("ideas-read", who.userId)); // limit=1 reads 150 pages: a fresh budget for each
    const next = await get(`${query}&limit=${limit}&cursor=${cursor}`);
    expect(next.status, next.body.detail).toBe(200);
    rows.push(...next.body.opportunities);
    cursor = next.body.nextCursor;
  }
  return { total: first.body.total, rows };
}
const fits = (r: Row) => r.productIds.includes(live);
const tierOf = (r: Row) => DECISIONS.indexOf(r.decision) * 2 + (fits(r) ? 0 : 1);

describe("sort=fit (Best first)", () => {
  it("pages every tier in order, best's order inside each, with no duplicates or gaps, at any page size", async () => {
    const want = (await prisma.opportunity.findMany({ where: { brandId: brand }, select: { id: true } })).map((o) => o.id).sort();
    for (const limit of [1, 7, 25, 100]) {
      const { total, rows } = await all("status=review&sort=fit", limit);
      const ids = rows.map((r) => r.id);
      expect(new Set(ids).size, `limit ${limit}`).toBe(ids.length);
      expect([...ids].sort(), `limit ${limit}`).toEqual(want);
      expect(total).toBe(150);
      for (let i = 1; i < rows.length; i++) {
        const [a, b] = [rows[i - 1]!, rows[i]!];
        expect(tierOf(a) <= tierOf(b), `limit ${limit} at ${i}`).toBe(true);
        if (tierOf(a) === tierOf(b)) expect(a.score > b.score || (a.score === b.score && (a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.id > b.id)))).toBe(true);
      }
      // All six tiers are there.
      expect(new Set(rows.map(tierOf)).size).toBe(6);
    }
  });

  it("ends cleanly when the last tiers are empty, and a cursor on a tier's last row moves on", async () => {
    const b = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b-ends", displayName: "E" } })).id;
    // RECOMMEND ideas only: tiers 2 to 5 are empty. Two fit, three not.
    await prisma.opportunity.createMany({
      data: Array.from({ length: 5 }, (_, i) => ({ workspaceId: ws, brandId: b, dedupeKey: `e${i}`, title: `E${i}`, summary: "s", angle: "a", reason: "r", decision: "RECOMMEND" as const, channels: [], score: 50 - i, productIds: i < 2 ? [live] : [] })),
    });
    // live is brand B's product, not this one's: nothing here fits, so all five are tier 1.
    const first = await get("status=review&sort=fit&limit=5", b);
    expect(first.body.opportunities).toHaveLength(5);
    expect(first.body.nextCursor).toBeNull();
    const two = await get("status=review&sort=fit&limit=2", b);
    const page2 = await get(`status=review&sort=fit&limit=2&cursor=${two.body.nextCursor}`, b);
    const page3 = await get(`status=review&sort=fit&limit=2&cursor=${page2.body.nextCursor}`, b);
    expect([...two.body.opportunities, ...page2.body.opportunities, ...page3.body.opportunities].map((o) => o.score)).toEqual([50, 49, 48, 47, 46]);
    expect(page3.body.nextCursor).toBeNull();
  });

  it("never lists another brand's ideas", async () => {
    const { rows } = await all("status=review&sort=fit", 100);
    expect(rows.some((r) => r.status && r.score === 100)).toBe(false);
  });
});

describe("signal=product_fit", () => {
  it("lists exactly the ideas whose card shows Strong product fit: this brand's live products only", async () => {
    const { rows } = await all("status=review", 100);
    const chip = rows.filter((r) => r.signals.some((s) => s.key === "product_fit")).map((r) => r.id).sort();
    const { rows: filtered, total } = await all("status=review&signal=product_fit", 100);
    expect(filtered.map((r) => r.id).sort()).toEqual(chip);
    expect(total).toBe(chip.length);
    expect(filtered.every(fits)).toBe(true);
    expect(chip.length).toBe(60); // i % 5 in {0, 4}
  });

  it("matches nothing when the brand has no live product its ideas name", async () => {
    const b = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b-none", displayName: "N" } })).id;
    await prisma.opportunity.create({ data: { workspaceId: ws, brandId: b, dedupeKey: "n", title: "n", summary: "s", angle: "a", reason: "r", decision: "RECOMMEND", channels: [], score: 1, productIds: [theirs, archived] } });
    const res = await get("status=review&signal=product_fit", b);
    expect(res.status).toBe(200);
    expect(res.body.opportunities).toEqual([]);
    expect((await get("status=review&sort=fit", b)).body.opportunities).toHaveLength(1);
  });
});

describe("kind=expired (History · Window passed)", () => {
  it("lists EXPIRED and open ideas past their window, not a held one; History without kind is unchanged", async () => {
    const b = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b-exp", displayName: "X" } })).id;
    const held = await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: b, requestId: "held-exp", source: "web-wizard", status: "REVIEW_IDEAS", input: {} } });
    const past = new Date(NOW - DAY);
    const make = (key: string, status: OpportunityStatus, extra: object = {}) =>
      prisma.opportunity.create({ data: { workspaceId: ws, brandId: b, dedupeKey: key, title: key, summary: "s", angle: "a", reason: "r", decision: "RECOMMEND", channels: [], score: 1, status, ...extra } }).then((o) => o.id);
    const expired = await make("expired", "EXPIRED");
    const shortPast = await make("short-past", "SHORTLISTED", { validUntil: past });
    const snoozedPast = await make("snoozed-past", "SNOOZED", { validUntil: past, snoozedUntil: new Date(NOW + DAY) });
    const heldPast = await make("held-past", "NEW", { validUntil: past, workflowId: held.id });
    const dismissed = await make("dismissed", "DISMISSED");
    const archivedIdea = await make("archived", "ARCHIVED");
    await make("open", "NEW", { validUntil: new Date(NOW + DAY) });
    const kind = await get("status=history&kind=expired&limit=100", b);
    expect(kind.status).toBe(200);
    expect(kind.body.opportunities.map((o) => o.id).sort()).toEqual([expired, shortPast, snoozedPast].sort());
    expect(kind.body.total).toBe(3);
    const history = await get("status=history&limit=100", b);
    expect(history.body.opportunities.map((o) => o.id).sort()).toEqual([expired, shortPast, snoozedPast, heldPast, dismissed, archivedIdea].sort());
  });
});

describe("the read limit", () => {
  it("answers 429 past 300 paged reads a minute per person, never on the legacy list", async () => {
    expect(IDEAS_READS_PER_MINUTE).toBe(300);
    let last = 0;
    const statuses: number[] = [];
    for (let i = 0; i < 301; i++) statuses.push((await get("status=planned&limit=1&facets=0")).status);
    expect(statuses.slice(0, 300).every((s) => s === 200)).toBe(true);
    last = statuses[300]!;
    expect(last).toBe(429);
    expect((await get("")).status).toBe(200);
  });
});
