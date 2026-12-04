import { beforeAll, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));

import { prisma } from "@/server/db/prisma";
import { POST as start } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content-workflows/route";
import { listWorkflows, workflowStatus } from "@/server/content/workflow";

/**
 * A workflow target's draftOnly flag as the start stores it (auto-publish reads it: automations.autoPublish), and the
 * past workflows list's live statuses.
 */
let ws: string;
let brand: string;
let ig: string;
let idea: string;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-targets" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "agents.read", "agents.run"] } });
  who.userId = (await prisma.user.create({ data: { email: "owner@targets.test", name: "Owner" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: who.userId, roleId: role.id } });
  await prisma.creditEntry.create({ data: { workspaceId: ws, delta: 100, reason: "plan-credits", refId: "test" } });
  ig = (await prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: brand, provider: "INSTAGRAM", externalAccountId: "ig1", displayName: "@oak", scopes: [], credentialKeyVersion: 1, connectedByUserId: who.userId },
  })).id;
  idea = (await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: "k", title: "Care for oak", summary: "s", angle: "a", channels: ["INSTAGRAM_POST"], decision: "RECOMMEND", reason: "r", score: 50 } })).id;
});

let n = 0;
const post = (targets: unknown) =>
  start(
    new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content-workflows`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: `request-${++n}-${Date.now()}`, source: "web-wizard", targets, productMode: "catalogue", ideaIds: [idea] }),
    }),
    { params: Promise.resolve({ workspaceId: ws, brandId: brand }) },
  );
const storedTargets = async (res: Response) => {
  expect(res.status, await res.clone().text()).toBe(201);
  const { workflow } = (await res.json()) as { workflow: { id: string } };
  // Out of the way, so the next start isn't folded into this Planner run.
  await prisma.agentRun.updateMany({ where: { workflowId: workflow.id }, data: { status: "FAILED" } });
  await prisma.contentWorkflow.update({ where: { id: workflow.id }, data: { status: "CANCELLED" } });
  return ((await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: workflow.id } })).input as { targets: unknown[] }).targets;
};

describe("a workflow target's draftOnly", () => {
  it("is stored as sent on a target with no account, and absent when not sent", async () => {
    expect(await storedTargets(await post([{ channel: "INSTAGRAM_POST", connectionId: null, draftOnly: true }]))).toEqual([{ channel: "INSTAGRAM_POST", connectionId: null, draftOnly: true }]);
    expect(await storedTargets(await post([{ channel: "INSTAGRAM_POST", connectionId: null, draftOnly: false }]))).toEqual([{ channel: "INSTAGRAM_POST", connectionId: null, draftOnly: false }]);
    expect(await storedTargets(await post([{ channel: "INSTAGRAM_POST", connectionId: null }]))).toEqual([{ channel: "INSTAGRAM_POST", connectionId: null }]);
    // With an account a false flag says nothing, so it isn't kept.
    expect(await storedTargets(await post([{ channel: "INSTAGRAM_POST", connectionId: ig, draftOnly: false }]))).toEqual([{ channel: "INSTAGRAM_POST", connectionId: ig }]);
  });

  it("refuses draft only on a target with an account", async () => {
    const res = await post([{ channel: "INSTAGRAM_POST", connectionId: ig, draftOnly: true }]);
    expect(res.status).toBe(422);
  });
});

describe("the past workflows list", () => {
  it("shows each workflow's live status and post counts, as reading it alone does", async () => {
    const scope = { workspaceId: ws, brandId: brand };
    await prisma.contentWorkflow.deleteMany({ where: { brandId: brand } });
    const input = { requestId: "r", source: "web-wizard", start: "planner", targets: [{ channel: "INSTAGRAM_POST", connectionId: ig }], productMode: "none", productIds: [] };
    const wf = async (requestId: string, status: "PLANNING" | "RUNNING" | "REVIEW_PLAN", runs: { agentKey: string; status: "SUCCEEDED" | "FAILED"; chargeId?: string; quiet?: boolean }[], posts: string[]) => {
      const w = await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: brand, requestId, source: "web-wizard", status, input: { ...input, requestId } } });
      for (const r of runs) {
        const run = await prisma.agentRun.create({ data: { workspaceId: ws, brandId: brand, agentKey: r.agentKey, trigger: "manual", status: r.status, workflowId: w.id, input: r.chargeId ? { chargeId: r.chargeId } : {} } });
        await prisma.agentEvent.create({ data: { workspaceId: ws, brandId: brand, runId: run.id, agentKey: r.agentKey, level: r.quiet ? "INFO" : "ERROR", message: "end" } });
      }
      for (const status of posts) await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "t", channel: "INSTAGRAM_POST", status: status as never, workflowId: w.id } });
      return w.id;
    };
    await prisma.creditEntry.createMany({ data: [{ workspaceId: ws, delta: -5, reason: "agent-run:planner", refId: "charge-a" }, { workspaceId: ws, delta: 5, reason: "refund", refId: "charge-a" }] });
    const failed = await wf("a", "PLANNING", [{ agentKey: "planner", status: "FAILED", chargeId: "charge-a" }], []);
    const done = await wf("b", "RUNNING", [{ agentKey: "planner", status: "SUCCEEDED" }, { agentKey: "brief", status: "SUCCEEDED" }, { agentKey: "creator", status: "SUCCEEDED" }, { agentKey: "quality", status: "SUCCEEDED" }], ["AWAITING_APPROVAL", "AWAITING_APPROVAL"]);
    const stuck = await wf("c", "RUNNING", [{ agentKey: "planner", status: "SUCCEEDED" }, { agentKey: "brief", status: "SUCCEEDED" }, { agentKey: "creator", status: "FAILED" }], ["BRIEF_READY"]);
    const gate = await wf("d", "REVIEW_PLAN", [{ agentKey: "planner", status: "SUCCEEDED" }], ["PLANNED"]);
    const nothing = await wf("e", "PLANNING", [{ agentKey: "planner", status: "FAILED", quiet: true }], []);

    const list = await listWorkflows(scope);
    const byId = new Map(list.map((w) => [w.id, w]));
    expect(Object.fromEntries([failed, done, stuck, gate, nothing].map((id) => [id, byId.get(id)!.status]))).toEqual({
      [failed]: "FAILED", [done]: "DONE", [stuck]: "NEEDS_ATTENTION", [gate]: "REVIEW_PLAN", [nothing]: "NEEDS_ATTENTION",
    });
    expect(byId.get(done)!.posts).toEqual({ AWAITING_APPROVAL: 2 });
    expect(byId.get(failed)!.posts).toEqual({});
    // Each row's stages, as the workflow's own view has them (the activity panel's agent and "Stage n of m").
    for (const id of [failed, done, stuck, gate, nothing]) {
      const view = await workflowStatus(scope, id);
      expect(byId.get(id)!.status).toBe(view.status);
      expect(byId.get(id)!.stages).toEqual(view.stages);
    }
    // A paid run that failed and was refunded says so; a free one doesn't.
    expect((await workflowStatus(scope, failed)).stages.find((x) => x.stage === "planner")).toMatchObject({ state: "failed", refunded: true });
    expect((await workflowStatus(scope, stuck)).stages.find((x) => x.stage === "creator")).not.toHaveProperty("refunded");
  });
});
