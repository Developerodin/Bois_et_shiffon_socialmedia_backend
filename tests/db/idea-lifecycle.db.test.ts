import { beforeAll, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import type { OpportunityStatus, Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { GET as LIST } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/route";
import { GET as ONE, PATCH } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/[opportunityId]/route";
import { POST as BULK } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/bulk/route";
import { ideaDecisionSummary, settleIdeas } from "@/server/content/idea-lifecycle";

/** The idea lifecycle through the real routes and brand guard: actions, bulk, tabs, the sweep, isolation. */
let ws: string;
let brand: string;
let other: string;
const users: Record<string, string> = {};
const DAY = 86_400_000;

const idea = async (status: OpportunityStatus, extra: Record<string, unknown> = {}, b = brand) =>
  (await prisma.opportunity.create({ data: { workspaceId: ws, brandId: b, dedupeKey: `k${Math.random()}`, title: "T", summary: "s", angle: "a", reason: "r", decision: "RECOMMEND", channels: [], score: 50, status, ...extra } })).id;
const statusOf = async (id: string) => (await prisma.opportunity.findUniqueOrThrow({ where: { id } })).status;
const params = (opportunityId?: string) => ({ params: Promise.resolve({ workspaceId: ws, brandId: brand, ...(opportunityId ? { opportunityId } : {}) }) });
const patch = (id: string, body: unknown) => PATCH(new Request("http://x", { method: "PATCH", body: JSON.stringify(body) }), params(id) as never);
const bulk = (body: unknown) => BULK(new Request("http://x", { method: "POST", body: JSON.stringify(body) }), params());
const list = async (q: string) => (await (await LIST(new Request(`http://x/api?${q}`), params())).json()) as { opportunities: { id: string; dismissReason?: string; score?: number; postIds?: string[] }[]; facets?: { tabs: Record<string, number> } };

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-idea-life" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  other = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b2", displayName: "B2" } })).id;
  const editor = await prisma.role.create({ data: { workspaceId: ws, slug: "editor", name: "editor", permissions: ["brand.read", "content.create"] } });
  const reviewer = await prisma.role.create({ data: { workspaceId: ws, slug: "viewer", name: "viewer", permissions: ["brand.read"] } });
  for (const [k, roleId] of [["editor", editor.id], ["reviewer", reviewer.id]] as const) {
    const u = await prisma.user.create({ data: { email: `${k}@idea-life.test`, name: k } });
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId } });
    users[k] = u.id;
  }
  who.userId = users.editor!;
});

describe("idea lifecycle", () => {
  it("snoozes until 09:00 brand time, shows it as Snoozed, then To review once the date comes; the sweep catches up", async () => {
    const id = await idea("NEW");
    expect((await patch(id, { action: "snooze", until: "tomorrow" })).status).toBe(200);
    const row = await prisma.opportunity.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe("SNOOZED");
    expect(row.statusByUserId).toBe(users.editor);
    expect(row.snoozedUntil!.toISOString().slice(11, 16)).toBe("09:00"); // UTC brand (no zone set)
    expect((await list("status=snoozed")).opportunities.map((o) => o.id)).toContain(id);
    // Its date comes: read as To review before any sweep.
    await prisma.opportunity.update({ where: { id }, data: { snoozedUntil: new Date(Date.now() - 1000) } });
    expect((await list("status=review")).opportunities.map((o) => o.id)).toContain(id);
    expect((await list("status=snoozed")).opportunities.map((o) => o.id)).not.toContain(id);
    const first = await settleIdeas({ workspaceId: ws, brandId: brand });
    expect(first.woke).toBeGreaterThanOrEqual(1);
    expect(await statusOf(id)).toBe("NEW");
    expect((await prisma.opportunity.findUniqueOrThrow({ where: { id } })).statusByUserId).toBe(users.editor); // the sweep never rewrites who decided
    expect((await settleIdeas({ workspaceId: ws, brandId: brand })).woke).toBe(0); // idempotent
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { entityId: id, actorUserId: null } });
    expect(audit.metadata).toMatchObject({ from: "SNOOZED", to: "NEW", sweep: true });
    expect((await patch(id, { action: "snooze", until: "2020-01-01" })).status).toBe(422);
  });

  it("expires a time-sensitive idea after validUntil (History), never a planned or undated one, and refuses to revive it", async () => {
    const past = new Date(Date.now() - DAY);
    const timely = await idea("SHORTLISTED", { timingKind: "TIMELY", validUntil: past });
    const planned = await idea("PLANNED", { timingKind: "TIMELY", validUntil: past });
    const undated = await idea("NEW", { timingKind: "UNKNOWN", evidenceAt: new Date(Date.now() - 400 * DAY) });
    expect((await list("status=history")).opportunities.map((o) => o.id)).toContain(timely);
    await settleIdeas({ workspaceId: ws, brandId: brand });
    expect(await statusOf(timely)).toBe("EXPIRED");
    expect(await statusOf(planned)).toBe("PLANNED");
    expect(await statusOf(undated)).toBe("NEW"); // UNKNOWN timing neither expires nor asks for a re-check
    expect((await patch(timely, { action: "restore" })).status).toBe(409);
    expect((await patch(timely, { action: "archive" })).status).toBe(200);
  });

  it("leaves alone an idea planned between the sweep's read and its write, and rolls that batch back", async () => {
    const b = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b-sweep-race", displayName: "R" } })).id;
    const past = new Date(Date.now() - DAY);
    const planned = await idea("SHORTLISTED", { timingKind: "TIMELY", validUntil: past }, b);
    const bystander = await idea("NEW", { timingKind: "TIMELY", validUntil: past }, b);
    // The sweep's first batch (expiry): once it has read its rows, the Planner marks one PLANNED on another connection.
    const real = prisma.$transaction.bind(prisma) as (fn: (tx: Prisma.TransactionClient) => Promise<unknown>) => Promise<unknown>;
    let read = 0;
    const spy = vi.spyOn(prisma, "$transaction").mockImplementationOnce(((fn: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
      real((tx) => {
        const opportunity = new Proxy(tx.opportunity, {
          get: (t, k) => {
            const v = Reflect.get(t, k) as unknown;
            if (k !== "findMany") return typeof v === "function" ? v.bind(t) : v;
            return async (args: Prisma.OpportunityFindManyArgs) => {
              const rows = await t.findMany(args);
              read++;
              await prisma.opportunity.update({ where: { id: planned }, data: { status: "PLANNED" } });
              return rows;
            };
          },
        });
        return fn(new Proxy(tx, { get: (t, k) => (k === "opportunity" ? opportunity : Reflect.get(t, k)) }));
      })) as never);
    try {
      await expect(settleIdeas({ workspaceId: ws, brandId: b })).rejects.toThrow(/changed meanwhile/);
    } finally {
      spy.mockRestore();
    }
    expect(read).toBe(1);
    // Planned stays planned; the batch's other idea wasn't expired either, and nothing was audited.
    expect([await statusOf(planned), await statusOf(bystander)]).toEqual(["PLANNED", "NEW"]);
    expect(await prisma.auditEvent.count({ where: { entityId: { in: [planned, bystander] } } })).toBe(0);
    // The next sweep expires the other one and still leaves the planned idea alone.
    expect((await settleIdeas({ workspaceId: ws, brandId: b })).expired).toBe(1);
    expect([await statusOf(planned), await statusOf(bystander)]).toEqual(["PLANNED", "EXPIRED"]);
  });

  it("asks evergreen ideas with old evidence for a re-check; keep as is vouches for them", async () => {
    const id = await idea("NEW", { timingKind: "EVERGREEN", evidenceAt: new Date(Date.now() - 100 * DAY) });
    await settleIdeas({ workspaceId: ws, brandId: brand });
    expect(await statusOf(id)).toBe("NEEDS_REFRESH");
    expect((await list("status=review")).opportunities.map((o) => o.id)).toContain(id);
    expect((await patch(id, { action: "restore" })).status).toBe(200);
    await settleIdeas({ workspaceId: ws, brandId: brand });
    expect(await statusOf(id)).toBe("NEW");
  });

  it("keeps a dismissed idea dismissed, with who, when and a one-line reason; the sweep and the legacy list leave it as is", async () => {
    const id = await idea("NEW");
    expect((await patch(id, { action: "dismiss", reason: "Off brand\nfor us" })).status).toBe(200);
    await settleIdeas({ workspaceId: ws, brandId: brand });
    const row = await prisma.opportunity.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: "DISMISSED", dismissReason: "Off brand for us", statusByUserId: users.editor });
    expect((await list("status=history")).opportunities.map((o) => o.id)).toContain(id);
    expect((await list("status=review")).opportunities.map((o) => o.id)).not.toContain(id);
    // Scout's dedupe key is unique per brand, so the same idea found again can't come back as a new row.
    await expect(prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: row.dedupeKey, title: "T", summary: "s", angle: "a", reason: "r", decision: "RECOMMEND", channels: [], score: 1 } })).rejects.toThrow();
    // A legacy body still works.
    expect((await patch(id, { status: "NEW" })).status).toBe(200);
  });

  it("traces a planned idea to its posts and locks it", async () => {
    const id = await idea("PLANNED");
    const post = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, opportunityId: id, title: "P", channel: "INSTAGRAM_POST" } });
    const one = (await (await ONE(new Request("http://x"), params(id) as never)).json()) as { posts: { id: string }[] };
    expect(one.posts.map((p) => p.id)).toEqual([post.id]);
    expect((await list("status=planned")).opportunities.find((o) => o.id === id)?.postIds).toEqual([post.id]);
    expect((await patch(id, { status: "DISMISSED" })).status).toBe(404); // legacy answer
    expect((await patch(id, { action: "dismiss" })).status).toBe(409);
  });

  it("caps bulk, and changes all or none", async () => {
    expect((await bulk({ action: "shortlist", ids: Array.from({ length: 101 }, (_, i) => `x${i}`) })).status).toBe(422);
    const a = await idea("NEW");
    const b = await idea("NEW");
    const planned = await idea("PLANNED");
    const refused = await bulk({ action: "dismiss", ids: [a, b, planned] });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { ids: string[] }).ids).toEqual([planned]);
    expect([await statusOf(a), await statusOf(b)]).toEqual(["NEW", "NEW"]);
    const done = (await (await bulk({ action: "shortlist", ids: [a, b, a] })).json()) as { ok: boolean; changed: { id: string; from: string }[] };
    expect(done.ok).toBe(true);
    expect(done.changed).toHaveLength(2);
    expect(done.changed).toEqual(expect.arrayContaining([{ id: a, from: "NEW" }, { id: b, from: "NEW" }]));
    expect(await prisma.auditEvent.count({ where: { entityId: { in: [a, b] }, action: "opportunity.shortlisted", metadata: { path: ["bulk"], equals: true } } })).toBe(2);
    // A retry changes nothing more.
    expect(await (await bulk({ action: "shortlist", ids: [a, b] })).json()).toEqual({ ok: true, changed: [] });
  });

  it("names each changed idea's previous status, so Undo can put a mixed selection back", async () => {
    const fresh = await idea("NEW");
    const kept = await idea("SHORTLISTED");
    const snoozed = await idea("SNOOZED", { snoozedUntil: new Date(Date.now() + DAY) });
    const res = (await (await bulk({ action: "dismiss", ids: [fresh, kept, snoozed] })).json()) as { changed: { id: string; from: string }[] };
    expect(res.changed).toEqual(expect.arrayContaining([{ id: fresh, from: "NEW" }, { id: kept, from: "SHORTLISTED" }, { id: snoozed, from: "SNOOZED" }]));
    expect(res.changed).toHaveLength(3);
    // Undo: each back to what it was.
    expect((await (await bulk({ action: "restore", ids: [fresh] })).json()) as object).toMatchObject({ changed: [{ id: fresh, from: "DISMISSED" }] });
    expect((await bulk({ action: "shortlist", ids: [kept] })).status).toBe(200);
    expect([await statusOf(fresh), await statusOf(kept)]).toEqual(["NEW", "SHORTLISTED"]);
  });

  it("refuses ideas a workflow holds, for every action", async () => {
    const wf = await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: brand, requestId: "held", source: "web-wizard", status: "REVIEW_IDEAS", input: {} } });
    const id = await idea("NEW", { workflowId: wf.id });
    for (const action of ["shortlist", "dismiss", "archive"]) expect((await patch(id, { action })).status).toBe(409);
    expect(await statusOf(id)).toBe("NEW");
  });

  it("isolates brands: another brand's id reads as missing, with no change and no audit", async () => {
    const theirs = await idea("NEW", {}, other);
    const res = await bulk({ action: "dismiss", ids: [theirs] });
    expect(res.status).toBe(404);
    expect(await statusOf(theirs)).toBe("NEW");
    expect(await prisma.auditEvent.count({ where: { entityId: theirs } })).toBe(0);
    expect((await list("status=all")).opportunities.map((o) => o.id)).not.toContain(theirs);
  });

  it("isolates workspaces: another workspace's idea reads as missing, and an outsider can't act here", async () => {
    const ws2 = (await prisma.workspace.create({ data: { name: "W2", slug: "w2-idea-life" } })).id;
    const b2 = (await prisma.brand.create({ data: { workspaceId: ws2, slug: "b", displayName: "B" } })).id;
    const theirs = (await prisma.opportunity.create({ data: { workspaceId: ws2, brandId: b2, dedupeKey: "x", title: "T", summary: "s", angle: "a", reason: "r", decision: "RECOMMEND", channels: [], score: 1 } })).id;
    expect((await bulk({ action: "dismiss", ids: [theirs] })).status).toBe(404);
    expect(await statusOf(theirs)).toBe("NEW");
    const r2 = await prisma.role.create({ data: { workspaceId: ws2, slug: "editor", name: "editor", permissions: ["brand.read", "content.create"] } });
    const outsider = await prisma.user.create({ data: { email: "outsider@idea-life.test", name: "o" } });
    await prisma.workspaceMember.create({ data: { workspaceId: ws2, userId: outsider.id, roleId: r2.id } });
    const mine = await idea("NEW");
    who.userId = outsider.id;
    try {
      expect((await bulk({ action: "dismiss", ids: [mine] })).status).toBe(403);
    } finally {
      who.userId = users.editor!;
    }
    expect(await statusOf(mine)).toBe("NEW");
  });

  it("hides the dismissal reason and decider from a reviewer without content.create (score stays), and refuses their actions", async () => {
    const id = await idea("NEW");
    await patch(id, { action: "dismiss", reason: "why" });
    who.userId = users.reviewer!;
    try {
      const row = (await list("status=history")).opportunities.find((o) => o.id === id)!;
      expect(row.dismissReason).toBeUndefined();
      expect(row.score).toBe(50);
      expect((await patch(id, { action: "restore" })).status).toBe(403);
    } finally {
      who.userId = users.editor!;
    }
  });

  it("counts each tab with its own predicate, and the legacy list never returns a lifecycle status", async () => {
    const page = await list("status=review");
    const tabs = page.facets!.tabs;
    expect(tabs.review).toBe((await list("status=review&limit=100")).opportunities.length);
    const legacy = (await (await LIST(new Request("http://x/api"), params())).json()) as { opportunities: { status: string }[] };
    expect(legacy.opportunities.every((o) => ["NEW", "SHORTLISTED", "DISMISSED", "PLANNED"].includes(o.status))).toBe(true);
  });
});

describe("ideaDecisionSummary", () => {
  it("counts people's decisions per product and channel, archive apart from dismiss, with recent reasons", async () => {
    const since = new Date();
    const a = await idea("NEW", { productIds: ["p1"], channels: ["INSTAGRAM_POST"] });
    const b = await idea("NEW", { productIds: ["p1"], channels: ["PINTEREST_PIN"] });
    const c = await idea("NEW", { productIds: ["p2"] });
    await patch(a, { action: "dismiss", reason: "too pricey" });
    await patch(b, { action: "archive" });
    await patch(c, { action: "snooze", until: "next_week" });
    const s = await ideaDecisionSummary({ workspaceId: ws, brandId: brand }, since);
    expect(s.byProduct.p1).toMatchObject({ DISMISSED: 1, ARCHIVED: 1, SHORTLISTED: 0 });
    expect(s.byChannel.INSTAGRAM_POST?.DISMISSED).toBe(1);
    expect(s.dismissReasons[0]).toMatchObject({ reason: "too pricey" });
    expect(s.snoozeDays).toBeGreaterThan(6);
    expect((await ideaDecisionSummary({ workspaceId: ws, brandId: other }, since)).total.DISMISSED).toBe(0);
  });
});
