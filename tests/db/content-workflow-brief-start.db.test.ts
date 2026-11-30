import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));

import { prisma } from "@/server/db/prisma";
import { POST as start } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content-workflows/route";
import { PATCH as patch } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content-workflows/[workflowId]/route";
import { briefAgent } from "@/server/agents/definitions/brief";
import { creditBalance, refundCharge } from "@/server/services/credits";

/**
 * A workflow that starts at the Brief writer (the web's "Run the chain" on posts already planned or briefed, now with
 * the briefs' review): it claims the brand's waiting posts that belong to no workflow, and pauses where any workflow does.
 */
let ws: string;
let ig: string;
const owner = { id: "" };
let otherBrand: string;
let otherPost: string;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-brief-start" } })).id;
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "agents.read", "agents.run"] } });
  owner.id = (await prisma.user.create({ data: { email: "owner@brief-start.test", name: "Owner" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner.id, roleId: role.id } });
  await prisma.creditEntry.create({ data: { workspaceId: ws, delta: 100, reason: "plan-credits", refId: "test" } });
  const ows = (await prisma.workspace.create({ data: { name: "O", slug: "o-brief-start" } })).id;
  otherBrand = (await prisma.brand.create({ data: { workspaceId: ows, slug: "o", displayName: "Other" } })).id;
  otherPost = (await prisma.contentItem.create({ data: { workspaceId: ows, brandId: otherBrand, title: "Theirs", channel: "INSTAGRAM_POST", status: "PLANNED" } })).id;
});

beforeEach(() => {
  who.userId = owner.id;
});

/** A fresh brand per test, so each one's waiting posts are its own. */
let brands = 0;
async function newBrand() {
  const brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: `b${++brands}`, displayName: "Oak & Co" } })).id;
  ig = (await prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: brand, provider: "INSTAGRAM", externalAccountId: `ig${brands}`, displayName: "@oak", scopes: [], credentialKeyVersion: 1, connectedByUserId: owner.id },
  })).id;
  return brand;
}
const day = (n: number) => new Date(Date.now() + n * 86_400_000);
const item = (brand: string, data: Record<string, unknown>) =>
  prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "Post", channel: "INSTAGRAM_POST", status: "PLANNED", ...data } as never });

const base = (brand: string) => `http://x/api/v1/workspaces/${ws}/brands/${brand}`;
const json = (body: unknown, method = "POST") => ({ method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const post = (brand: string, body: unknown) => start(new Request(`${base(brand)}/content-workflows`, json(body)), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
const act = (brand: string, id: string, body: unknown) =>
  patch(new Request(`${base(brand)}/content-workflows/${id}`, json(body, "PATCH")), { params: Promise.resolve({ workspaceId: ws, brandId: brand, workflowId: id }) });
let n = 0;
const request = (over: object = {}) => ({ requestId: `continue-${++n}-${Date.now()}`, source: "web-chain", start: "brief", targets: [], productMode: "catalogue", ...over });
type View = { id: string; status: string; input: { targets: unknown[] }; stages: { stage: string; state: string }[] };
const ctx = (brand: string) =>
  ({ runId: "test-run", userId: owner.id, brand: { workspaceId: ws, brandId: brand, displayName: "Oak & Co" }, log: vi.fn(async () => {}), ai: { generateObject: async ({ mock }: { mock: unknown }) => mock } }) as never;
const finish = (workflowId: string) => prisma.agentRun.updateMany({ where: { workflowId, status: { in: ["QUEUED", "RUNNING"] } }, data: { status: "SUCCEEDED" } });
const runsOf = async (workflowId: string) => (await prisma.agentRun.findMany({ where: { workflowId }, orderBy: { createdAt: "asc" } })).map((r) => r.agentKey);
const statusOf = async (workflowId: string) => (await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: workflowId } })).status;

describe("a workflow that starts at the Brief writer", () => {
  it("claims the brand's waiting posts, pays for and starts the Brief writer, then waits for the briefs' review", async () => {
    const brand = await newBrand();
    const planned = await item(brand, { scheduledFor: day(2), connectionId: ig });
    const facebook = await item(brand, { channel: "FACEBOOK_POST", scheduledFor: day(3) });
    const briefed = await item(brand, { status: "BRIEF_READY", scheduledFor: day(4), connectionId: ig, brief: { keyMessage: "k" } });
    const studio = await item(brand, { studio: true });
    const drafted = await item(brand, { status: "DRAFT_REVIEW" });
    const theirs = await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: brand, requestId: "other-wf", source: "web-wizard", status: "REVIEW_PLAN", input: {} } });
    const ownedByOther = await item(brand, { workflowId: theirs.id });
    const balance = (await creditBalance(ws)) + 20; // the starter grant lands on the first spend

    const body = request();
    const res = await post(brand, body);
    expect(res.status, await res.clone().text()).toBe(201);
    const { workflow } = (await res.json()) as { workflow: View };
    expect(workflow.status).toBe("RUNNING");
    const claimed = await prisma.contentItem.findMany({ where: { workflowId: workflow.id }, select: { id: true } });
    expect(claimed.map((c) => c.id).sort()).toEqual([planned.id, facebook.id, briefed.id].sort());
    for (const id of [studio.id, drafted.id, otherPost]) expect((await prisma.contentItem.findUniqueOrThrow({ where: { id } })).workflowId).toBeNull();
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: ownedByOther.id } })).workflowId).toBe(theirs.id);
    // Targets from the claimed posts (the scope line); the product mode keeps the posts' products as the chain did.
    expect(workflow.input.targets).toEqual([{ channel: "INSTAGRAM_POST", connectionId: ig }, { channel: "FACEBOOK_POST", connectionId: null }]);

    const runs = await prisma.agentRun.findMany({ where: { workflowId: workflow.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ agentKey: "brief", trigger: "manual" });
    expect(runs[0]!.input).toMatchObject({ chain: true, workflowId: workflow.id });
    expect(await creditBalance(ws)).toBe(balance - 5);
    expect((await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: workflow.id } })).chargeIds).toEqual([`workflow:${workflow.id}:brief`]);

    // A repeat of the request gets the same workflow and starts nothing.
    const again = await post(brand, body);
    expect(again.status).toBe(200);
    expect(await runsOf(workflow.id)).toEqual(["brief"]);

    // The Brief writer briefs its posts, then the workflow waits; approving starts the Creator.
    await briefAgent.run(ctx(brand), { chain: true, workflowId: workflow.id });
    await finish(workflow.id);
    expect(await statusOf(workflow.id)).toBe("REVIEW_BRIEFS");
    expect(await prisma.contentItem.count({ where: { workflowId: workflow.id, status: "BRIEF_READY" } })).toBe(3);
    expect((await act(brand, workflow.id, { action: "retry", stage: "planner" })).status).toBe(409);
    expect((await act(brand, workflow.id, { action: "approve", stage: "briefs" })).status).toBe(202);
    expect(await runsOf(workflow.id)).toEqual(["brief", "creator"]);
  });

  it("with only briefed posts waiting, it stops at the briefs' review at once: no run, nothing charged", async () => {
    const brand = await newBrand();
    await item(brand, { status: "BRIEF_READY", brief: { keyMessage: "k" } });
    const balance = await creditBalance(ws);
    const res = await post(brand, request());
    expect(res.status, await res.clone().text()).toBe(201);
    const { workflow } = (await res.json()) as { workflow: View };
    expect(workflow.status).toBe("REVIEW_BRIEFS");
    expect(await runsOf(workflow.id)).toEqual([]);
    expect(await creditBalance(ws)).toBe(balance);
    // No run ends to tell anyone the briefs wait: the start does (a WORKFLOW notice to whoever started it).
    expect((await prisma.notification.findMany({ where: { workflowId: workflow.id } })).map((n) => [n.userId, n.data])).toEqual([[owner.id, { event: "briefs", count: 1 }]]);
    expect((await act(brand, workflow.id, { action: "approve", stage: "briefs" })).status).toBe(202);
    expect(await runsOf(workflow.id)).toEqual(["creator"]);
  });

  it("leaves a paid story not yet written to its own paid run; a story written or not paid is claimed", async () => {
    const brand = await newBrand();
    const paid = await item(brand, { channel: "INSTAGRAM_STORY", status: "BRIEF_READY", brief: { keyMessage: "k", requestId: "story-req-1" } });
    const unpaid = await item(brand, { channel: "INSTAGRAM_STORY", status: "BRIEF_READY", brief: { keyMessage: "k" } });
    const post_ = await item(brand, { status: "BRIEF_READY", brief: { keyMessage: "k", requestId: "post-req-1" } });
    const res = await post(brand, request());
    expect(res.status, await res.clone().text()).toBe(201);
    const { workflow } = (await res.json()) as { workflow: View };
    const claimed = await prisma.contentItem.findMany({ where: { workflowId: workflow.id }, select: { id: true } });
    expect(claimed.map((c) => c.id).sort()).toEqual([unpaid.id, post_.id].sort());
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: paid.id } })).workflowId).toBeNull();

    // Only a paid story waiting: nothing to carry on.
    const alone = await newBrand();
    await item(alone, { channel: "INSTAGRAM_STORY", status: "BRIEF_READY", brief: { requestId: "story-req-2" } });
    expect((await post(alone, request())).status).toBe(409);
  });

  it("a Brief writer retry after its paid run failed (refunded) is paid again, once; after one succeeded it is free", async () => {
    const brand = await newBrand();
    await item(brand, {});
    const { workflow } = (await (await post(brand, request())).json()) as { workflow: View };
    const [first] = await prisma.agentRun.findMany({ where: { workflowId: workflow.id } });
    // The paid run fails: its charge is given back.
    await prisma.agentRun.update({ where: { id: first!.id }, data: { status: "FAILED" } });
    await refundCharge(ws, `workflow:${workflow.id}:brief`);
    const balance = await creditBalance(ws);

    const retried = await act(brand, workflow.id, { action: "retry", stage: "brief" });
    expect(retried.status, await retried.clone().text()).toBe(202);
    expect(await creditBalance(ws)).toBe(balance - 5);
    const second = await prisma.agentRun.findFirstOrThrow({ where: { workflowId: workflow.id, id: { not: first!.id } } });
    expect(second).toMatchObject({ agentKey: "brief", trigger: "manual" });
    expect((await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: workflow.id } })).chargeIds).toEqual([`workflow:${workflow.id}:brief`, `workflow:${workflow.id}:brief:2`]);

    // That one succeeds; a later retry (posts still waiting for a brief) is a free event run.
    await prisma.agentRun.update({ where: { id: second.id }, data: { status: "SUCCEEDED" } });
    const free = await act(brand, workflow.id, { action: "retry", stage: "brief" });
    expect(free.status, await free.clone().text()).toBe(202);
    expect(await creditBalance(ws)).toBe(balance - 5);
    expect(await prisma.agentRun.count({ where: { workflowId: workflow.id, agentKey: "brief", trigger: "event" } })).toBe(1);
  });

  it("refuses what it doesn't use, an empty queue, and a plain Brief writer or Creator still going", async () => {
    const brand = await newBrand();
    const idea = (await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: "i", title: "i", summary: "s", angle: "a", channels: [], decision: "RECOMMEND", reason: "r", score: 1 } })).id;
    // Nothing waiting: no workflow.
    expect((await post(brand, request())).status).toBe(409);
    const waiting = await item(brand, {});
    for (const over of [
      { ideaIds: [idea] },
      { productMode: "none" },
      { productMode: "manual", productIds: ["x"] },
      { targets: [{ channel: "INSTAGRAM_POST", connectionId: null }] },
      { schedule: { from: new Date().toISOString().slice(0, 10), postsPerDestination: 1 } },
      { campaignId: "c" },
    ]) {
      expect((await post(brand, request(over))).status, JSON.stringify(over)).toBe(422);
    }
    // The other starts still need a destination.
    expect((await post(brand, request({ start: "planner", productMode: "none" }))).status).toBe(422);
    // A plain run could brief or write a claimed post behind the workflow's back.
    const plain = await prisma.agentRun.create({ data: { workspaceId: ws, brandId: brand, agentKey: "creator", trigger: "manual", status: "RUNNING", input: {} } });
    expect((await post(brand, request())).status).toBe(409);
    await prisma.agentRun.update({ where: { id: plain.id }, data: { status: "SUCCEEDED" } });
    expect(await prisma.contentWorkflow.count({ where: { brandId: brand } })).toBe(0);
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: waiting.id } })).workflowId).toBeNull();
  });

  it("a refused start whose posts can't be released keeps its workflow, so no post points at a deleted one", async () => {
    const brand = await newBrand();
    const a = await item(brand, {});
    await prisma.brandAgentConfig.create({ data: { workspaceId: ws, brandId: brand, agentKey: "brief", enabled: false } as never });
    const updateMany = prisma.contentItem.updateMany.bind(prisma.contentItem);
    const spy = vi.spyOn(prisma.contentItem, "updateMany").mockImplementation(((args: { data: { workflowId?: unknown } }) =>
      args.data.workflowId === null ? Promise.reject(new Error("connection lost")) : updateMany(args as never)) as never);
    try {
      expect((await post(brand, request())).status).toBe(409);
    } finally {
      spy.mockRestore();
    }
    const held = (await prisma.contentItem.findUniqueOrThrow({ where: { id: a.id } })).workflowId;
    expect(held).not.toBeNull();
    expect(await prisma.contentWorkflow.count({ where: { id: held! } })).toBe(1);
  });

  it("two starts at once never share a post; the one left with nothing makes no workflow", async () => {
    const brand = await newBrand();
    await item(brand, {});
    await item(brand, { status: "BRIEF_READY" });
    const both = await Promise.all([post(brand, request()), post(brand, request())]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const rows = await prisma.contentWorkflow.findMany({ where: { brandId: brand } });
    expect(rows).toHaveLength(1);
    expect(await prisma.contentItem.count({ where: { brandId: brand, workflowId: rows[0]!.id } })).toBe(2);
  });

  it("a cancel gives its unwritten posts back to the calendar as they were; a refused start does too", async () => {
    const brand = await newBrand();
    const a = await item(brand, {});
    const b = await item(brand, { status: "BRIEF_READY" });
    const { workflow } = (await (await post(brand, request())).json()) as { workflow: View };
    const cancelled = await act(brand, workflow.id, { action: "cancel" });
    expect(((await cancelled.json()) as { workflow: View }).workflow.status).toBe("CANCELLED");
    for (const [id, status] of [[a.id, "PLANNED"], [b.id, "BRIEF_READY"]] as const) {
      expect(await prisma.contentItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ workflowId: null, status });
    }

    // The Brief writer is off for this brand: the start is refused, its charge given back, the posts released.
    await prisma.brandAgentConfig.create({ data: { workspaceId: ws, brandId: brand, agentKey: "brief", enabled: false } as never });
    const balance = await creditBalance(ws);
    const refused = await post(brand, request());
    expect(refused.status).toBe(409);
    expect(await creditBalance(ws)).toBe(balance);
    expect(await prisma.contentWorkflow.count({ where: { brandId: brand, status: { not: "CANCELLED" } } })).toBe(0);
    expect(await prisma.contentItem.count({ where: { brandId: brand, workflowId: { not: null } } })).toBe(0);
  });
});
