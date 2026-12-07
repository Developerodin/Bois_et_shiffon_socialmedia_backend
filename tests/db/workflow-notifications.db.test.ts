import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
// The engine's agent: a stand-in that does nothing, so a run through executeAgentRun costs no AI.
vi.mock("@/server/agents/registry", () => ({
  getAgent: (key: string) => ({ key, name: key, inputSchema: z.object({}).passthrough(), run: async () => ({}) }),
}));

import { prisma } from "@/server/db/prisma";
import { ensureSystemRoles } from "@/server/auth/permissions";
import { executeAgentRun, NothingToDoError, onAgentRunFailure } from "@/server/agents/engine";
import { cancelWorkflow } from "@/server/content/workflow";
import { countUnread, listNotifications, markRead } from "@/server/notifications/list";
import { notifyWorkflowSettled, notifyWorkflowStarted } from "@/server/notifications/workflow";
import { POST as readRoute } from "@/app/api/v1/me/notifications/read/route";
import { PATCH as patch } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content-workflows/[workflowId]/route";

/**
 * WORKFLOW notices against Postgres: what a settled workflow tells and whom, once per episode (also with two runs
 * ending at once), the engine's wiring, cancels, and the bell: read rule, grouping per workflow, mark-read.
 *
 * People on brand `wn`: starter (Manager grant: started the workflows), manager2 (Manager), approver (Approver grant),
 * owner (workspace Owner), viewer, clientr (Client reviewer), and an outsider who manages another workspace's brand.
 */
let ws: string;
let brand: string;
let otherWs: string;
let otherBrand: string;
const user: Record<string, string> = {};
const roles: Record<string, string> = {};

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-wf-notices" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "wn", displayName: "Oak" } })).id;
  otherWs = (await prisma.workspace.create({ data: { name: "O", slug: "o-wf-notices" } })).id;
  otherBrand = (await prisma.brand.create({ data: { workspaceId: otherWs, slug: "wo", displayName: "Other" } })).id;
  await ensureSystemRoles(ws);
  await ensureSystemRoles(otherWs);
  for (const r of await prisma.role.findMany({ where: { workspaceId: ws } })) roles[r.slug] = r.id;
  for (const n of ["starter", "manager2", "approver", "owner", "viewer", "clientr", "outsider"]) {
    user[n] = (await prisma.user.create({ data: { email: `${n}@wf-notices.test`, name: n } })).id;
  }
  const member = (n: string, roleId: string) => prisma.workspaceMember.create({ data: { workspaceId: ws, userId: user[n], roleId } });
  const grant = (n: string, slug: string) => prisma.brandMember.create({ data: { workspaceId: ws, brandId: brand, userId: user[n], roleId: roles[slug] } });
  await member("owner", roles.owner);
  for (const n of ["starter", "manager2", "approver", "viewer", "clientr"]) await member(n, roles.member);
  await grant("starter", "manager");
  await grant("manager2", "manager");
  await grant("approver", "approver");
  await grant("viewer", "viewer");
  await grant("clientr", "client-reviewer");
  const otherOwner = await prisma.role.findFirstOrThrow({ where: { workspaceId: otherWs, slug: "owner" } });
  await prisma.workspaceMember.create({ data: { workspaceId: otherWs, userId: user.outsider, roleId: otherOwner.id } });
});

beforeEach(async () => {
  await prisma.notification.deleteMany({});
  await prisma.agentEvent.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.agentRun.deleteMany({});
  await prisma.contentItem.deleteMany({});
  await prisma.opportunity.deleteMany({});
  await prisma.contentWorkflow.deleteMany({});
  await prisma.brandMember.updateMany({ where: { userId: user.starter }, data: { roleId: roles.manager } });
});

const scope = () => ({ workspaceId: ws, brandId: brand });
let seq = 0;
const input = { requestId: "r", source: "web-wizard", targets: [{ channel: "INSTAGRAM_POST", connectionId: null }], productMode: "none", productIds: [] };
const workflow = (status: "REVIEW_IDEAS" | "REVIEW_PLAN" | "REVIEW_BRIEFS" | "RUNNING" | "SCOUTING" | "PLANNING", starter = user.starter, b = brand, w = ws) =>
  prisma.contentWorkflow.create({ data: { workspaceId: w, brandId: b, requestId: `req-${++seq}`, source: "web-wizard", status, input: { ...input, requestId: `req-${seq}` }, createdByUserId: starter } });
let clock = Date.parse("2026-11-30T09:00:00Z");
const run = (workflowId: string, agentKey: string, status: "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" = "SUCCEEDED") =>
  prisma.agentRun.create({ data: { workspaceId: ws, brandId: brand, agentKey, trigger: "event", status, workflowId, input: { workflowId }, createdAt: new Date((clock += 1000)) } });
const post = async (workflowId: string, status: "PLANNED" | "BRIEF_READY" | "DRAFT_REVIEW" | "AWAITING_APPROVAL", blocker = false) => {
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: `Post ${++seq}`, channel: "INSTAGRAM_POST", status, workflowId } });
  if (status === "DRAFT_REVIEW" || status === "AWAITING_APPROVAL") {
    const v = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, body: { caption: "c" }, createdBy: "agent" } });
    await prisma.qualityCheck.create({ data: { contentVersionId: v.id, overall: blocker ? "BLOCKER" : "PASS", results: [] } });
  }
};
const notices = async (workflowId?: string) =>
  (await prisma.notification.findMany({ where: { kind: "WORKFLOW", ...(workflowId ? { workflowId } : {}) }, orderBy: { userId: "asc" } })).map((n) => ({
    to: Object.keys(user).find((k) => user[k] === n.userId), data: n.data, actor: n.actorId,
  }));
const toWhom = async (workflowId?: string) => (await notices(workflowId)).map((n) => n.to).sort();

describe("what a settled workflow tells, and whom", () => {
  it("a gate: whoever started it and everyone who can run agents on the brand, with the count; not viewers, approvers, clients or another workspace", async () => {
    const wf = await workflow("REVIEW_IDEAS");
    await run(wf.id, "scout");
    for (const n of [0, 1]) await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: `i${n}${seq}`, title: `Idea ${n}`, summary: "s", angle: "a", channels: [], decision: "RECOMMEND", reason: "r", score: 1, workflowId: wf.id } });
    await notifyWorkflowSettled(scope(), wf.id);
    expect(await toWhom()).toEqual(["manager2", "owner", "starter"]);
    expect((await notices())[0]!.data).toEqual({ event: "ideas", count: 2 });
  });

  it("the plan and the briefs count the posts waiting at that gate", async () => {
    const plan = await workflow("REVIEW_PLAN");
    await run(plan.id, "planner");
    for (let i = 0; i < 3; i++) await post(plan.id, "PLANNED");
    await notifyWorkflowSettled(scope(), plan.id);
    expect((await notices(plan.id))[0]!.data).toEqual({ event: "plan", count: 3 });
    const briefs = await workflow("REVIEW_BRIEFS");
    await run(briefs.id, "brief");
    await post(briefs.id, "BRIEF_READY");
    await notifyWorkflowSettled(scope(), briefs.id);
    expect((await notices(briefs.id))[0]!.data).toEqual({ event: "briefs", count: 1 });
  });

  it("nothing while a stage is still going", async () => {
    const wf = await workflow("RUNNING");
    await run(wf.id, "creator");
    await run(wf.id, "quality", "QUEUED");
    await post(wf.id, "AWAITING_APPROVAL");
    await notifyWorkflowSettled(scope(), wf.id);
    expect(await notices()).toEqual([]);
  });

  it("done: the drafts ready for approval, to whoever started it and the approvers who can open it (not a client reviewer)", async () => {
    const wf = await workflow("RUNNING");
    await run(wf.id, "creator");
    await run(wf.id, "quality");
    await post(wf.id, "AWAITING_APPROVAL");
    await post(wf.id, "AWAITING_APPROVAL");
    await notifyWorkflowSettled(scope(), wf.id);
    expect(await toWhom()).toEqual(["approver", "owner", "starter"]);
    expect((await notices())[0]!.data).toEqual({ event: "drafts", count: 2 });
  });

  it("drafts Quality blocked: how many, and how many are ready beside them", async () => {
    const wf = await workflow("RUNNING");
    await run(wf.id, "creator");
    await run(wf.id, "quality");
    await post(wf.id, "AWAITING_APPROVAL");
    await post(wf.id, "DRAFT_REVIEW", true);
    await notifyWorkflowSettled(scope(), wf.id);
    expect(await toWhom()).toEqual(["approver", "owner", "starter"]);
    expect((await notices())[0]!.data).toEqual({ event: "blocked", count: 1, ready: 1 });
  });

  it("a failed stage (the Creator, which reads Needs attention) goes to whoever started it only, naming the stage", async () => {
    const wf = await workflow("RUNNING");
    await run(wf.id, "creator", "FAILED");
    await prisma.agentEvent.create({ data: { workspaceId: ws, brandId: brand, runId: (await prisma.agentRun.findFirstOrThrow({ where: { workflowId: wf.id } })).id, agentKey: "creator", level: "ERROR", message: "Failed" } });
    await post(wf.id, "BRIEF_READY");
    await notifyWorkflowSettled(scope(), wf.id);
    expect(await notices()).toEqual([{ to: "starter", data: { event: "failed", count: 0, stage: "creator" }, actor: null }]);
  });

  it("stopped short for another reason: needs attention, to whoever started it", async () => {
    const wf = await workflow("RUNNING");
    await run(wf.id, "creator");
    await post(wf.id, "BRIEF_READY"); // rounds ran out with briefs still waiting
    await notifyWorkflowSettled(scope(), wf.id);
    expect(await notices()).toEqual([{ to: "starter", data: { event: "attention", count: 0 }, actor: null }]);
  });

  it("whoever started it isn't told once they can't open it, and nobody is told about another workspace's workflow through this brand", async () => {
    await prisma.brandMember.updateMany({ where: { userId: user.starter }, data: { roleId: roles["client-reviewer"] } });
    const wf = await workflow("RUNNING");
    await run(wf.id, "creator");
    await post(wf.id, "BRIEF_READY");
    await notifyWorkflowSettled(scope(), wf.id);
    expect(await notices()).toEqual([]);
    // Another workspace's workflow named with this brand's scope: not found, nothing written.
    const theirs = await workflow("REVIEW_PLAN", user.outsider, otherBrand, otherWs);
    await notifyWorkflowSettled(scope(), theirs.id);
    expect(await notices()).toEqual([]);
  });
});

describe("once per episode", () => {
  it("a repeat, and two runs ending at once, write one notice each; a retry's new run is a new episode", async () => {
    const wf = await workflow("RUNNING");
    await run(wf.id, "creator");
    await run(wf.id, "creator", "FAILED");
    await post(wf.id, "BRIEF_READY");
    await notifyWorkflowSettled(scope(), wf.id);
    await Promise.all([notifyWorkflowSettled(scope(), wf.id), notifyWorkflowSettled(scope(), wf.id)]);
    expect(await toWhom()).toEqual(["starter"]);
    await run(wf.id, "creator", "FAILED"); // retried, failed again
    await notifyWorkflowSettled(scope(), wf.id);
    expect(await toWhom()).toEqual(["starter", "starter"]);
  });
});

describe("two Creator rounds ending apart (R10: a failed notice only from the Creator's newest run)", () => {
  // A ends FAILED for good (its last event isn't INFO) while B still runs; then B succeeds before any Quality run;
  // then Quality passes every draft. Run with A created before B (B the newest Creator run) and after it (A the newest).
  for (const aFirst of [true, false]) {
    it(aFirst ? "A created first: B, the newest, decides; no failed notice" : "A created last: A, the newest, decides; one failed notice, then drafts", async () => {
      const wf = await workflow("RUNNING");
      const first = await run(wf.id, "creator", "RUNNING");
      const second = await run(wf.id, "creator", "RUNNING");
      const [a, b] = aFirst ? [first, second] : [second, first];
      await post(wf.id, "DRAFT_REVIEW");
      await post(wf.id, "BRIEF_READY");
      const events = async () => (await notices(wf.id)).map((n) => (n.data as { event: string }).event);

      await prisma.agentRun.update({ where: { id: a.id }, data: { status: "FAILED" } });
      await prisma.agentEvent.create({ data: { workspaceId: ws, brandId: brand, runId: a.id, agentKey: "creator", level: "ERROR", message: "Failed" } });
      await notifyWorkflowSettled(scope(), wf.id);
      expect(await events()).toEqual([]); // B still runs

      await prisma.agentRun.update({ where: { id: b.id }, data: { status: "SUCCEEDED" } });
      await prisma.contentItem.updateMany({ where: { workflowId: wf.id, status: "BRIEF_READY" }, data: { status: "DRAFT_REVIEW" } });
      await notifyWorkflowSettled(scope(), wf.id);
      // An artificial middle state: a real chained Creator queues Quality first, so "attention" here comes only from edge
      // paths (nothing saved, or the Quality start failed). It isolates the classification: failed only when the newest
      // Creator run failed.
      expect(await events()).toEqual(aFirst ? ["attention"] : ["failed"]);

      await run(wf.id, "quality");
      await prisma.contentItem.updateMany({ where: { workflowId: wf.id }, data: { status: "AWAITING_APPROVAL" } });
      await notifyWorkflowSettled(scope(), wf.id);
      const after = await events();
      expect(after.filter((e) => e === "failed")).toHaveLength(aFirst ? 0 : 1);
      expect((await notices(wf.id)).filter((n) => (n.data as { event: string }).event === "drafts").map((n) => n.to).sort()).toEqual(["approver", "owner", "starter"]);
    });
  }
});

describe("the engine", () => {
  it("a workflow run saved SUCCEEDED tells, once settled; a redelivered job tells nothing new", async () => {
    const wf = await workflow("REVIEW_PLAN");
    const r = await run(wf.id, "planner", "QUEUED");
    await post(wf.id, "PLANNED");
    const payload = { workspaceId: ws, brandId: brand, runId: r.id };
    await executeAgentRun(payload);
    expect((await prisma.agentRun.findUniqueOrThrow({ where: { id: r.id } })).status).toBe("SUCCEEDED");
    expect(await toWhom()).toEqual(["manager2", "owner", "starter"]);
    await executeAgentRun(payload);
    expect(await toWhom()).toEqual(["manager2", "owner", "starter"]);
  });

  it("a crash between the run's end and its notice: the redelivered job writes it", async () => {
    const wf = await workflow("REVIEW_PLAN");
    const r = await run(wf.id, "planner", "SUCCEEDED");
    await post(wf.id, "PLANNED");
    await executeAgentRun({ workspaceId: ws, brandId: brand, runId: r.id });
    expect(await toWhom()).toEqual(["manager2", "owner", "starter"]);
  });

  it("a run that ends with nothing to do isn't a failure; one that fails for good is, and an attempt to be retried tells nobody", async () => {
    const wf = await workflow("RUNNING");
    await run(wf.id, "creator");
    await post(wf.id, "AWAITING_APPROVAL");
    const quality = await run(wf.id, "quality", "RUNNING");
    await onAgentRunFailure({ workspaceId: ws, brandId: brand, runId: quality.id }, new NothingToDoError("No new drafts to check"), true);
    expect((await notices()).map((n) => n.data)).toEqual([{ event: "drafts", count: 1 }, { event: "drafts", count: 1 }, { event: "drafts", count: 1 }]);

    const failing = await workflow("RUNNING");
    const creator = await run(failing.id, "creator", "RUNNING");
    await post(failing.id, "BRIEF_READY");
    await onAgentRunFailure({ workspaceId: ws, brandId: brand, runId: creator.id }, new Error("model down"), false);
    expect(await notices(failing.id)).toEqual([]);
    await onAgentRunFailure({ workspaceId: ws, brandId: brand, runId: creator.id }, new Error("model down"), true);
    expect(await notices(failing.id)).toEqual([{ to: "starter", data: { event: "failed", count: 0, stage: "creator" }, actor: null }]);
  });
});

describe("started", () => {
  it("tells the others who can run agents on the brand, once, naming who started it; never the starter", async () => {
    const wf = await workflow("PLANNING");
    await notifyWorkflowStarted(scope(), wf.id, user.starter);
    await notifyWorkflowStarted(scope(), wf.id, user.starter);
    expect(await notices()).toEqual([
      { to: "manager2", data: { event: "started", count: 0 }, actor: user.starter },
      { to: "owner", data: { event: "started", count: 0 }, actor: user.starter },
    ].sort((a, b) => user[a.to].localeCompare(user[b.to])));
  });
});

describe("cancel", () => {
  const act = (id: string) =>
    patch(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content-workflows/${id}`, { method: "PATCH", body: JSON.stringify({ action: "cancel" }), headers: { "content-type": "application/json" } }), {
      params: Promise.resolve({ workspaceId: ws, brandId: brand, workflowId: id }),
    });

  it("someone else's cancel tells whoever started it, once, naming who; their own tells nobody", async () => {
    const wf = await workflow("REVIEW_PLAN");
    who.userId = user.manager2;
    expect((await act(wf.id)).status).toBe(200);
    expect((await act(wf.id)).status).toBe(200);
    expect(await notices()).toEqual([{ to: "starter", data: { event: "cancelled", count: 0 }, actor: user.manager2 }]);
    const own = await workflow("REVIEW_PLAN");
    await cancelWorkflow(scope(), own.id, user.starter);
    expect(await notices(own.id)).toEqual([]);
  });

  it("a run ending after the cancel tells nothing more", async () => {
    const wf = await workflow("RUNNING");
    await run(wf.id, "creator");
    await cancelWorkflow(scope(), wf.id, user.starter);
    await notifyWorkflowSettled(scope(), wf.id);
    expect(await notices()).toEqual([]);
  });
});

describe("the bell", () => {
  const settledPlan = async () => {
    const wf = await workflow("REVIEW_PLAN");
    await run(wf.id, "planner");
    await post(wf.id, "PLANNED");
    await notifyWorkflowSettled(scope(), wf.id);
    return wf;
  };

  it("lists a notice with its workflow, what happened and the workflow's scope; counts agree", async () => {
    const wf = await settledPlan();
    const page = await listNotifications(user.starter, ws);
    expect(page.notifications).toHaveLength(1);
    expect(page.notifications[0]).toMatchObject({
      kind: "WORKFLOW", brandId: brand, taskId: null, alert: null, count: 1,
      workflowId: wf.id, category: "action", action: { label: "Review plan", href: `/calendar?workflow=${wf.id}` },
      workflow: { id: wf.id, event: "plan", count: 1, input: { productMode: "none", productIds: [], targets: [{ channel: "INSTAGRAM_POST", connectionId: null }] } },
    });
    expect(await countUnread(user.starter, ws)).toBe(1);
  });

  it("unread notices group per workflow, and reading one workflow's group leaves another's unread (also through the route)", async () => {
    const a = await settledPlan();
    await prisma.contentWorkflow.update({ where: { id: a.id }, data: { status: "REVIEW_BRIEFS" } });
    await run(a.id, "brief");
    await post(a.id, "BRIEF_READY");
    await notifyWorkflowSettled(scope(), a.id);
    const b = await settledPlan();
    const page = await listNotifications(user.starter, ws);
    expect(page.notifications.filter((n) => !n.readAt).map((n) => [n.workflow?.id, n.workflow?.event, n.count])).toEqual([[b.id, "plan", 1], [a.id, "briefs", 2]]);
    const groupA = page.notifications.find((n) => n.workflow?.id === a.id)!;
    // The badge follows the bell's lines: workflow a's two unread notices are one line, so 2 (a and b), not 3.
    expect(await countUnread(user.starter, ws)).toBe(2);
    who.userId = user.starter;
    const res = await readRoute(new Request("http://x/api/v1/me/notifications/read", {
      method: "POST", body: JSON.stringify({ group: { kind: "WORKFLOW", brandId: brand, upTo: groupA.createdAt, workflowId: a.id } }), headers: { "content-type": "application/json", "X-Workspace-Id": ws },
    }));
    expect(await res.json()).toEqual({ updated: 2 });
    expect(await countUnread(user.starter, ws)).toBe(1);
    expect(await markRead(user.starter, ws, { kind: "WORKFLOW", brandId: brand, upTo: new Date().toISOString(), workflowId: b.id })).toBe(1);
  });

  it("hidden from someone who lost agents.read, from an archived brand, and in another workspace", async () => {
    await settledPlan();
    expect(await countUnread(user.manager2, ws)).toBe(1);
    await prisma.brandMember.updateMany({ where: { userId: user.starter }, data: { roleId: roles["client-reviewer"] } });
    expect(await countUnread(user.starter, ws)).toBe(0);
    expect((await listNotifications(user.starter, ws)).notifications).toEqual([]);
    expect((await listNotifications(user.manager2, otherWs)).notifications).toEqual([]);
    await prisma.brand.update({ where: { id: brand }, data: { status: "ARCHIVED" } });
    try {
      expect(await countUnread(user.manager2, ws)).toBe(0);
    } finally {
      await prisma.brand.update({ where: { id: brand }, data: { status: "ACTIVE" } });
    }
  });

  it("a deleted workflow takes its notices with it", async () => {
    const wf = await settledPlan();
    await prisma.agentRun.deleteMany({ where: { workflowId: wf.id } });
    await prisma.contentItem.deleteMany({ where: { workflowId: wf.id } });
    await prisma.contentWorkflow.delete({ where: { id: wf.id } });
    expect(await notices()).toEqual([]);
  });
});
