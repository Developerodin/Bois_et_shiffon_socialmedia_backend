import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));

import { prisma } from "@/server/db/prisma";
import { POST as start } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content-workflows/route";
import { PATCH as patch } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content-workflows/[workflowId]/route";
import { POST as startRun } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/agents/[agentKey]/runs/route";
import { briefAgent } from "@/server/agents/definitions/brief";
import { creatorAgent } from "@/server/agents/definitions/creator";
import { plannerAgent } from "@/server/agents/definitions/planner";
import { NothingToDoError } from "@/server/agents/engine";
import { creditBalance } from "@/server/services/credits";
import { MAX_WORKFLOW_POSTS } from "@/shared";
import { linkedIds } from "@/server/content/product-checks";
import { listWorkflows, workflowStatus } from "@/server/content/workflow";
import { ideasInWorkflow } from "@/server/content/workflow-ideas";
import { applyIdeaAction } from "@/server/content/idea-lifecycle";

/**
 * Content workflows on a real database: the API's checks, idempotency and charge, then the Planner → Brief writer →
 * Creator with a scripted model, checking a workflow's chosen products survive to the draft. Also the Planner's
 * per-brand lock, which until now was only tested with mocks.
 */
let ws: string;
let brand: string;
let other: { ws: string; brand: string; product: string; connection: string; idea: string };
let products: string[];
let ig: string;
let ideas: string[];
const owner = { id: "" };

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-workflow" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "agents.read", "agents.run"] } });
  owner.id = (await prisma.user.create({ data: { email: "owner@workflow.test", name: "Owner" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner.id, roleId: role.id } });
  await prisma.creditEntry.create({ data: { workspaceId: ws, delta: 100, reason: "plan-credits", refId: "test" } });
  products = [];
  for (const title of ["Oak table", "Oak chair", "Walnut shelf"]) {
    products.push((await prisma.product.create({ data: { workspaceId: ws, brandId: brand, source: "MANUAL", title, url: null, inStock: true } })).id);
  }
  ig = (await prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: brand, provider: "INSTAGRAM", externalAccountId: "ig1", displayName: "@oak", scopes: [], credentialKeyVersion: 1, connectedByUserId: owner.id },
  })).id;
  ideas = [];
  for (const [n, title] of ["Care for oak", "Dining room ideas"].entries()) {
    ideas.push((await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: `k${n}`, title, summary: "s", angle: "a", channels: ["INSTAGRAM_POST"], decision: "RECOMMEND", reason: "r", score: 50 } })).id);
  }
  const ows = (await prisma.workspace.create({ data: { name: "O", slug: "o-workflow" } })).id;
  const ob = (await prisma.brand.create({ data: { workspaceId: ows, slug: "o", displayName: "Other" } })).id;
  other = {
    ws: ows,
    brand: ob,
    product: (await prisma.product.create({ data: { workspaceId: ows, brandId: ob, source: "MANUAL", title: "Theirs", inStock: true } })).id,
    connection: (await prisma.integrationConnection.create({
      data: { workspaceId: ows, brandId: ob, provider: "INSTAGRAM", externalAccountId: "ig2", displayName: "@other", scopes: [], credentialKeyVersion: 1, connectedByUserId: owner.id },
    })).id,
    idea: (await prisma.opportunity.create({ data: { workspaceId: ows, brandId: ob, dedupeKey: "o", title: "Theirs", summary: "s", angle: "a", channels: [], decision: "RECOMMEND", reason: "r", score: 1 } })).id,
  };
});

beforeEach(() => {
  who.userId = owner.id;
});

const base = () => `http://x/api/v1/workspaces/${ws}/brands/${brand}`;
const json = (body: unknown, method = "POST") => ({ method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const post = (body: unknown) => start(new Request(`${base()}/content-workflows`, json(body)), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
const act = (id: string, body: unknown) =>
  patch(new Request(`${base()}/content-workflows/${id}`, json(body, "PATCH")), { params: Promise.resolve({ workspaceId: ws, brandId: brand, workflowId: id }) });
let n = 0;
const request = (over: object = {}) => ({
  requestId: `request-${++n}-${Date.now()}`, source: "web-wizard", targets: [{ channel: "INSTAGRAM_POST", connectionId: ig }], productMode: "manual", productIds: [products[0], products[1]],
  ideaIds: [ideas[0]], ...over,
});
type View = { id: string; status: string; stages: { stage: string; state: string; runId: string | null }[]; posts: Record<string, number> };
const ctx = (ai: (input: { mock: unknown; prompt: string }) => Promise<unknown>) =>
  ({ runId: "test-run", userId: owner.id, brand: { workspaceId: ws, brandId: brand, displayName: "Oak & Co" }, log: vi.fn(async () => {}), ai: { generateObject: ai } }) as never;

describe("starting a workflow", () => {
  it("refuses an idea that isn't new or shortlisted (snoozed, expired, archived, planned), or is past its window", async () => {
    for (const status of ["SNOOZED", "EXPIRED", "ARCHIVED", "NEEDS_REFRESH", "PLANNED"] as const) {
      const id = (await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: `not-open-${status}`, title: status, summary: "s", angle: "a", channels: ["INSTAGRAM_POST"], decision: "RECOMMEND", reason: "r", score: 50, status } })).id;
      expect((await post(request({ ideaIds: [id] }))).status, status).toBe(422);
    }
    const pastWindow = (await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: "not-open-past-window", title: "past", summary: "s", angle: "a", channels: ["INSTAGRAM_POST"], decision: "RECOMMEND", reason: "r", score: 50, status: "SHORTLISTED", validUntil: new Date(Date.now() - 1000) } })).id;
    expect((await post(request({ ideaIds: [pastWindow] }))).status).toBe(422);
  });

  it("refuses another brand's product, account or idea, and a channel's wrong network", async () => {
    for (const over of [
      { productIds: [other.product] },
      { targets: [{ channel: "INSTAGRAM_POST", connectionId: other.connection }] },
      { ideaIds: [other.idea] },
      { targets: [{ channel: "FACEBOOK_POST", connectionId: ig }] },
      { productMode: "none" },
      { productMode: "manual", productIds: [] },
      { targets: [{ channel: "INSTAGRAM_REEL", connectionId: null }] },
      { extra: true },
    ]) {
      const res = await post(request(over));
      expect(res.status, JSON.stringify(over)).toBe(422);
    }
    expect(await prisma.contentWorkflow.count({ where: { brandId: brand } })).toBe(0);
    expect(await prisma.agentRun.count({ where: { brandId: brand } })).toBe(0);
  });

  it("charges the Planner once and starts it with only the workflow's id; a repeat gets the same workflow", async () => {
    const before = (await creditBalance(ws)) + 20; // the starter grant lands on the first spend
    const body = request();
    const first = await post(body);
    expect(first.status, await first.clone().text()).toBe(201);
    const { workflow } = (await first.json()) as { workflow: View };
    const again = await post(body);
    expect(again.status).toBe(200);
    expect(((await again.json()) as { workflow: View; repeated: boolean })).toMatchObject({ workflow: { id: workflow.id }, repeated: true });
    const runs = await prisma.agentRun.findMany({ where: { workflowId: workflow.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ agentKey: "planner", trigger: "manual", workflowId: workflow.id });
    expect(runs[0]!.input).toMatchObject({ chain: true, workflowId: workflow.id });
    expect(Object.keys(runs[0]!.input as object).sort()).toEqual(["chain", "chargeId", "workflowId"]);
    expect(await creditBalance(ws)).toBe(before - 5);
    const stored = await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: workflow.id } });
    expect(stored.chargeIds).toEqual([`workflow:${workflow.id}:planner`]);
    expect(workflow.stages.find((s) => s.stage === "planner")).toMatchObject({ stage: "planner", state: "queued" });
    await prisma.agentRun.updateMany({ where: { workflowId: workflow.id }, data: { status: "FAILED" } }); // out of the way
  });

  it("the runs route won't start a stage with a workflow's id", async () => {
    const res = await startRun(new Request(`${base()}/agents/planner/runs`, json({ input: { workflowId: "x" } })), { params: Promise.resolve({ workspaceId: ws, brandId: brand, agentKey: "planner" }) });
    expect(res.status, await res.clone().text()).toBe(422);
  });
});

/** What the engine does when a run's job ends: here the agents are run by hand, so their queued runs are closed. */
const finish = (workflowId: string) => prisma.agentRun.updateMany({ where: { workflowId, status: { in: ["QUEUED", "RUNNING"] } }, data: { status: "SUCCEEDED" } });
const runsOf = async (workflowId: string) => (await prisma.agentRun.findMany({ where: { workflowId }, orderBy: { createdAt: "asc" } })).map((r) => r.agentKey);
const statusOf = async (workflowId: string) => (await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: workflowId } })).status;

describe("a workflow's posts through the chain", () => {
  it("waits for one approval after the Planner and the Brief writer, and keeps the chosen products to the draft", async () => {
    const res = await post(request({ ideaIds: [ideas[1]] }));
    const { workflow } = (await res.json()) as { workflow: View };
    // The model names one chosen product, and one it wasn't given.
    await plannerAgent.run(
      ctx(async ({ mock }) => ({ posts: (mock as { posts: object[] }).posts.map((p) => ({ ...p, productIds: [products[1], products[2]] })) })),
      { chain: true, workflowId: workflow.id },
    );
    await finish(workflow.id);
    const planned = await prisma.contentItem.findMany({ where: { workflowId: workflow.id } });
    expect(planned.length).toBeGreaterThan(0);
    for (const item of planned) {
      expect(item).toMatchObject({ channel: "INSTAGRAM_POST", connectionId: ig, productIds: [products[1]], status: "PLANNED" });
    }
    // Gate 1: the plan waits for a person; nothing was chained.
    expect(await statusOf(workflow.id)).toBe("REVIEW_PLAN");
    expect(await runsOf(workflow.id)).toEqual(["planner"]);
    expect((await act(workflow.id, { action: "approve", stage: "briefs" })).status).toBe(409);
    // A double click approves once: one Brief writer run.
    const clicks = await Promise.all([act(workflow.id, { action: "approve", stage: "plan" }), act(workflow.id, { action: "approve", stage: "plan" })]);
    expect(clicks.map((r) => r.status).sort()).toEqual([200, 202]);
    expect(await runsOf(workflow.id)).toEqual(["planner", "brief"]);
    expect(await statusOf(workflow.id)).toBe("RUNNING");

    // The Brief writer's model picks another product: the post keeps its own. Gate 2: no Creator until approved.
    await briefAgent.run(ctx(async ({ mock }) => ({ ...(mock as object), productIds: [products[2]] })), { chain: true, workflowId: workflow.id });
    await finish(workflow.id);
    for (const item of await prisma.contentItem.findMany({ where: { workflowId: workflow.id } })) {
      expect(item).toMatchObject({ status: "BRIEF_READY", productIds: [products[1]] });
      expect((item.brief as { products: string[] }).products).toEqual(["Oak chair"]);
    }
    expect(await statusOf(workflow.id)).toBe("REVIEW_BRIEFS");
    expect(await runsOf(workflow.id)).toEqual(["planner", "brief"]);
    const approved = await act(workflow.id, { action: "approve", stage: "briefs" });
    expect(approved.status).toBe(202);
    expect(((await approved.json()) as { workflow: View }).workflow.status).toBe("RUNNING");
    expect(await runsOf(workflow.id)).toEqual(["planner", "brief", "creator"]);
    expect((await act(workflow.id, { action: "approve", stage: "briefs" })).status).toBe(200);
    expect(await runsOf(workflow.id)).toEqual(["planner", "brief", "creator"]);

    await creatorAgent.run(ctx(async ({ mock }) => mock), { workflowId: workflow.id });
    const drafted = await prisma.contentItem.findMany({ where: { workflowId: workflow.id }, include: { versions: true } });
    for (const item of drafted) {
      expect(item.status).toBe("DRAFT_REVIEW");
      expect(linkedIds(item.versions[0]!.body)).toEqual([products[1]]);
    }
  });

  it("a cancel at a gate cancels the posts not yet written, and the gate can't be approved after", async () => {
    const res = await post(request({ ideaIds: undefined, productMode: "catalogue", productIds: [] }));
    const { workflow } = (await res.json()) as { workflow: View };
    await prisma.opportunity.updateMany({ where: { id: ideas[0] }, data: { status: "SHORTLISTED" } });
    await plannerAgent.run(ctx(async ({ mock }) => mock), { chain: true, workflowId: workflow.id });
    await finish(workflow.id);
    expect(await statusOf(workflow.id)).toBe("REVIEW_PLAN");
    expect(await prisma.contentItem.count({ where: { workflowId: workflow.id, status: "PLANNED" } })).toBeGreaterThan(0);
    const cancelled = await act(workflow.id, { action: "cancel" });
    expect(((await cancelled.json()) as { workflow: View }).workflow.status).toBe("CANCELLED");
    expect(await prisma.contentItem.count({ where: { workflowId: workflow.id, status: { not: "CANCELLED" } } })).toBe(0);
    expect((await act(workflow.id, { action: "approve", stage: "plan" })).status).toBe(409);
    expect(await runsOf(workflow.id)).toEqual(["planner"]);
    await expect(briefAgent.run(ctx(async ({ mock }) => mock), { chain: true, workflowId: workflow.id })).rejects.toThrow(NothingToDoError);
    expect((await act(workflow.id, { action: "retry", stage: "brief" })).status).toBe(409);
  });

  it("retrying a stage restarts only that stage, never past a gate; the Planner only after it failed", async () => {
    const res = await post(request({ ideaIds: undefined, productMode: "none", productIds: [] }));
    const { workflow } = (await res.json()) as { workflow: View };
    // Still running: nothing can be retried.
    expect((await act(workflow.id, { action: "retry", stage: "brief" })).status).toBe(409);
    await finish(workflow.id);
    // The Planner planned (a post written by hand here) and waits at the plan's gate.
    await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "t", channel: "INSTAGRAM_POST", workflowId: workflow.id } });
    await prisma.contentWorkflow.update({ where: { id: workflow.id }, data: { status: "REVIEW_PLAN" } });
    expect((await act(workflow.id, { action: "retry", stage: "planner" })).status).toBe(409);
    expect((await act(workflow.id, { action: "retry", stage: "brief" })).status).toBe(409); // the plan isn't approved
    expect((await act(workflow.id, { action: "approve", stage: "plan" })).status).toBe(202);
    // Its Brief writer run died; the retry starts that stage again, and nothing else.
    await prisma.agentRun.updateMany({ where: { workflowId: workflow.id, agentKey: "brief" }, data: { status: "FAILED" } });
    expect((await act(workflow.id, { action: "retry", stage: "creator" })).status).toBe(409); // the briefs aren't approved
    const retried = await act(workflow.id, { action: "retry", stage: "brief" });
    expect(retried.status).toBe(202);
    const { runId } = (await retried.json()) as { runId: string };
    const runs = await prisma.agentRun.findMany({ where: { workflowId: workflow.id }, orderBy: { createdAt: "asc" } });
    expect(runs.map((r) => r.agentKey)).toEqual(["planner", "brief", "brief"]);
    expect(runs[2]).toMatchObject({ id: runId, trigger: "event", input: { chain: true, workflowId: workflow.id } });
  });

  it("counts the drafts Quality has yet to check, not those it blocked nor a person's sent back, and two Quality retries at once start one run", async () => {
    const wf = await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: brand, requestId: `unchecked-${Date.now()}`, source: "web-wizard", status: "RUNNING", input: request() } });
    await prisma.agentRun.create({ data: { workspaceId: ws, brandId: brand, agentKey: "creator", trigger: "event", status: "FAILED", workflowId: wf.id } });
    const draft = (title: string, createdBy = "agent") =>
      prisma.contentItem.create({
        data: { workspaceId: ws, brandId: brand, title, channel: "INSTAGRAM_POST", workflowId: wf.id, status: "DRAFT_REVIEW", versions: { create: { version: 1, body: { caption: title }, createdBy } } },
        include: { versions: true },
      });
    const block = (versionId: string) => prisma.qualityCheck.create({ data: { contentVersionId: versionId, overall: "BLOCKER", results: [] } });
    const count = async () => [(await workflowStatus({ workspaceId: ws, brandId: brand }, wf.id)).unchecked, (await listWorkflows({ workspaceId: ws, brandId: brand })).find((w) => w.id === wf.id)].map((v) => (typeof v === "object" ? (v as { unchecked?: number }).unchecked : v));
    const blocked = await draft("blocked");
    await block(blocked.versions[0].id);
    const returned = await draft("theirs", owner.id);
    await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: returned.id, contentVersionId: returned.versions[0].id, verdict: "CHANGES_REQUESTED", userId: owner.id, packageHash: "h" } });
    expect(await count()).toEqual([0, 0]);
    // Rewritten since its check: to check again.
    await prisma.contentVersion.create({ data: { contentItemId: blocked.id, version: 2, body: { caption: "v2" }, createdBy: "agent" } });
    await draft("fresh");
    expect(await count()).toEqual([2, 2]);

    await Promise.all([1, 2].map(() => act(wf.id, { action: "retry", stage: "quality" })));
    expect(await prisma.agentRun.count({ where: { workflowId: wf.id, agentKey: "quality" } })).toBe(1);
    expect((await workflowStatus({ workspaceId: ws, brandId: brand }, wf.id)).unchecked).toBeUndefined(); // running
    await prisma.agentRun.updateMany({ where: { workflowId: wf.id }, data: { status: "FAILED" } });
  });

  it("a failed Planner is retried with a new charge, the earlier one given back", async () => {
    const res = await post(request({ ideaIds: undefined, productMode: "none", productIds: [] }));
    const { workflow } = (await res.json()) as { workflow: View };
    const balance = await creditBalance(ws);
    // The engine refunds a failed Planner; here the run just ends FAILED, so the retry gives the charge back.
    await prisma.agentRun.updateMany({ where: { workflowId: workflow.id }, data: { status: "FAILED" } });
    const retried = await act(workflow.id, { action: "retry", stage: "planner" });
    expect(retried.status).toBe(202);
    expect(await creditBalance(ws)).toBe(balance); // +5 back, −5 again
    const stored = await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: workflow.id } });
    expect(stored.chargeIds).toEqual([`workflow:${workflow.id}:planner`, `workflow:${workflow.id}:planner:2`]);
  });
});

describe("review findings", () => {
  it("a run without a workflow (the phone's Generate calendar, a plain Plan) leaves a workflow's posts at its gate", async () => {
    const fresh = await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: "gate", title: "Gate idea", summary: "s", angle: "a", channels: [], decision: "RECOMMEND", reason: "r", score: 10 } });
    const res = await post(request({ ideaIds: [fresh.id], productMode: "catalogue", productIds: [] }));
    const { workflow } = (await res.json()) as { workflow: View };
    await plannerAgent.run(ctx(async ({ mock }) => mock), { chain: true, workflowId: workflow.id });
    await finish(workflow.id);
    expect(await statusOf(workflow.id)).toBe("REVIEW_PLAN");
    expect(await prisma.contentItem.count({ where: { brandId: brand, status: "PLANNED", workflowId: null } })).toBe(0);
    await expect(briefAgent.run(ctx(async ({ mock }) => mock), { chain: true })).rejects.toThrow(NothingToDoError);
    expect(await prisma.contentItem.count({ where: { workflowId: workflow.id, status: { not: "PLANNED" } } })).toBe(0);
    expect((await act(workflow.id, { action: "approve", stage: "plan" })).status).toBe(202);
  });

  it("a cancel gives back the ideas it planned with nothing written; an idea with a draft stays planned", async () => {
    const idea = (key: string) =>
      prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: key, title: `Idea ${key}`, summary: "s", angle: "a", channels: ["INSTAGRAM_POST"], decision: "RECOMMEND", reason: "r", score: 10, status: "NEW" } });
    const decide = async (id: string, action: "shortlist" | "restore") => expect(await applyIdeaAction({ workspaceId: ws, brandId: brand, userId: owner.id }, [id], { action })).toMatchObject({ ok: true });
    const plan = async (ideaId: string) => {
      const { workflow } = (await (await post(request({ ideaIds: [ideaId], productMode: "catalogue", productIds: [] }))).json()) as { workflow: View };
      await plannerAgent.run(ctx(async ({ mock }) => mock), { chain: true, workflowId: workflow.id });
      await finish(workflow.id);
      expect((await prisma.opportunity.findUniqueOrThrow({ where: { id: ideaId } })).status).toBe("PLANNED");
      return workflow.id;
    };

    const unwritten = await idea("cancel-free");
    await decide(unwritten.id, "shortlist");
    const first = await plan(unwritten.id);
    expect((await act(first, { action: "cancel" })).status).toBe(200);
    const back = await prisma.opportunity.findUniqueOrThrow({ where: { id: unwritten.id } });
    expect(back).toMatchObject({ status: "SHORTLISTED", workflowId: null });
    // Offered again: no workflow holds it, and a new one can plan it.
    expect((await ideasInWorkflow({ workspaceId: ws, brandId: brand }, [back])).size).toBe(0);
    const again = await plan(unwritten.id);
    expect((await act(again, { action: "cancel" })).status).toBe(200);
    expect((await prisma.opportunity.findUniqueOrThrow({ where: { id: unwritten.id } })).status).toBe("SHORTLISTED");

    // Never shortlisted, only picked in the workflow: new again. So is one taken off the shortlist before that, one the
    // system shortlisted (no person), and one whose status nothing recorded.
    const picked = await idea("cancel-picked");
    const takenOff = await idea("cancel-taken-off");
    await decide(takenOff.id, "shortlist");
    await decide(takenOff.id, "restore");
    const unrecorded = await idea("cancel-unrecorded");
    await prisma.opportunity.update({ where: { id: unrecorded.id }, data: { status: "SHORTLISTED" } });
    const bySystem = await idea("cancel-by-system");
    await prisma.auditEvent.create({ data: { workspaceId: ws, brandId: brand, actorUserId: null, action: "opportunity.shortlisted", entityType: "Opportunity", entityId: bySystem.id } });
    for (const { id } of [picked, takenOff, unrecorded, bySystem]) {
      expect((await act(await plan(id), { action: "cancel" })).status).toBe(200);
      expect(await prisma.opportunity.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "NEW", workflowId: null });
    }

    const drafted = await idea("cancel-drafted");
    const second = await plan(drafted.id);
    const post1 = await prisma.contentItem.findFirstOrThrow({ where: { workflowId: second, opportunityId: drafted.id } });
    await prisma.contentItem.update({ where: { id: post1.id }, data: { status: "DRAFT_REVIEW", versions: { create: { version: 1, body: {}, createdBy: owner.id } } } });
    expect((await act(second, { action: "cancel" })).status).toBe(200);
    expect((await prisma.opportunity.findUniqueOrThrow({ where: { id: drafted.id } })).status).toBe("PLANNED");
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: post1.id } })).status).toBe("DRAFT_REVIEW");
  });

  it("an idea snoozed while its workflow's Planner runs keeps the snooze: the PLANNED write doesn't plan over it, and its new posts are cancelled", async () => {
    const idea = await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: "snoozed-midway", title: "Snoozed midway", summary: "s", angle: "a", channels: ["INSTAGRAM_POST"], decision: "RECOMMEND", reason: "r", score: 10, status: "SHORTLISTED" } });
    const { workflow } = (await (await post(request({ ideaIds: [idea.id], productMode: "catalogue", productIds: [] }))).json()) as { workflow: View };
    // A chosen idea isn't held (only Scout's ideas for a workflow are), so its person may snooze it while the Planner
    // waits for the model: after the Planner read it as SHORTLISTED, before it writes PLANNED.
    let asked = 0;
    // Its only idea put aside, the run has nothing left to plan.
    await expect(
      plannerAgent.run(
        ctx(async ({ mock }) => {
          asked++;
          expect(await applyIdeaAction({ workspaceId: ws, brandId: brand, userId: owner.id }, [idea.id], { action: "snooze", until: "tomorrow" })).toMatchObject({ ok: true });
          return mock;
        }),
        { chain: true, workflowId: workflow.id },
      ),
    ).rejects.toThrow(/snoozed, dismissed or archived while planning/);
    await finish(workflow.id);
    expect(asked).toBe(1);
    // The posts the run wrote for it before the PLANNED write are cancelled, as a cancelled workflow's are.
    const posts = await prisma.contentItem.findMany({ where: { opportunityId: idea.id } });
    expect(posts.length).toBeGreaterThan(0);
    expect(posts.filter((p) => p.status !== "CANCELLED")).toEqual([]);
    const after = await prisma.opportunity.findUniqueOrThrow({ where: { id: idea.id } });
    expect(after.status).toBe("SNOOZED");
    expect(after.snoozedUntil).not.toBeNull();
    expect(await prisma.auditEvent.count({ where: { entityId: idea.id } })).toBe(1); // the snooze only
  });

  it("an idea whose window passes after its workflow started gets no post from the Planner", async () => {
    const idea = await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: "window-passes", title: "Window passes", summary: "s", angle: "a", channels: ["INSTAGRAM_POST"], decision: "RECOMMEND", reason: "r", score: 10, status: "SHORTLISTED", validUntil: new Date(Date.now() + 86_400_000) } });
    const { workflow } = (await (await post(request({ ideaIds: [idea.id], productMode: "catalogue", productIds: [] }))).json()) as { workflow: View };
    await prisma.opportunity.update({ where: { id: idea.id }, data: { validUntil: new Date(Date.now() - 1000) } });
    await plannerAgent.run(ctx(async ({ mock }) => mock), { chain: true, workflowId: workflow.id }).catch(() => undefined);
    await finish(workflow.id);
    expect(await prisma.contentItem.count({ where: { opportunityId: idea.id } })).toBe(0);
    expect((await prisma.opportunity.findUniqueOrThrow({ where: { id: idea.id } })).status).toBe("SHORTLISTED");
  });

  it("two Planner retries at once: one starts and is paid, the other is refused and refunds nothing", async () => {
    const res = await post(request({ ideaIds: undefined, productMode: "none", productIds: [] }));
    const { workflow } = (await res.json()) as { workflow: View };
    await prisma.agentRun.updateMany({ where: { workflowId: workflow.id }, data: { status: "FAILED" } });
    const balance = await creditBalance(ws);
    const both = await Promise.all([act(workflow.id, { action: "retry", stage: "planner" }), act(workflow.id, { action: "retry", stage: "planner" })]);
    expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
    const planners = await prisma.agentRun.findMany({ where: { workflowId: workflow.id, agentKey: "planner" }, orderBy: { createdAt: "asc" } });
    expect(planners).toHaveLength(2);
    const live = (planners[1]!.input as { chargeId: string }).chargeId;
    expect(await prisma.creditEntry.count({ where: { workspaceId: ws, reason: "refund", refId: live } })).toBe(0);
    expect(await creditBalance(ws)).toBe(balance); // the first charge back, one new charge
  });

  it("a Planner that found nothing to plan and made no posts needs attention, not done", async () => {
    const res = await post(request({ ideaIds: undefined, productMode: "none", productIds: [] }));
    const { workflow } = (await res.json()) as { workflow: View };
    const run = await prisma.agentRun.findFirstOrThrow({ where: { workflowId: workflow.id } });
    await prisma.agentRun.update({ where: { id: run.id }, data: { status: "FAILED" } });
    await prisma.agentEvent.create({ data: { workspaceId: ws, brandId: brand, runId: run.id, agentKey: "planner", level: "INFO", message: "No ideas to plan" } });
    expect((await workflowStatus({ workspaceId: ws, brandId: brand }, workflow.id)).status).toBe("NEEDS_ATTENTION");
  });
});

describe("a plan at the post limit", () => {
  it("says limitReached only when posts were left out, for the latest plan only, and the idea left out goes back to the list", async () => {
    const scope = { workspaceId: ws, brandId: brand };
    // `made`: the workflow's posts from an earlier attempt; the Planner then wants one post for each of two ideas.
    const plan = async (made: number) => {
      const input = request({ productMode: "none", productIds: [], targets: [{ channel: "INSTAGRAM_POST", connectionId: ig }] });
      const wf = await prisma.contentWorkflow.create({ data: { ...scope, requestId: input.requestId, source: "web-wizard", status: "PLANNING", input } });
      const two = [];
      for (const k of ["a", "b"]) two.push((await prisma.opportunity.create({ data: { ...scope, dedupeKey: `${wf.id}-${k}`, title: k, summary: "s", angle: "a", channels: [], decision: "RECOMMEND", reason: "r", score: 50, status: "SHORTLISTED", workflowId: wf.id } })).id);
      await prisma.contentWorkflow.update({ where: { id: wf.id }, data: { input: { ...input, ideaIds: two } } });
      await prisma.contentItem.createMany({ data: Array.from({ length: made }, (_, i) => ({ ...scope, title: `made ${i}`, channel: "INSTAGRAM_POST" as const, connectionId: ig, workflowId: wf.id })) });
      const run = await prisma.agentRun.create({ data: { ...scope, agentKey: "planner", trigger: "event", status: "SUCCEEDED", workflowId: wf.id } });
      const log = (level: "INFO", message: string) => prisma.agentEvent.create({ data: { ...scope, runId: run.id, agentKey: "planner", level, message } });
      const posts = two.map((opportunityId) => ({ opportunityId, campaignId: "", title: "t", channel: "INSTAGRAM_POST", pillar: "p", angle: "a" }));
      await plannerAgent.run({ ...(ctx(async () => ({ posts })) as object), log } as never, { workflowId: wf.id });
      return { id: wf.id, ideas: two };
    };
    const full = await plan(MAX_WORKFLOW_POSTS - 2); // exactly the limit: nothing left out
    expect(await workflowStatus(scope, full.id)).toMatchObject({ status: "REVIEW_PLAN", posts: { PLANNED: MAX_WORKFLOW_POSTS }, limitReached: false });
    const cut = await plan(MAX_WORKFLOW_POSTS - 1);
    expect(await workflowStatus(scope, cut.id)).toMatchObject({ status: "REVIEW_PLAN", posts: { PLANNED: MAX_WORKFLOW_POSTS }, limitReached: true });
    expect(await prisma.opportunity.findUniqueOrThrow({ where: { id: cut.ideas[1] } })).toMatchObject({ status: "SHORTLISTED", workflowId: null });
    // Planned again, with room: the earlier cut no longer counts.
    await prisma.agentRun.create({ data: { ...scope, agentKey: "planner", trigger: "event", status: "SUCCEEDED", workflowId: cut.id } });
    expect((await workflowStatus(scope, cut.id)).limitReached).toBe(false);
  });
});

describe("the Planner's per-brand lock", () => {
  it("two Planner runs for one brand take turns: the second sees the first's posts and plans nothing twice", async () => {
    await prisma.contentItem.deleteMany({ where: { brandId: brand } });
    await prisma.opportunity.updateMany({ where: { brandId: brand }, data: { status: "DISMISSED" } });
    const idea = await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: "lock", title: "Lock idea", summary: "s", angle: "a", channels: [], decision: "RECOMMEND", reason: "r", score: 99, status: "SHORTLISTED" } });
    const calls: { at: number; done?: number }[] = [];
    const slowAi = async ({ mock }: { mock: unknown }) => {
      const call: { at: number; done?: number } = { at: Date.now() };
      calls.push(call);
      await new Promise((r) => setTimeout(r, 400));
      call.done = Date.now();
      return mock;
    };
    const results = await Promise.allSettled([plannerAgent.run(ctx(slowAi), {}), plannerAgent.run(ctx(slowAi), {})]);
    // One planned the idea; the other waited, then found it planned and had nothing to do.
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(failed.reason).toBeInstanceOf(NothingToDoError);
    expect(calls).toHaveLength(1);
    const items = await prisma.contentItem.findMany({ where: { brandId: brand, opportunityId: idea.id } });
    expect(items.length).toBeGreaterThan(0);
    expect(new Set(items.map((i) => i.channel)).size).toBe(items.length); // one post per channel, none twice
  });
});
