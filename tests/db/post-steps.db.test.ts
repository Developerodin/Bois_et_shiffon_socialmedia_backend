import type { ContentStatus, Prisma } from "@prisma/client";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/storage/media", async (orig) => ({
  ...(await orig<object>()),
  signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`), mediaExists: vi.fn(async () => true), mediaSize: vi.fn(async () => 1000),
}));
vi.mock("@/server/agents/engine", async (orig) => ({ ...(await orig<object>()), startAgentRun: vi.fn(async () => ({ id: "run" })) }));
const people = vi.hoisted(() => ({ reads: 0, fail: false }));
vi.mock("@/server/notifications/ads", async (orig) => {
  const real = await orig<typeof import("@/server/notifications/ads")>();
  return { ...real, alertRecipients: async (...a: Parameters<typeof real.alertRecipients>) => {
    people.reads++;
    if (people.fail) { people.fail = false; throw new Error("down"); }
    return real.alertRecipients(...a);
  } };
});
vi.mock("@/server/jobs/runner", async (orig) => ({ ...(await orig<object>()), kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));

import { POST as readRoute } from "@/app/api/v1/me/notifications/read/route";
import { POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { qualityAgent } from "@/server/agents/definitions/quality";
import { cancelWorkflow } from "@/server/content/workflow";
import { prisma } from "@/server/db/prisma";
import { countUnread, listNotifications } from "@/server/notifications/list";
import { notifyWorkflowSettled } from "@/server/notifications/workflow";
import { sendReel } from "@/server/reels/service";
import { addChannel, createWrittenPost, executePublication, packageHash } from "@/server/services/publishing";
import { addMember, settingsWorkspace } from "./settings-helpers";

/** Who hears that a post waits, was decided or is ready to schedule, through the real routes. Nothing reaches a platform. */
let w: Awaited<ReturnType<typeof settingsWorkspace>>;
let brand = "";
let seq = 0;
const scope = () => ({ workspaceId: w.ws, brandId: brand });
const DAY = 86_400_000;

beforeAll(async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in tests"); }));
  w = await settingsWorkspace("w-post-steps");
  // The owner reaches every project through the workspace: away here, so each test names its own people.
  await prisma.user.update({ where: { id: w.owner.id }, data: { status: "DISABLED" } });
});

const PEOPLE = {
  writer: ["brand.read", "content.create"],
  both: ["brand.read", "content.create", "content.approve"], // writes and approves
  approver: ["brand.read", "content.approve"],
  agents: ["brand.read", "content.approve", "agents.read"], // approves, and reads the workflows
  publisher: ["brand.read", "publish.execute"],
  viewer: ["brand.read"],
  client: ["brand.read", "content.approve", "content.approveAsClient"],
  looker: ["brand.read", "content.approveAsClient"], // a client who doesn't approve
} as const;
const u = {} as Record<keyof typeof PEOPLE, string>;
const role = (permissions: readonly string[]) => prisma.role.create({ data: { workspaceId: w.ws, slug: `r${++seq}`, name: `R${seq}`, scope: "PROJECT", permissions: [...permissions] } });

/** A project of its own for each test. */
beforeEach(async () => {
  brand = (await prisma.brand.create({ data: { workspaceId: w.ws, slug: `b${++seq}`, displayName: "Oak and Linen" } })).id;
  for (const [name, permissions] of Object.entries(PEOPLE)) {
    const { user } = await addMember(w.ws, w.roles, `${name}${++seq}@steps.test`, "member", name);
    await prisma.brandMember.create({ data: { ...scope(), userId: user.id, roleId: (await role(permissions)).id } });
    u[name as keyof typeof PEOPLE] = user.id;
  }
});

const nameOf = (id: string | null) => Object.keys(u).find((k) => u[k as keyof typeof u] === id) ?? id;
type Data = { event: string; itemId: string; title: string; text?: string; state?: string; forClient?: boolean };
const rows = () => prisma.notification.findMany({ where: { brandId: brand, kind: "POST_NOTICE" }, orderBy: { createdAt: "asc" } });
/** Everybody told, by event. */
const told = async () => {
  const by: Record<string, unknown[]> = {};
  for (const n of await rows()) (by[(n.data as Data).event] ??= []).push(nameOf(n.userId));
  for (const v of Object.values(by)) v.sort();
  return by;
};
const bell = async (id: string) => (await listNotifications(id, w.ws)).notifications.filter((n) => n.brandId === brand && !n.readAt);
const number = (id: string) => countUnread(id, w.ws);
/** What this person's bell shows: event and count, and that the number is their sum. */
const lines = async (id: string) => {
  const list = await bell(id);
  expect(await number(id)).toBe(list.reduce((n, l) => n + l.count, 0));
  return list.map((l) => [l.postNotice?.event ?? l.kind, l.count]).sort();
};

const words = (caption: string) => ({ hook: "", caption, hashtags: [], slides: [], script: [], pinTitle: "", altText: "", photoKeys: [`${w.ws}/${brand}/oak.jpg`], productIds: [] as string[] });
async function post(status: ContentStatus, o: { by?: string; check?: "PASS" | "BLOCKER" | null; run?: string; item?: Partial<Prisma.ContentItemUncheckedCreateInput> } = {}) {
  const item = await prisma.contentItem.create({ data: { ...scope(), title: "Oak table", channel: "FACEBOOK_POST", status, brief: {}, ...o.item } });
  const v = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: o.by ?? "agent", agentRunId: o.run ?? null, body: words("Oak.") } });
  if (o.check !== null) await prisma.qualityCheck.create({ data: { contentVersionId: v.id, overall: o.check ?? "PASS", results: o.check === "BLOCKER" ? [{ check: "Product accuracy", status: "blocker", note: "Ash" }] : [] } });
  return item.id;
}
const params = (id: string) => ({ params: Promise.resolve({ ...scope(), contentId: id }) });
async function send(as: string, id: string, body: object) {
  who.userId = as;
  const res = await act(new Request("http://x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), params(id));
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
}
const seen = async (id: string) => (await prisma.contentItem.findUniqueOrThrow({ where: { id } })).scheduledFor?.toISOString() ?? null;
const approve = async (as: string, id: string, version = 1) => send(as, id, { action: "decide", version, verdict: "APPROVED", seenScheduledFor: await seen(id) });
const back = (as: string, id: string, note = "It seats eight.", version = 1) => send(as, id, { action: "decide", version, verdict: "CHANGES_REQUESTED", note });
const edit = (as: string, id: string, version: number, caption: string) => send(as, id, { action: "edit", version, body: words(caption) });
const written = (as: string, text = "Oak table") => createWrittenPost({ ...scope(), userId: as, channel: "FACEBOOK_POST", text, photoKeys: [] }).then((r) => r.item.id);
const ctx = (blocker = false) => ({ runId: "run", brand: { ...scope(), displayName: "B" }, log: vi.fn(async () => {}), ai: { generateObject: async () => ({ results: blocker ? [{ check: "Product accuracy", status: "blocker", note: "Ash", fix: "" }] : [] }) } }) as never;
const APPROVERS = ["agents", "approver", "both", "client"];

describe("a post waits for approval", () => {
  it("everybody who approves hears it, clients too; not its writer, a Viewer or a client who doesn't approve", async () => {
    const id = await written(u.both);
    expect(await told()).toEqual({ waiting: ["agents", "approver", "client"] });
    const data = Object.fromEntries((await rows()).map((n) => [nameOf(n.userId), n.data]));
    expect(data.approver).toEqual({ event: "waiting", itemId: id, title: "Oak table" });
    expect(data.client).toEqual({ event: "waiting", itemId: id, title: "Oak table", forClient: true });
    // Who wrote it isn't sent along: a client would read a colleague's name.
    expect((await rows()).map((n) => n.actorId)).toEqual([null, null, null]);
    expect(await lines(u.client)).toEqual([["waiting", 1]]);
    expect((await bell(u.approver))[0]!.postNotice).toMatchObject({ project: "Oak and Linen" });
  });

  it("goes by the permission from both roles together, and leaves out suspended people", async () => {
    const { user } = await addMember(w.ws, { mixed: (await prisma.role.create({ data: { workspaceId: w.ws, slug: `m${++seq}`, name: "Mixed", scope: "WORKSPACE", permissions: ["content.approve"] } })).id }, `mixed${seq}@steps.test`, "mixed", "Mixed");
    await prisma.brandMember.create({ data: { ...scope(), userId: user.id, roleId: (await role(["brand.read"])).id } });
    await prisma.user.update({ where: { id: u.approver }, data: { status: "DISABLED" } });
    await written(u.writer);
    expect((await told()).waiting).toEqual(["agents", "both", "client", user.id].sort());
    expect(await lines(user.id)).toEqual([["waiting", 1]]);
  });

  it("is told once a round: saving again tells nobody, asking for changes starts a new round that counts once", async () => {
    const id = await written(u.writer);
    await edit(u.writer, id, 1, "Oak, again.");
    expect((await told()).waiting).toEqual(APPROVERS);
    await back(u.approver, id, "Shorter", 2);
    expect(await lines(u.agents)).toEqual([]);
    await edit(u.writer, id, 2, "Oak.");
    expect((await told()).waiting).toHaveLength(8);
    expect(await lines(u.agents)).toEqual([["waiting", 1]]);
  });

  it("a copy on another channel waits too, and an older version made the main one", async () => {
    const id = await written(u.writer);
    const copy = await addChannel({ ...scope(), userId: u.writer }, id, { tick: "threads" });
    expect((await rows()).filter((n) => (n.data as Data).itemId === copy.id)).toHaveLength(4);
    await edit(u.writer, id, 1, "Oak two.");
    await approve(u.approver, id, 2);
    await prisma.notification.deleteMany({ where: { brandId: brand } });
    await send(u.both, id, { action: "makeMain", version: 2, from: 1 });
    expect((await told()).waiting).toEqual(["agents", "approver", "client"]); // neither its writer nor whoever chose it
  });

  it("a post sent back to approval when its time comes", async () => {
    const id = await post("SCHEDULED", { by: u.writer });
    const v = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id } });
    const a = await prisma.publicationAttempt.create({ data: { ...scope(), contentItemId: id, contentVersionId: v.id, packageHash: "another", connectionId: "c", provider: "META", target: {}, runAt: new Date(), createdByUserId: u.publisher } });
    await executePublication({ attemptId: a.id });
    expect((await told()).waiting).toEqual(APPROVERS);
    expect(await lines(u.publisher)).toEqual([["PUBLISH_PROBLEM", 1]]);
  });

  it("the line and its number go once somebody decides, and for a person who may not approve any more", async () => {
    const id = await written(u.writer);
    expect(await lines(u.agents)).toEqual([["waiting", 1]]);
    await prisma.brandMember.updateMany({ where: { brandId: brand, userId: u.agents }, data: { roleId: (await role(["brand.read"])).id } });
    expect(await lines(u.agents)).toEqual([]);
    expect(await lines(u.client)).toEqual([["waiting", 1]]);
    await approve(u.approver, id);
    expect(await lines(u.client)).toEqual([]);
  });
});

describe("an AI draft after its quality check", () => {
  it("passed: it waits; failed: the team decides, a client isn't asked", async () => {
    const good = await post("DRAFT_REVIEW", { check: null });
    await qualityAgent.run(ctx(), { itemId: good });
    expect(await told()).toEqual({ waiting: APPROVERS });
    const bad = await post("DRAFT_REVIEW", { check: null });
    await qualityAgent.run(ctx(true), { itemId: bad });
    expect((await told()).check).toEqual(["agents", "approver", "both"]);
    expect(await lines(u.approver)).toEqual([["check", 1], ["waiting", 1]]);
    await back(u.both, bad, "Say ash");
    expect(await lines(u.approver)).toEqual([["waiting", 1]]);
  });

  it("several in one run: everybody hears of each, and who approves is read once", async () => {
    for (let i = 0; i < 3; i++) await post("DRAFT_REVIEW", { check: null });
    people.reads = 0;
    await qualityAgent.run(ctx(), {});
    expect(await lines(u.approver)).toEqual([["waiting", 3]]);
    expect(people.reads).toBe(1);
  });

  it("the read of who approves fails once: only that post isn't told", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    for (let i = 0; i < 3; i++) await post("DRAFT_REVIEW", { check: null });
    people.fail = true;
    await qualityAgent.run(ctx(), {});
    expect(await lines(u.approver)).toEqual([["waiting", 2]]);
  });

  it("not for a Studio reel, nor a person's draft that was only advised", async () => {
    const reel = await post("DRAFT_REVIEW", { check: null, by: u.writer, item: { studio: true, channel: "INSTAGRAM_REEL" } });
    await qualityAgent.run(ctx(true), { itemId: reel });
    const mine = await post("AWAITING_APPROVAL", { check: null, by: u.writer });
    await qualityAgent.run(ctx(true), { itemId: mine, version: 1 });
    expect((await told()).check).toBeUndefined();
  });

  it("inside a workflow it waits for the workflow's end", async () => {
    const wf = await workflow();
    await post("DRAFT_REVIEW", { check: null, item: { workflowId: wf } });
    await qualityAgent.run(ctx(), { workflowId: wf });
    expect(await rows()).toEqual([]);
  });
});

let clock = Date.parse("2026-11-30T09:00:00Z");
const workflow = async (starter = u.viewer) => {
  const requestId = `req-${++seq}`;
  return (await prisma.contentWorkflow.create({ data: { ...scope(), requestId, source: "web-wizard", status: "RUNNING", input: { requestId, source: "web-wizard", targets: [{ channel: "FACEBOOK_POST", connectionId: null }], productMode: "none", productIds: [] }, createdByUserId: starter } })).id;
};
const ran = (workflowId: string, agentKey: string, status: "SUCCEEDED" | "FAILED" | "RUNNING" = "SUCCEEDED") =>
  prisma.agentRun.create({ data: { ...scope(), agentKey, trigger: "event", status, workflowId, input: { workflowId }, createdAt: new Date((clock += 1000)) } });

describe("a workflow's drafts", () => {
  const drafts = async (wf: string, blocked = false) => {
    await post("AWAITING_APPROVAL", { item: { workflowId: wf } });
    if (blocked) await post("DRAFT_REVIEW", { check: "BLOCKER", item: { workflowId: wf } });
  };
  it("done or blocked: only approvers who don't get the workflow's own notice, once", async () => {
    const done = await workflow();
    await ran(done, "creator");
    await ran(done, "quality");
    await drafts(done);
    await notifyWorkflowSettled(scope(), done);
    await notifyWorkflowSettled(scope(), done);
    expect(await told()).toEqual({ waiting: ["approver", "both", "client"] });
    expect(await prisma.notification.count({ where: { kind: "WORKFLOW", userId: u.agents, workflowId: done } })).toBe(1);
    await prisma.notification.deleteMany({ where: { brandId: brand } });
    const blocked = await workflow();
    await ran(blocked, "creator");
    await ran(blocked, "quality");
    await drafts(blocked, true);
    await notifyWorkflowSettled(scope(), blocked);
    expect(await told()).toEqual({ waiting: ["approver", "both", "client"], check: ["approver", "both"] });
  });

  it("failed: every approver, as only its starter hears of the workflow", async () => {
    const wf = await workflow(u.agents);
    const { id: runId } = await ran(wf, "creator", "FAILED");
    await prisma.agentEvent.create({ data: { ...scope(), runId, agentKey: "creator", level: "ERROR", message: "Failed" } });
    await drafts(wf);
    await post("BRIEF_READY", { check: null, item: { workflowId: wf } });
    await notifyWorkflowSettled(scope(), wf);
    expect((await prisma.notification.findFirstOrThrow({ where: { workflowId: wf } })).data).toMatchObject({ event: "failed" });
    expect(await told()).toEqual({ waiting: APPROVERS });
  });

  it("cancelled: every approver, also by its starter, and again for what a run still finishes", async () => {
    const wf = await workflow();
    const going = await ran(wf, "quality", "RUNNING");
    await drafts(wf);
    await cancelWorkflow(scope(), wf, u.viewer);
    expect(await told()).toEqual({ waiting: APPROVERS });
    await drafts(wf);
    await notifyWorkflowSettled(scope(), wf);
    expect((await told()).waiting).toHaveLength(4); // still going
    await prisma.agentRun.update({ where: { id: going.id }, data: { status: "SUCCEEDED" } });
    await notifyWorkflowSettled(scope(), wf);
    expect((await told()).waiting).toHaveLength(8);
    expect(await lines(u.approver)).toEqual([["waiting", 2]]);
  });
});

describe("a decision", () => {
  it("approved: the writer and the owner, and the publishers that it is ready", async () => {
    const id = await post("AWAITING_APPROVAL", { by: u.writer, item: { ownerId: u.viewer } });
    await approve(u.approver, id);
    expect(await told()).toEqual({ approved: ["viewer", "writer"], ready: ["publisher"] });
    const [first] = (await rows()).filter((n) => (n.data as Data).event === "approved");
    expect(first).toMatchObject({ actorId: u.approver, data: { event: "approved", itemId: id, title: "Oak table", text: "", state: "ready" } });
    expect((await bell(u.writer))[0]!.postNotice).toMatchObject({ event: "approved", state: "ready" });
  });

  it("an owner who publishes gets one notice; whoever decides gets none", async () => {
    await approve(u.approver, await post("AWAITING_APPROVAL", { by: u.writer, item: { ownerId: u.publisher } }));
    expect(await told()).toEqual({ approved: ["publisher", "writer"] });
    await prisma.notification.deleteMany({ where: { brandId: brand } });
    await approve(u.approver, await post("AWAITING_APPROVAL", { item: { ownerId: u.approver } }));
    expect(await told()).toEqual({ ready: ["publisher"] });
  });

  it("an AI post without an owner: whoever started the run, if anybody did", async () => {
    const run = await prisma.agentRun.create({ data: { ...scope(), agentKey: "creator", trigger: "manual", triggeredByUserId: u.writer } });
    await approve(u.approver, await post("AWAITING_APPROVAL", { run: run.id }));
    expect((await told()).approved).toEqual(["writer"]);
    await approve(u.approver, await post("AWAITING_APPROVAL"));
    expect((await told()).approved).toEqual(["writer"]);
  });

  it("changes and rejected carry the note, to the writer; a client who is named so", async () => {
    await back(u.client, await post("AWAITING_APPROVAL", { by: u.writer }), "It seats eight,\nnot ten.");
    await send(u.approver, await post("AWAITING_APPROVAL", { by: u.writer }), { action: "decide", version: 1, verdict: "REJECTED", note: "x".repeat(300) });
    expect(await told()).toEqual({ changes: ["writer"], rejected: ["writer"] });
    const list = await bell(u.writer);
    expect(list.map((n) => [n.postNotice!.event, n.count, n.actor?.client])).toEqual([["rejected", 1, false], ["changes", 1, true]]);
    expect(list.map((n) => n.postNotice!.text)).toEqual(["x".repeat(140), "It seats eight,\nnot ten."]);
    expect(list[1]!.postNotice!.state).toBeUndefined();
  });

  it("changes on a post the writer doesn't rewrite says to edit it", async () => {
    await back(u.approver, await post("AWAITING_APPROVAL", { by: u.writer, item: { channel: "YOUTUBE_VIDEO" } }));
    expect((await rows())[0]!.data).toMatchObject({ event: "changes", state: "edit" });
  });

  it("who can't edit is told that the team has to", async () => {
    const id = await post("AWAITING_APPROVAL", { by: u.writer, item: { channel: "YOUTUBE_VIDEO", ownerId: u.viewer } });
    await back(u.approver, id);
    expect(Object.fromEntries((await rows()).map((n) => [nameOf(n.userId), (n.data as Data).state]))).toEqual({ writer: "edit", viewer: "teamEdits" });
    expect((await bell(u.viewer))[0]!.postNotice!.state).toBe("teamEdits");
  });

  it("someone who becomes a client stops seeing the team's note", async () => {
    await back(u.approver, await post("AWAITING_APPROVAL", { by: u.writer }));
    expect(await lines(u.writer)).toEqual([["changes", 1]]);
    await prisma.brandMember.updateMany({ where: { brandId: brand, userId: u.writer }, data: { roleId: w.roles["client-reviewer"]! } });
    expect(await lines(u.writer)).toEqual([]);
  });

  it("scheduled by auto-publish: said so, and nobody is asked to schedule it", async () => {
    await prisma.brandProfile.create({ data: { ...scope(), timeZone: "UTC", automations: { autoPublish: true } } });
    await prisma.integrationConnection.create({ data: { ...scope(), provider: "META", externalAccountId: `pg${seq}`, displayName: "Page", status: "ACTIVE", scopes: [], connectedByUserId: u.publisher, encryptedCredentials: "x", credentialKeyVersion: 1 } });
    const id = await post("AWAITING_APPROVAL", { by: u.writer, item: { scheduledFor: new Date(Date.now() + 9 * DAY) } });
    await approve(u.approver, id);
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id } })).status).toBe("SCHEDULED");
    expect(await told()).toEqual({ approved: ["writer"] });
    expect((await rows())[0]!.data).toMatchObject({ state: "scheduled" });
  });

  it("ready goes once it is booked, and doesn't come back when the booking is gone", async () => {
    const id = await post("AWAITING_APPROVAL", { by: u.writer });
    await approve(u.approver, id);
    expect(await lines(u.publisher)).toEqual([["ready", 1]]);
    const v = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id } });
    await prisma.publicationAttempt.create({ data: { ...scope(), contentItemId: id, contentVersionId: v.id, packageHash: packageHash({ id, channel: "FACEBOOK_POST" }, v), connectionId: "c", provider: "META", target: {}, status: "CANCELLED", runAt: new Date(), createdByUserId: u.publisher } });
    expect(await lines(u.publisher)).toEqual([]);
  });

  it("a Studio reel sent by its maker: only that it is approved", async () => {
    const id = await post("AWAITING_APPROVAL", { by: u.writer, item: { studio: true, channel: "INSTAGRAM_REEL", ownerId: u.viewer } });
    await prisma.contentVersion.updateMany({ where: { contentItemId: id }, data: { body: { ...words("Oak."), videoKey: `${w.ws}/${brand}/reel.mp4` } } });
    await sendReel({ ...scope(), userId: u.writer, clientReviewer: false } as never, id, 1, null);
    expect(await told()).toEqual({ approved: ["viewer"] });
    expect((await rows())[0]!.data).not.toHaveProperty("state");
  });

  it("a notice that can't be written changes nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const spy = vi.spyOn(prisma.notification, "createMany").mockRejectedValue(new Error("down"));
    await approve(u.approver, await written(u.writer));
    spy.mockRestore();
    expect(await rows()).toEqual([]);
  });
});

describe("many at once in the bell", () => {
  const ago = (min: number) => new Date(Date.now() - min * 60_000);
  it("30 waiting are one line that counts 30; 30 approvals are 30 lines, and a task's notice is still there", async () => {
    for (let i = 0; i < 30; i++) await written(u.writer, `Post ${i}`);
    const [line, ...rest] = await bell(u.approver);
    expect([line!.count, rest]).toEqual([30, []]);
    expect(line!.action).toEqual({ label: "Open calendar", href: "/calendar?cf_status=awaiting&view=list" });
    expect(await number(u.approver)).toBe(30);
    const task = await prisma.task.create({ data: { ...scope(), title: "Call", createdById: u.writer, ownerId: u.writer } as never });
    await prisma.brandMember.updateMany({ where: { brandId: brand, userId: u.writer }, data: { roleId: (await role(["brand.read", "content.create", "tasks.read"])).id } });
    await prisma.notification.create({ data: { ...scope(), userId: u.writer, kind: "TASK_ASSIGNED", taskId: task.id, dedupeKey: `t${++seq}`, createdAt: ago(60) } });
    for (const i of await prisma.contentItem.findMany({ where: { brandId: brand } })) await approve(u.approver, i.id);
    const list = await bell(u.writer);
    expect(list.map((n) => n.kind)).toEqual([...Array(30).fill("POST_NOTICE"), "TASK_ASSIGNED"]);
    expect(await number(u.writer)).toBe(31);
    const [ready] = await bell(u.publisher);
    expect([ready!.count, ready!.action!.href]).toEqual([30, "/calendar?cf_status=approved&view=list"]);
  }, 120_000);

  it("reading one line leaves the others and a message unread; without the event it is refused", async () => {
    for (const event of ["waiting", "waiting", "check", "message"]) {
      const id = await post(event === "check" ? "DRAFT_REVIEW" : "AWAITING_APPROVAL", { check: event === "check" ? "BLOCKER" : "PASS" });
      await prisma.notification.create({ data: { ...scope(), userId: u.approver, kind: "POST_NOTICE", data: { event, itemId: id, title: "T", text: "" }, dedupeKey: `n${++seq}` } });
    }
    expect(await lines(u.approver)).toEqual([["check", 1], ["message", 1], ["waiting", 2]]);
    const line = (await bell(u.approver)).find((n) => n.count === 2)!;
    const read = async (group: object) => {
      who.userId = u.approver;
      const res = await readRoute(new Request("http://x/api/v1/me/notifications/read", { method: "POST", headers: { "X-Workspace-Id": w.ws }, body: JSON.stringify({ group }) }));
      return [res.status, ((await res.json()) as { updated?: number }).updated];
    };
    const group = { kind: "POST_NOTICE", brandId: brand, upTo: line.createdAt };
    expect(await read(group)).toEqual([400, undefined]);
    expect(await read({ ...group, upTo: new Date(Date.now() + 1000).toISOString(), event: "waiting" })).toEqual([200, 2]);
    expect(await lines(u.approver)).toEqual([["check", 1], ["message", 1]]);
  });
});
