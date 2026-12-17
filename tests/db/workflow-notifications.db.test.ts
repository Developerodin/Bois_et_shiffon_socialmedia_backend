import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const who = vi.hoisted(() => ({ userId: "" }));
const send = vi.hoisted(() => vi.fn());
vi.mock("web-push", () => ({ sendNotification: send }));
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
import { keyIdOf, pushJob, subscribe } from "@/server/notifications/push-subscriptions";
import { runPush } from "@/server/notifications/web-push";
import { notifyWorkflowSettled, notifyWorkflowStarted } from "@/server/notifications/workflow";
import { DELETE as forgetRoute, GET as browsersRoute, POST as subscribeRoute } from "@/app/api/v1/me/push-subscriptions/route";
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

describe("browser push", () => {
  const PUBLIC = `BA${"k".repeat(85)}`; // decodes to a point's 0x04 first byte
  const KEY = keyIdOf(PUBLIC);
  const address = (n: string) => `https://fcm.googleapis.com/fcm/send/${n}`;
  const keysOf = { p256dh: PUBLIC, auth: "a".repeat(22) };
  const on = (n: string, name: string, keyId = KEY) => subscribe(user[n]!, { endpoint: address(name), ...keysOf }, keyId);
  const pushJobs = () => prisma.job.findMany({ where: { type: { startsWith: "notify.push:" } }, orderBy: { type: "asc" } });
  const told = async (job: { payload: unknown }) => {
    const rows = await prisma.notification.findMany({ where: { id: { in: (job.payload as { noticeIds: string[] }).noticeIds } } });
    return rows.map((r) => Object.keys(user).find((k) => user[k] === r.userId)).sort();
  };
  const call = (method: string, body?: object) => new Request("http://x/api/v1/me/push-subscriptions", { method, ...(body ? { body: JSON.stringify(body) } : {}) });
  const plan = async () => {
    const wf = await workflow("REVIEW_PLAN");
    await run(wf.id, "planner");
    await post(wf.id, "PLANNED");
    await notifyWorkflowSettled(scope(), wf.id);
    return wf;
  };

  beforeEach(async () => {
    await prisma.pushSubscription.deleteMany({});
    send.mockReset().mockResolvedValue({ statusCode: 201 });
    vi.stubEnv("VAPID_PUBLIC_KEY", PUBLIC);
    vi.stubEnv("VAPID_PRIVATE_KEY", "k".repeat(43));
    vi.stubEnv("VAPID_SUBJECT", "https://app.example");
    return () => vi.unstubAllEnvs();
  });

  it("a browser belongs to whoever subscribed it last, a sixth replaces the oldest, and only its owner can list or forget it", async () => {
    for (let i = 1; i <= 6; i++) await on("starter", `s${i}`);
    await on("owner", "s6");
    await on("starter", "old-key", "another");
    who.userId = user.starter!;
    const listed = async () => ((await (await browsersRoute(call("GET"))).json()) as { endpoints: string[] }).endpoints.sort();
    expect(await listed()).toEqual(["s2", "s3", "s4", "s5"].map(address)); // s1 made room; s6 is the owner's; old-key has another key
    expect((await forgetRoute(call("DELETE", { endpoint: address("s6") }))).status).toBe(200);
    expect(await prisma.pushSubscription.count({ where: { userId: user.owner } })).toBe(1);
    expect((await forgetRoute(call("DELETE", { endpoint: address("s3") }))).status).toBe(200);
    expect(await listed()).toEqual(["s2", "s4", "s5"].map(address));
  });

  it("the route: the person comes from the session, a bad address is refused, and without keys push is off and reads no table", async () => {
    who.userId = user.starter!;
    expect((await subscribeRoute(call("POST", { endpoint: "https://evil.example/x", ...keysOf }))).status).toBe(422);
    expect((await subscribeRoute(call("POST", { endpoint: address("r"), ...keysOf, userId: user.owner }))).status).toBe(200);
    expect(await prisma.pushSubscription.findMany({ select: { userId: true, keyId: true } })).toEqual([{ userId: user.starter, keyId: KEY }]);
    vi.stubEnv("VAPID_SUBJECT", "");
    expect((await subscribeRoute(call("POST", { endpoint: address("r"), ...keysOf }))).status).toBe(409);
    await prisma.$executeRaw`ALTER TABLE "PushSubscription" RENAME TO "PushSubscription_away"`;
    try {
      const res = await browsersRoute(call("GET"));
      expect(await res.json()).toEqual({ publicKey: null, endpoints: [] });
      expect(res.headers.get("cache-control")).toBe("private, no-store");
    } finally {
      await prisma.$executeRaw`ALTER TABLE "PushSubscription_away" RENAME TO "PushSubscription"`;
    }
    who.userId = "";
    for (const res of [await browsersRoute(call("GET")), await subscribeRoute(call("POST", {})), await forgetRoute(call("DELETE", {}))]) expect(res.status).toBe(401);
  });

  it("one job per key, naming only the new notices of people with a browser; a repeat queues nothing", async () => {
    await on("starter", "a");
    await on("starter", "b");
    await on("owner", "c", "other");
    await on("viewer", "d"); // not told about a plan
    const wf = await plan();
    const jobs = await pushJobs();
    expect(jobs.map((j) => j.type).sort()).toEqual([pushJob(KEY), "notify.push:other"].sort());
    expect(await told(jobs.find((j) => j.type === pushJob(KEY))!)).toEqual(["starter"]);
    expect(await told(jobs.find((j) => j.type === "notify.push:other")!)).toEqual(["owner"]);
    expect(jobs.every((j) => j.maxAttempts === 1)).toBe(true);
    await notifyWorkflowSettled(scope(), wf.id);
    expect(await pushJobs()).toHaveLength(2);
  });

  it("queues nothing with nobody subscribed, for a start or for a cancel; finishing with drafts waiting is one notice and one job", async () => {
    await plan();
    expect(await pushJobs()).toEqual([]);
    for (const n of ["starter", "manager2", "owner"]) await on(n, n);
    const wf = await workflow("RUNNING");
    await notifyWorkflowStarted(scope(), wf.id, user.starter);
    await cancelWorkflow(scope(), wf.id, user.owner);
    expect((await notices(wf.id)).length).toBeGreaterThan(1);
    expect(await pushJobs()).toEqual([]);
    const done = await workflow("RUNNING");
    await run(done.id, "creator");
    await run(done.id, "quality");
    await post(done.id, "AWAITING_APPROVAL");
    await notifyWorkflowSettled(scope(), done.id);
    expect((await notices(done.id)).filter((n) => n.to === "starter")).toHaveLength(1);
    expect(await pushJobs()).toHaveLength(1);
  });

  it("a subscriptions table that can't be read (not migrated yet) still leaves the notice written, with one line logged", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await prisma.$executeRaw`ALTER TABLE "PushSubscription" RENAME TO "PushSubscription_away"`;
    try {
      const wf = await plan();
      expect(await toWhom(wf.id)).toEqual(["manager2", "owner", "starter"]);
      expect(await pushJobs()).toEqual([]);
      expect(warn.mock.calls).toEqual([["[push] couldn't queue workflow notifications:", "P2021"]]);
    } finally {
      await prisma.$executeRaw`ALTER TABLE "PushSubscription_away" RENAME TO "PushSubscription"`;
      warn.mockRestore();
    }
  });

  it("sends once per browser, with the business's name and the workflow's ids", async () => {
    await on("starter", "a");
    await on("starter", "b");
    const wf = await plan();
    await runPush((await pushJobs())[0]!.payload);
    expect(send.mock.calls.map((c) => c[0].endpoint).sort()).toEqual([address("a"), address("b")]);
    expect(JSON.parse(send.mock.calls[0]![1])).toEqual({ title: "Oak: a plan is waiting for your approval", workspace: ws, brand, workflow: wf.id });
  });

  it("a browser not heard from for longer than a session lasts gets nothing, until the website registers it again", async () => {
    await on("starter", "a");
    await plan();
    const { payload } = (await pushJobs())[0]!;
    const heard = (daysAgo: number) => prisma.pushSubscription.updateMany({ data: { updatedAt: new Date(Date.now() - daysAgo * 86_400_000) } });
    await heard(8);
    await runPush(payload);
    expect(send).not.toHaveBeenCalled();
    await on("starter", "a");
    await runPush(payload);
    expect(send).toHaveBeenCalledTimes(1);
    await heard(6);
    await runPush(payload);
    expect(send).toHaveBeenCalledTimes(2);
  });

  const starter = () => user.starter!;
  it.each<[string, () => Promise<unknown>, (() => Promise<unknown>)?]>([
    ["read", () => prisma.notification.updateMany({ data: { readAt: new Date() } })],
    ["over an hour old", () => prisma.notification.updateMany({ data: { createdAt: new Date(Date.now() - 61 * 60_000) } })],
    ["access lost", () => prisma.brandMember.updateMany({ where: { userId: starter() }, data: { roleId: roles["client-reviewer"] } })], // beforeEach puts it back
    ["business archived", () => prisma.brand.update({ where: { id: brand }, data: { status: "ARCHIVED" } }), () => prisma.brand.update({ where: { id: brand }, data: { status: "ACTIVE" } })],
    ["account suspended", () => prisma.user.update({ where: { id: starter() }, data: { status: "DISABLED" } }), () => prisma.user.update({ where: { id: starter() }, data: { status: "ACTIVE" } })],
    ["sessions ended", () => prisma.user.update({ where: { id: starter() }, data: { sessionVersion: { increment: 1 } } })],
    ["another key", () => prisma.pushSubscription.updateMany({ data: { keyId: "another" } })],
  ])("sends nothing when, by then: %s", async (_why, change, undo) => {
    await on("starter", "a");
    await plan();
    const job = (await pushJobs())[0]!;
    await change();
    try {
      await runPush(job.payload);
      expect(send).not.toHaveBeenCalled();
    } finally {
      await undo?.();
    }
  });
});
