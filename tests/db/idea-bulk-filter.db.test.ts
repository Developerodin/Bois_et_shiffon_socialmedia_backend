import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import type { OpportunityStatus } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { GET as LIST } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/route";
import { POST as BULK } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/bulk/route";
import { POST as FILTER } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/bulk-filter/route";
import { applyIdeaActionTx, idsDigest, settleIdeas } from "@/server/content/idea-lifecycle";
import { hitRateLimit, limitKey, resetRateLimit } from "@/server/auth/rate-limit";
import { IDEA_FILTER_BULK_MAX, IDEA_ROW_BUDGET, IDEA_ROWS_WINDOW_MS } from "@/shared";

/** Bulk on a filter ("All n matching"): preview and apply change the same group, all or none, through the real routes. */
let ws: string;
let users: Record<string, string> = {};
const DAY = 86_400_000;
let n = 0;

const newBrand = async () => (await prisma.brand.create({ data: { workspaceId: ws, slug: `b${++n}`, displayName: "B" } })).id;
const idea = async (brand: string, status: OpportunityStatus, extra: Record<string, unknown> = {}) =>
  (await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: `k${Math.random()}`, title: "T", summary: "s", angle: "a", reason: "r", decision: "RECOMMEND", channels: [], score: 50, status, ...extra } })).id;
const ideas = (brand: string, k: number, status: OpportunityStatus, extra: Record<string, unknown> = {}) => Promise.all(Array.from({ length: k }, () => idea(brand, status, extra)));
const params = (brand: string) => ({ params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
const post = (route: typeof FILTER, brand: string, body: unknown) => route(new Request("http://x", { method: "POST", body: JSON.stringify(body) }), params(brand));
type Answer = { ok?: boolean; count?: number; digest?: string; max?: number; batch?: string; detail?: string; type?: string; ids?: string[]; changed?: { id: string; from: string; snoozedUntil: string | null; dismissReason: string | null; validUntil: string | null }[] };
const call = async (brand: string, body: unknown) => {
  const res = await post(FILTER, brand, body);
  return { status: res.status, body: (await res.json()) as Answer };
};
const preview = (brand: string, filter: Record<string, string>, act: Record<string, unknown>) => call(brand, { filter, ...act, preview: true });
/** Preview, then apply exactly that group. */
const run = async (brand: string, filter: Record<string, string>, act: Record<string, unknown>) => {
  const p = await preview(brand, filter, act);
  expect(p.status).toBe(200);
  return { preview: p.body, apply: await call(brand, { filter, ...act, expectCount: p.body.count, digest: p.body.digest }) };
};
const statuses = async (ids: string[]) => (await prisma.opportunity.findMany({ where: { id: { in: ids } }, select: { status: true } })).map((r) => r.status);
const scopeOf = (brand: string) => ({ workspaceId: ws, brandId: brand, userId: users.editor! });

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-bulk-filter" } })).id;
  const editor = await prisma.role.create({ data: { workspaceId: ws, slug: "editor", name: "editor", permissions: ["brand.read", "content.create"] } });
  const viewer = await prisma.role.create({ data: { workspaceId: ws, slug: "viewer", name: "viewer", permissions: ["brand.read"] } });
  users = {};
  for (const [k, roleId] of [["editor", editor.id], ["viewer", viewer.id]] as const) {
    const u = await prisma.user.create({ data: { email: `${k}@bulk-filter.test`, name: k } });
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId } });
    users[k] = u.id;
  }
});

beforeEach(async () => {
  who.userId = users.editor!;
  for (const k of ["ideas-rows", "ideas-bulk", "ideas-bulk-filter", "ideas-bulk-filter-preview", "ideas-read"]) await resetRateLimit(limitKey(k, users.editor!));
});

describe("bulk on a filter", () => {
  it("applies exactly the previewed group, per action and tab, and the preview matches the write", async () => {
    const b = await newBrand();
    const fresh = await ideas(b, 3, "NEW");
    const kept = await ideas(b, 2, "SHORTLISTED");
    const r = await run(b, { status: "review", sort: "best" }, { action: "shortlist" });
    expect(r.preview).toMatchObject({ ok: true, preview: true, count: 3, max: IDEA_FILTER_BULK_MAX });
    expect(r.apply.status).toBe(200);
    expect(r.apply.body.changed!.map((c) => c.id).sort()).toEqual([...fresh].sort());
    expect(await statuses(fresh)).toEqual(["SHORTLISTED", "SHORTLISTED", "SHORTLISTED"]);
    // Shortlisted tab, dismissed with a reason: the 5 now there.
    const d = await run(b, { status: "shortlisted" }, { action: "dismiss", reason: "off brand" });
    expect(d.preview.count).toBe(5);
    expect(d.apply.body.changed).toHaveLength(5);
    expect(new Set(await statuses([...fresh, ...kept]))).toEqual(new Set(["DISMISSED"]));
    // Nothing left to change: count 0, and applying it changes nothing.
    const none = await run(b, { status: "shortlisted" }, { action: "dismiss" });
    expect(none.preview.count).toBe(0);
    expect(none.apply.body.changed).toEqual([]);
  });

  it("combines filters, matches the list's total, and leaves held, planned and past-window ideas out", async () => {
    const b = await newBrand();
    const wf = await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: b, requestId: "held", source: "web-wizard", status: "REVIEW_IDEAS", input: {} } });
    const reel = await ideas(b, 2, "NEW", { channels: ["INSTAGRAM_REEL"], title: "Linen summer" });
    await idea(b, "NEW", { channels: ["INSTAGRAM_REEL"], title: "Wool winter" }); // q filters it out
    await idea(b, "NEW", { channels: ["INSTAGRAM_CAROUSEL"], title: "Linen summer" }); // format filters it out
    const held = await idea(b, "NEW", { channels: ["INSTAGRAM_REEL"], title: "Linen summer", workflowId: wf.id });
    const filter = { status: "review", format: "reel", q: "linen" };
    const listed = (await (await LIST(new Request(`http://x/api?${new URLSearchParams({ ...filter, limit: "10" })}`), params(b))).json()) as { total: number; opportunities: { id: string }[] };
    const r = await run(b, filter, { action: "archive" });
    expect(r.preview.count).toBe(2);
    expect(listed.opportunities.map((o) => o.id).sort()).toEqual([...reel].sort()); // the list shows the same group
    expect(r.apply.body.changed!.map((c) => c.id).sort()).toEqual([...reel].sort());
    expect(await statuses([held])).toEqual(["NEW"]);
    // A revive leaves out ideas whose window has passed.
    const b2 = await newBrand();
    const live = await idea(b2, "DISMISSED");
    await idea(b2, "DISMISSED", { validUntil: new Date(Date.now() - DAY) });
    const back = await run(b2, { status: "history" }, { action: "restore" });
    expect(back.preview.count).toBe(1);
    expect(back.apply.body.changed!.map((c) => c.id)).toEqual([live]);
  });

  it("Overlooked: the preview counts what the list shows", async () => {
    const b = await newBrand();
    await ideas(b, 3, "NEW", { evidenceAt: new Date(Date.now() - 20 * DAY), createdAt: new Date(Date.now() - 20 * DAY) });
    await ideas(b, 2, "NEW");
    const listed = (await (await LIST(new Request(`http://x/api?status=review&sort=overlooked&limit=10&facets=1`), params(b))).json()) as { total: number };
    const p = await preview(b, { status: "review", sort: "overlooked" }, { action: "archive" });
    expect(p.body.count).toBe(listed.total);
  });

  it("refuses the apply when the group changed: another digest at the same count, or another count", async () => {
    const b = await newBrand();
    const [a] = await ideas(b, 2, "NEW");
    const p = await preview(b, { status: "review" }, { action: "archive" });
    // One leaves the group and another joins: same count, another digest.
    await prisma.opportunity.update({ where: { id: a! }, data: { status: "ARCHIVED" } });
    await idea(b, "NEW");
    const same = await call(b, { filter: { status: "review" }, action: "archive", expectCount: p.body.count, digest: p.body.digest });
    expect(same.status).toBe(409);
    expect(same.body).toMatchObject({ detail: "The group changed", count: 2 });
    expect(same.body.digest).toMatch(/^[0-9a-f]{64}$/);
    const fewer = await call(b, { filter: { status: "review" }, action: "archive", expectCount: 3, digest: same.body.digest });
    expect(fewer.status).toBe(409);
    expect(fewer.body.count).toBe(2);
    expect(await prisma.opportunity.count({ where: { brandId: b, status: "ARCHIVED" } })).toBe(1); // nothing else changed
  });

  it("over the cap: 422 with the real count, on preview and apply", async () => {
    const b = await newBrand();
    await prisma.opportunity.createMany({ data: Array.from({ length: IDEA_FILTER_BULK_MAX + 3 }, (_, i) => ({ workspaceId: ws, brandId: b, dedupeKey: `cap${i}`, title: "T", summary: "s", angle: "a", reason: "r", decision: "RECOMMEND" as const, channels: [], score: 50, status: "NEW" as const })) });
    const p = await preview(b, { status: "review" }, { action: "archive" });
    expect(p.status).toBe(422);
    expect(p.body).toMatchObject({ type: "https://api.brandpilot/errors/bulk-too-many", count: IDEA_FILTER_BULK_MAX + 3 });
    const a = await call(b, { filter: { status: "review" }, action: "archive", expectCount: IDEA_FILTER_BULK_MAX, digest: "0".repeat(64) });
    expect(a.status).toBe(422);
    expect(a.body.count).toBe(IDEA_FILTER_BULK_MAX + 3);
  });

  it("never counts or changes another brand's ideas", async () => {
    const b = await newBrand();
    const other = await newBrand();
    const theirs = await ideas(other, 3, "NEW");
    await ideas(b, 1, "NEW");
    const r = await run(b, { status: "review" }, { action: "dismiss" });
    expect(r.preview.count).toBe(1);
    expect(await statuses(theirs)).toEqual(["NEW", "NEW", "NEW"]);
  });

  it("audits each idea with byFilter and one batch, plus one bulk_filter event with the filter; changed carries Undo's values", async () => {
    const b = await newBrand();
    const until = new Date(Date.now() + 5 * DAY);
    const valid = new Date(Date.now() + 9 * DAY);
    const ids = await ideas(b, 2, "SNOOZED", { snoozedUntil: until, validUntil: valid });
    const r = await run(b, { status: "snoozed" }, { action: "dismiss", reason: "later no" });
    const batch = r.apply.body.batch!;
    expect(r.apply.body.changed).toEqual(expect.arrayContaining(ids.map((id) => ({ id, from: "SNOOZED", snoozedUntil: until.toISOString(), dismissReason: null, validUntil: valid.toISOString() }))));
    const events = await prisma.auditEvent.findMany({ where: { entityId: { in: ids } } });
    expect(events).toHaveLength(2);
    for (const e of events) expect(e.metadata).toMatchObject({ from: "SNOOZED", to: "DISMISSED", reason: "later no", bulk: true, byFilter: true, batch });
    const runs = await prisma.auditEvent.findMany({ where: { action: "opportunity.bulk_filter", brandId: b } });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.metadata).toMatchObject({ batch, filter: { status: "snoozed" }, action: "dismiss", count: 2 });
  });

  it("two applies of the same group at once: one wins, the other changes nothing", async () => {
    const b = await newBrand();
    await ideas(b, 30, "NEW");
    const p = await preview(b, { status: "review" }, { action: "archive" });
    const body = { filter: { status: "review" }, action: "archive", expectCount: p.body.count, digest: p.body.digest };
    const [x, y] = await Promise.all([call(b, body), call(b, body)]);
    const won = [x, y].filter((r) => r.status === 200 && r.body.changed!.length === 30);
    expect(won).toHaveLength(1);
    const lost = x === won[0] ? y : x;
    expect(lost.status === 409 || (lost.status === 200 && lost.body.changed!.length === 0)).toBe(true);
    expect(await prisma.auditEvent.count({ where: { action: "opportunity.bulk_filter", brandId: b } })).toBe(1);
  });

  it("a row moved or snoozed by someone else between the read and the lock: 409, nothing changed, their date kept", async () => {
    const b = await newBrand();
    const ids = await ideas(b, 3, "SNOOZED", { snoozedUntil: new Date(Date.now() + DAY) });
    const p = await preview(b, { status: "snoozed" }, { action: "snooze", until: "next_week" });
    expect(p.body.count).toBe(3);
    // Someone else moves one out of the group: the next read sees another group.
    const theirs = new Date(Date.now() + 30 * DAY);
    await prisma.opportunity.update({ where: { id: ids[0]! }, data: { status: "SHORTLISTED", snoozedUntil: theirs } });
    const r = await call(b, { filter: { status: "snoozed" }, action: "snooze", until: "next_week", expectCount: 3, digest: p.body.digest });
    expect(r.status).toBe(409);
    expect((await prisma.opportunity.findUniqueOrThrow({ where: { id: ids[0]! } })).snoozedUntil).toEqual(theirs);
    // Between the read and the lock: the group as read says SNOOZED, but one is NEW under the lock.
    await prisma.opportunity.update({ where: { id: ids[1]! }, data: { status: "NEW" } });
    const stale = new Map(ids.slice(1).map((id) => [id, "SNOOZED" as const]));
    await expect(prisma.$transaction((tx) => applyIdeaActionTx(tx, scopeOf(b), ids.slice(1), { action: "archive" }, { now: new Date(), holding: [], snoozedUntil: null, expectStatus: stale }))).rejects.toThrow("The group changed");
    expect(await statuses([ids[2]!])).toEqual(["SNOOZED"]);
    // Snoozed by someone else meanwhile (read as NEW): refused, their date kept.
    const mine = await idea(b, "NEW");
    const date = new Date(Date.now() + 40 * DAY);
    await prisma.opportunity.update({ where: { id: mine }, data: { status: "SNOOZED", snoozedUntil: date } });
    await expect(prisma.$transaction((tx) => applyIdeaActionTx(tx, scopeOf(b), [mine], { action: "snooze", until: "next_week" }, { now: new Date(), holding: [], snoozedUntil: new Date(Date.now() + 7 * DAY), expectStatus: new Map([[mine, "NEW" as const]]) }))).rejects.toThrow("The group changed");
    expect((await prisma.opportunity.findUniqueOrThrow({ where: { id: mine } })).snoozedUntil).toEqual(date);
  });

  it("charges the shared row budget: past it a 429, a refused request isn't charged, and Undo has headroom", async () => {
    const b = await newBrand();
    const ids = await ideas(b, 3, "NEW");
    const key = limitKey("ideas-rows", users.editor!);
    await hitRateLimit(key, IDEA_ROW_BUDGET, IDEA_ROWS_WINDOW_MS, IDEA_ROW_BUDGET - 2);
    const over = await run(b, { status: "review" }, { action: "archive" });
    expect(over.apply.status).toBe(429);
    expect(over.apply.body.detail).toBe("Row limit: at most 2,000 ideas changed in bulk every 10 minutes; try again later");
    expect(await statuses(ids)).toEqual(["NEW", "NEW", "NEW"]);
    // The bulk route shares it; its refusal wasn't charged either: 2 still fit.
    const two = await post(BULK, b, { ids: ids.slice(0, 2), action: "archive" });
    expect(two.status).toBe(200);
    expect((await post(BULK, b, { ids: [ids[2]], action: "archive" })).status).toBe(429);
    // Undo (expect) may go past the budget.
    const undo = await post(BULK, b, { ids: ids.slice(0, 2), action: "restore", expect: "ARCHIVED" });
    expect(undo.status).toBe(200);
    // The request limit says a minute; the row limit says later.
    for (let i = 0; i < 30; i++) await hitRateLimit(limitKey("ideas-bulk-filter-preview", users.editor!), 30, 60_000);
    const limited = await preview(b, { status: "review" }, { action: "archive" });
    expect(limited.status).toBe(429);
    expect(limited.body.detail).toMatch(/a minute/);
  });

  it("refuses a body outside the contract, and a person without content.create", async () => {
    const b = await newBrand();
    for (const body of [
      { filter: { status: "planned" }, action: "archive", preview: true },
      { filter: { status: "review", cursor: "x" }, action: "archive", preview: true },
      { filter: { status: "review", limit: "5" }, action: "archive", preview: true },
      { filter: { sort: "best" }, action: "archive", preview: true },
      { filter: { status: "review" }, action: "archive", expect: "NEW", preview: true },
      { filter: { status: "review" }, action: "archive", extra: 1, preview: true },
      { filter: { status: "review" }, action: "archive" },
      { filter: { status: "review" }, action: "archive", expectCount: 1, digest: "xyz" },
      { filter: { status: "review" }, action: "explode", preview: true },
      { filter: { status: "review", format: "nope" }, action: "archive", preview: true },
    ]) expect((await call(b, body)).status, JSON.stringify(body)).toBe(422);
    expect((await preview(b, { status: "review", platforms: "instagram", unassigned: "1" }, { action: "archive" })).status).toBe(200);
    who.userId = users.viewer!;
    expect((await preview(b, { status: "review" }, { action: "archive" })).status).toBe(403);
  });

  it("the sweep skips rows a held apply has locked", async () => {
    const b = await newBrand();
    const ids = await ideas(b, 2, "NEW", { validUntil: new Date(Date.now() - DAY) });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const tx = prisma.$transaction(async (t) => {
      await t.$queryRaw`SELECT id FROM "Opportunity" WHERE id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
      locked();
      await held;
    }, { timeout: 10_000 });
    await isLocked;
    const out = await settleIdeas({ workspaceId: ws, brandId: b });
    release();
    await tx;
    expect(out.expired).toBe(0);
    expect(await statuses(ids)).toEqual(["NEW", "NEW"]);
  });

  it("measures 500 ideas inside the transaction timeout", async () => {
    const b = await newBrand();
    await prisma.opportunity.createMany({ data: Array.from({ length: IDEA_FILTER_BULK_MAX }, (_, i) => ({ workspaceId: ws, brandId: b, dedupeKey: `m${i}`, title: "T", summary: "s", angle: "a", reason: "r", decision: "RECOMMEND" as const, channels: [], score: 50, status: "NEW" as const })) });
    const p = await preview(b, { status: "review" }, { action: "archive" });
    const t = performance.now();
    const r = await call(b, { filter: { status: "review" }, action: "archive", expectCount: p.body.count, digest: p.body.digest });
    const ms = performance.now() - t;
    console.log(`bulk-filter apply, 500 ideas: ${Math.round(ms)} ms`);
    expect(r.body.changed).toHaveLength(IDEA_FILTER_BULK_MAX);
    expect(ms).toBeLessThan(5000);
    expect(idsDigest(["b", "a"])).toBe(idsDigest(["a", "b"]));
  });
});
