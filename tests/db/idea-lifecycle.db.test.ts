import { beforeAll, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import type { OpportunityStatus } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { GET as LIST } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/route";
import { GET as ONE, PATCH } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/[opportunityId]/route";
import { POST as BULK } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/bulk/route";
import { ideaDecisionSummary, settleIdeas } from "@/server/content/idea-lifecycle";
import { ideasInWorkflow, liveIdea, notHeldIdeas } from "@/server/content/workflow-ideas";
import { hitRateLimit, limitKey, resetRateLimit } from "@/server/auth/rate-limit";
import { IDEA_PLANNABLE, IDEA_STATUSES, IDEA_TABS, ideaPlannable } from "@/shared";

/** The idea lifecycle through the real routes and brand guard: actions, bulk, tabs, the sweep, isolation. */
let ws: string;
let brand: string;
let other: string;
const users: Record<string, string> = {};
const DAY = 86_400_000;

const idea = async (status: OpportunityStatus, extra: Record<string, unknown> = {}, b = brand) =>
  (await prisma.opportunity.create({ data: { workspaceId: ws, brandId: b, dedupeKey: `k${Math.random()}`, title: "T", summary: "s", angle: "a", reason: "r", decision: "RECOMMEND", channels: [], score: 50, status, ...extra } })).id;
const statusOf = async (id: string) => (await prisma.opportunity.findUniqueOrThrow({ where: { id } })).status;
const params = (opportunityId?: string, b = brand) => ({ params: Promise.resolve({ workspaceId: ws, brandId: b, ...(opportunityId ? { opportunityId } : {}) }) });
const patch = (id: string, body: unknown) => PATCH(new Request("http://x", { method: "PATCH", body: JSON.stringify(body) }), params(id) as never);
const bulk = (body: unknown) => BULK(new Request("http://x", { method: "POST", body: JSON.stringify(body) }), params());
type Facets = { tabs: Record<string, number>; stale: number; shortlisted: number; shortlistedFree: number; ideas: number };
const list = async (q: string, b = brand) =>
  (await (await LIST(new Request(`http://x/api?${q}`), params(undefined, b))).json()) as { opportunities: { id: string; dismissReason?: string; score?: number; postIds?: string[] }[]; total?: number; facets?: Facets };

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

  it("skips an idea a person is changing while the sweep runs, moves the rest, and audits only what it moved", async () => {
    const b = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b-sweep-race", displayName: "R" } })).id;
    const past = new Date(Date.now() - DAY);
    const busy = await idea("SHORTLISTED", { timingKind: "TIMELY", validUntil: past }, b);
    const bystander = await idea("NEW", { timingKind: "TIMELY", validUntil: past }, b);
    // A person's change holds the row locked (as applyIdeaAction does) while the sweep runs, then plans it.
    let locked!: () => void;
    let release!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const released = new Promise<void>((r) => (release = r));
    const person = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Opportunity" WHERE id = ${busy} FOR UPDATE`;
        locked();
        await released;
        await tx.opportunity.update({ where: { id: busy }, data: { status: "PLANNED" } });
      },
      { timeout: 20_000 },
    );
    await isLocked;
    let first: Awaited<ReturnType<typeof settleIdeas>>;
    try {
      first = await settleIdeas({ workspaceId: ws, brandId: b });
    } finally {
      release();
      await person;
    }
    expect(first.expired).toBe(1);
    expect([await statusOf(busy), await statusOf(bystander)]).toEqual(["PLANNED", "EXPIRED"]);
    expect(await prisma.auditEvent.count({ where: { entityId: busy } })).toBe(0);
    expect(await prisma.auditEvent.count({ where: { entityId: bystander, actorUserId: null } })).toBe(1);
    // The next sweep leaves the planned idea alone.
    expect((await settleIdeas({ workspaceId: ws, brandId: b })).expired).toBe(0);
    expect(await statusOf(busy)).toBe("PLANNED");
  });

  it("runs every pass when one fails, then reports the failure", async () => {
    const b = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b-sweep-fail", displayName: "F" } })).id;
    const due = await idea("SNOOZED", { snoozedUntil: new Date(Date.now() - 1000) }, b);
    // The first pass (expiry) fails; the wake pass still runs.
    const spy = vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(new Error("expiry pass down"));
    try {
      await expect(settleIdeas({ workspaceId: ws, brandId: b })).rejects.toThrow(/1 of 3 passes failed.*expiry pass down/);
    } finally {
      spy.mockRestore();
    }
    expect(await statusOf(due)).toBe("NEW");
  });

  it("asks evergreen ideas with old evidence for a re-check; keep as is vouches for them", async () => {
    const id = await idea("NEW", { timingKind: "EVERGREEN", evidenceAt: new Date(Date.now() - 100 * DAY) });
    expect((await settleIdeas({ workspaceId: ws, brandId: brand })).needsRefresh).toBeGreaterThanOrEqual(1);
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

  it("names each changed idea's previous status; Undo with expect puts the new and shortlisted ones back (a snoozed one needs a new date)", async () => {
    const fresh = await idea("NEW");
    const kept = await idea("SHORTLISTED");
    const snoozed = await idea("SNOOZED", { snoozedUntil: new Date(Date.now() + DAY) });
    const res = (await (await bulk({ action: "dismiss", ids: [fresh, kept, snoozed] })).json()) as { changed: { id: string; from: string }[] };
    expect(res.changed).toEqual(expect.arrayContaining([{ id: fresh, from: "NEW" }, { id: kept, from: "SHORTLISTED" }, { id: snoozed, from: "SNOOZED" }]));
    expect(res.changed).toHaveLength(3);
    // Undo: each back to what it was, expecting the status the bulk answer left it in.
    expect((await (await bulk({ action: "restore", ids: [fresh], expect: "DISMISSED" })).json()) as object).toMatchObject({ changed: [{ id: fresh, from: "DISMISSED" }] });
    expect((await bulk({ action: "shortlist", ids: [kept], expect: "DISMISSED" })).status).toBe(200);
    expect([await statusOf(fresh), await statusOf(kept)]).toEqual(["NEW", "SHORTLISTED"]);
    // A retried Undo: already back, so nothing to do, whatever it expected.
    expect(await (await bulk({ action: "restore", ids: [fresh], expect: "DISMISSED" })).json()).toEqual({ ok: true, changed: [] });
  });

  it("answers one idea's action with what it changed and from what, as bulk does; the legacy body too", async () => {
    const id = await idea("NEW");
    expect(await (await patch(id, { action: "shortlist" })).json()).toEqual({ ok: true, changed: [{ id, from: "NEW" }] });
    expect(await (await patch(id, { action: "shortlist" })).json()).toEqual({ ok: true, changed: [] }); // already done
    expect(await (await patch(id, { status: "DISMISSED" })).json()).toEqual({ ok: true, changed: [{ id, from: "SHORTLISTED" }] });
  });

  it("caps one person's single actions at 120 a minute", async () => {
    const id = await idea("NEW");
    const key = limitKey("ideas-action", users.editor!);
    await resetRateLimit(key);
    await hitRateLimit(key, 120, 60_000, 120);
    expect((await patch(id, { action: "archive" })).status).toBe(429);
    expect(await statusOf(id)).toBe("NEW");
    await resetRateLimit(key);
    expect((await patch(id, { action: "archive" })).status).toBe(200);
  });

  it("refuses a change from a status other than the expected one, naming the ids, nothing changed", async () => {
    const a = await idea("NEW");
    const b = await idea("DISMISSED");
    const res = await bulk({ action: "shortlist", ids: [a, b], expect: "DISMISSED" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { ids: string[] }).ids).toEqual([a]);
    expect([await statusOf(a), await statusOf(b)]).toEqual(["NEW", "DISMISSED"]);
    expect((await patch(a, { action: "archive", expect: "SHORTLISTED" })).status).toBe(409);
    expect((await patch(a, { action: "archive", expect: "NEW" })).status).toBe(200);
    expect(await statusOf(a)).toBe("ARCHIVED");
  });

  it("refuses ideas a workflow holds, for every action", async () => {
    const wf = await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: brand, requestId: "held", source: "web-wizard", status: "REVIEW_IDEAS", input: {} } });
    const id = await idea("NEW", { workflowId: wf.id });
    for (const action of ["shortlist", "dismiss", "archive"]) expect((await patch(id, { action })).status).toBe(409);
    expect(await statusOf(id)).toBe("NEW");
    // Only a NEW or SHORTLISTED idea is held: a snoozed one naming the same workflow takes actions.
    const snoozed = await idea("SNOOZED", { workflowId: wf.id, snoozedUntil: new Date(Date.now() + DAY) });
    expect((await patch(snoozed, { action: "restore" })).status).toBe(200);
    expect(await statusOf(snoozed)).toBe("NEW");
  });

  it("refuses snoozing again an idea past its window as past its window, not as changed meanwhile", async () => {
    const id = await idea("SNOOZED", { timingKind: "TIMELY", validUntil: new Date(Date.now() - 1000), snoozedUntil: new Date(Date.now() + DAY) });
    const res = await patch(id, { action: "snooze", until: "next_week" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { detail: string }).detail).toMatch(/past its window/);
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

  it("hides a dismissed idea and who decided from a reviewer without content.create (score stays), and refuses their actions", async () => {
    const id = await idea("NEW");
    const kept = await idea("NEW");
    await patch(id, { action: "dismiss", reason: "why" });
    await patch(kept, { action: "shortlist" });
    who.userId = users.reviewer!;
    try {
      expect((await list("status=history&limit=100")).opportunities.some((o) => o.id === id)).toBe(false);
      const row = (await list("status=shortlisted&limit=100")).opportunities.find((o) => o.id === kept)!;
      expect(row).not.toHaveProperty("statusByUserId");
      expect(row).not.toHaveProperty("dismissReason");
      expect(row.score).toBe(50);
      expect((await patch(id, { action: "restore" })).status).toBe(403);
    } finally {
      who.userId = users.editor!;
    }
  });

  it("counts each tab with its own predicate, and the legacy list never returns a lifecycle status", async () => {
    const b = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b-tab-count", displayName: "C" } })).id;
    for (const status of ["NEW", "SNOOZED", "EXPIRED", "SHORTLISTED"] as const) await idea(status, status === "SNOOZED" ? { snoozedUntil: new Date(Date.now() + DAY) } : {}, b);
    const page = await list("status=review", b);
    const tabs = page.facets!.tabs;
    expect(tabs).toEqual({ review: 1, shortlisted: 1, snoozed: 1, planned: 0, history: 1 });
    expect(tabs.review).toBe((await list("status=review&limit=100", b)).opportunities.length);
    const legacy = (await (await LIST(new Request("http://x/api"), params(undefined, b))).json()) as { opportunities: { status: string }[] };
    expect(legacy.opportunities.every((o) => ["NEW", "SHORTLISTED", "DISMISSED", "PLANNED"].includes(o.status))).toBe(true);
    expect(legacy.opportunities.map((o) => o.status).sort()).toEqual(["NEW", "SHORTLISTED"]);
  });

  it("gives every tab the count its own list totals, at each boundary; every idea in one tab but a held NEW one", async () => {
    const b = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b-tab-bounds", displayName: "T" } })).id;
    const wf = await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: b, requestId: "tab-bounds", source: "web-wizard", status: "REVIEW_IDEAS", input: {} } });
    const past = new Date(Date.now() - 1000);
    const future = new Date(Date.now() + DAY);
    const old = new Date(Date.now() - 40 * DAY);
    const heldNew = await idea("NEW", { workflowId: wf.id }, b);
    const all = [
      heldNew,
      await idea("NEW", {}, b),
      await idea("NEW", { evidenceAt: old }, b),
      await idea("NEW", { validUntil: future }, b),
      await idea("SHORTLISTED", {}, b),
      await idea("SHORTLISTED", { workflowId: wf.id }, b), // held, but the shortlisted tab lists it
      await idea("SNOOZED", { snoozedUntil: past, evidenceAt: old }, b), // due: To review
      await idea("SNOOZED", { snoozedUntil: future }, b), // not due: Snoozed
      await idea("SNOOZED", { snoozedUntil: future, workflowId: wf.id }, b), // a snoozed idea is never held
      await idea("NEEDS_REFRESH", { evidenceAt: old }, b),
      // Past their window in each open status: History, before any sweep.
      await idea("NEW", { validUntil: past }, b),
      await idea("SHORTLISTED", { validUntil: past }, b),
      await idea("SNOOZED", { validUntil: past, snoozedUntil: past }, b),
      await idea("SNOOZED", { validUntil: past, snoozedUntil: future }, b),
      await idea("NEEDS_REFRESH", { validUntil: past }, b),
      await idea("PLANNED", { validUntil: past }, b),
      await idea("DISMISSED", {}, b),
      await idea("EXPIRED", {}, b),
      await idea("ARCHIVED", {}, b),
    ];
    const { facets } = await list("status=review", b);
    const seen: string[] = [];
    for (const t of IDEA_TABS) {
      const page = await list(`status=${t}&limit=100`, b);
      expect(page.total, t).toBe(facets!.tabs[t]);
      expect(page.opportunities.length, t).toBe(page.total);
      seen.push(...page.opportunities.map((o) => o.id));
    }
    expect(facets!.tabs).toEqual({ review: 5, shortlisted: 2, snoozed: 2, planned: 1, history: 8 });
    expect(seen.sort()).toEqual(all.filter((id) => id !== heldNew).sort());
    expect([facets!.shortlisted, facets!.shortlistedFree, facets!.ideas]).toEqual([2, 1, all.length]);
    expect((await list("status=review&fresh=stale&limit=100", b)).total).toBe(facets!.stale);
    expect(facets!.stale).toBe(3);
    // The sweep then stores what the tabs read; NEEDS_REFRESH past its window expires too.
    expect(await settleIdeas({ workspaceId: ws, brandId: b })).toMatchObject({ expired: 5, woke: 1 });
    const after = (await list("status=review", b)).facets!.tabs;
    expect(after).toEqual(facets!.tabs);
  });
});

describe("ideaPlannable (shared, for the web) and the server's plannable query", () => {
  it("pick the same ideas: every status, in or past the window or undated, held or not", async () => {
    const b = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b-plannable", displayName: "P" } })).id;
    const scope = { workspaceId: ws, brandId: b };
    const wf = await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: b, requestId: "plannable", source: "web-wizard", status: "REVIEW_IDEAS", input: {} } });
    const now = new Date();
    const windows = [null, new Date(now.getTime() - 1000), now, new Date(now.getTime() + DAY)];
    for (const status of IDEA_STATUSES) for (const validUntil of windows) for (const workflowId of [null, wf.id]) await idea(status, { validUntil, workflowId }, b);
    const rows = await prisma.opportunity.findMany({ where: { brandId: b }, select: { id: true, status: true, validUntil: true, workflowId: true } });
    const held = await ideasInWorkflow(scope, rows);
    const shared = rows.filter((r) => ideaPlannable({ status: r.status, validUntil: r.validUntil, inWorkflow: held.has(r.id) }, now)).map((r) => r.id).sort();
    const server = (await prisma.opportunity.findMany({ where: { brandId: b, status: { in: [...IDEA_PLANNABLE] }, AND: [liveIdea(now), await notHeldIdeas(scope)] }, select: { id: true } })).map((r) => r.id).sort();
    expect(shared.length).toBe(4); // NEW and SHORTLISTED, undated or still to come, not held
    expect(shared).toEqual(server);
  });
});

describe("the daily sweep, unscoped", () => {
  it("settles every brand's ideas when given no scope, as the runner calls it", async () => {
    const ws3 = (await prisma.workspace.create({ data: { name: "W3", slug: "w3-idea-life" } })).id;
    const b3 = (await prisma.brand.create({ data: { workspaceId: ws3, slug: "b", displayName: "B" } })).id;
    const due = (await prisma.opportunity.create({ data: { workspaceId: ws3, brandId: b3, dedupeKey: "due", title: "T", summary: "s", angle: "a", reason: "r", decision: "RECOMMEND", channels: [], score: 1, status: "SNOOZED", snoozedUntil: new Date(Date.now() - 1000) } })).id;
    const gone = await idea("NEW", { validUntil: new Date(Date.now() - 1000) });
    const out = await settleIdeas(null);
    expect(out.woke).toBeGreaterThanOrEqual(1);
    expect(out.expired).toBeGreaterThanOrEqual(1);
    expect([await statusOf(due), await statusOf(gone)]).toEqual(["NEW", "EXPIRED"]);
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

  it("names the reason of a bulk dismissal once, and counts every idea of it", async () => {
    const since = new Date();
    const ids = [await idea("NEW"), await idea("NEW"), await idea("NEW")];
    const alone = await idea("NEW");
    await patch(alone, { action: "dismiss", reason: "off season" });
    await bulk({ action: "dismiss", reason: "off season", ids });
    const s = await ideaDecisionSummary({ workspaceId: ws, brandId: brand }, since);
    expect(s.total.DISMISSED).toBe(4);
    expect(s.dismissReasons.map((r) => r.reason)).toEqual(["off season", "off season"]);
  });

  it("counts each idea by its latest decision: an undone dismissal counts for nothing, a changed one as the new one", async () => {
    const since = new Date();
    const undone = await idea("NEW", { productIds: ["p1"], channels: ["INSTAGRAM_POST"] });
    const changed = await idea("NEW", { productIds: ["p1"], channels: ["INSTAGRAM_POST"] });
    await patch(undone, { action: "dismiss", reason: "too pricey" });
    await patch(undone, { action: "restore" });
    await patch(changed, { action: "dismiss", reason: "off brand" });
    await patch(changed, { action: "restore" });
    await patch(changed, { action: "shortlist" });
    const s = await ideaDecisionSummary({ workspaceId: ws, brandId: brand }, since);
    expect(s.total).toEqual({ SHORTLISTED: 1, DISMISSED: 0, SNOOZED: 0, ARCHIVED: 0 });
    expect(s.byProduct.p1).toEqual({ SHORTLISTED: 1, DISMISSED: 0, SNOOZED: 0, ARCHIVED: 0 });
    expect(s.dismissReasons).toEqual([]);
  });
});
