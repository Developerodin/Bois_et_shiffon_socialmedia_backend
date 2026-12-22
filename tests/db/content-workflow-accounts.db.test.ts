import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));
// What auto-publish asks to book; booking itself is tested elsewhere.
const booked = vi.hoisted(() => vi.fn());
vi.mock("@/server/services/publishing", async (orig) => ({ ...(await orig<object>()), schedulePublication: booked }));

import { prisma } from "@/server/db/prisma";
import { POST as start } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content-workflows/route";
import { PATCH as patch } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content-workflows/[workflowId]/route";
import { plannerAgent } from "@/server/agents/definitions/planner";
import { autoPublish } from "@/server/services/automations";
import { releaseState, renamePost } from "@/server/services/publishing";

/**
 * One workflow posting to several accounts of one channel (MULTI_ACCOUNT_WORKFLOWS_ENABLED): the start's checks with
 * the switch off and on, a copy per account, plan edits, a "brief" start, and what auto-publish books.
 */
let ws: string;
let brand: string;
let pageA: string;
let pageB: string;
let pageC: string;
let pin: string;
let foreign: string;
let n = 0;

const connect = (provider: "META" | "PINTEREST", name: string, brandId = brand) =>
  prisma.integrationConnection.create({ data: { workspaceId: ws, brandId, provider, externalAccountId: name, displayName: name, scopes: [], credentialKeyVersion: 1, connectedByUserId: who.userId } }).then((c) => c.id);

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-accounts" } })).id;
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "agents.read", "agents.run", "integrations.manage"] } });
  who.userId = (await prisma.user.create({ data: { email: "owner@accounts.test", name: "Owner" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: who.userId, roleId: role.id } });
  await prisma.creditEntry.create({ data: { workspaceId: ws, delta: 500, reason: "plan-credits", refId: "test" } });
});

/** A fresh brand per test, with three Pages and Pinterest. */
beforeEach(async () => {
  booked.mockReset();
  vi.stubEnv("MULTI_ACCOUNT_WORKFLOWS_ENABLED", "true");
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: `b${++n}`, displayName: "Oak & Co" } })).id;
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: brand, automations: { autoPublish: true } } });
  pageA = await connect("META", "Page A");
  pageB = await connect("META", "Page B");
  pageC = await connect("META", "Page C");
  pin = await connect("PINTEREST", "Pins");
  const other = (await prisma.brand.create({ data: { workspaceId: ws, slug: `o${n}`, displayName: "Other" } })).id;
  foreign = await connect("META", "Theirs", other);
});

const url = () => `http://x/api/v1/workspaces/${ws}/brands/${brand}/content-workflows`;
const json = (method: string, body: unknown) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const fb = (connectionId: string | null, over: object = {}) => ({ channel: "FACEBOOK_POST", connectionId, ...over });
const DRAFT = fb(null, { draftOnly: true });
const idea = async () =>
  (await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: `k${++n}`, title: "Care for oak", summary: "s", angle: "a", channels: ["FACEBOOK_POST"], decision: "RECOMMEND", reason: "r", score: 50 } })).id;
const post = async (targets: unknown[], over: object = {}) =>
  start(new Request(url(), json("POST", { requestId: `accounts-${++n}-${Date.now()}`, source: "web-wizard", productMode: "none", targets, ideaIds: [await idea()], ...over })), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
const refused = async (res: Response) => {
  expect(res.status).toBe(422);
  return ((await res.json()) as { detail: string }).detail;
};
const started = async (res: Response) => {
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as { workflow: { id: string; input: { targets: unknown[] } } }).workflow;
};
const act = (id: string, body: unknown) =>
  patch(new Request(`${url()}/${id}`, json("PATCH", body)), { params: Promise.resolve({ workspaceId: ws, brandId: brand, workflowId: id }) });

/** Runs the workflow's Planner: one Facebook post per idea, or `posts`. */
async function plan(workflowId: string, posts?: object[]) {
  const ideas = ((await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: workflowId } })).input as { ideaIds?: string[] }).ideaIds ?? [];
  const out = posts ?? ideas.map((opportunityId) => ({ opportunityId, campaignId: "", title: "Care for oak", channel: "FACEBOOK_POST", pillar: "p", angle: "a" }));
  await plannerAgent.run({ runId: "run", userId: who.userId, brand: { workspaceId: ws, brandId: brand, displayName: "Oak & Co" }, log: async () => {}, ai: { generateObject: async () => ({ posts: out }) } } as never, { chain: true, workflowId });
  return postsOf(workflowId);
}
const postsOf = (workflowId: string) => prisma.contentItem.findMany({ where: { workflowId, status: { not: "CANCELLED" } }, orderBy: { createdAt: "asc" } });
/** The Planner's last writes undone: its ideas not marked planned, the workflow not at review yet. */
async function cutOff(workflowId: string) {
  await prisma.opportunity.updateMany({ where: { brandId: brand }, data: { status: "NEW" } });
  await prisma.contentWorkflow.update({ where: { id: workflowId }, data: { status: "PLANNING" } });
}
/** Approves a post as it stands, then lets auto-publish at it. */
async function approve(itemId: string) {
  await prisma.contentVersion.create({ data: { contentItemId: itemId, version: 1, body: {}, createdBy: "agent" } });
  await prisma.contentItem.update({ where: { id: itemId }, data: { status: "APPROVED", scheduledFor: new Date(Date.now() + 5 * 86_400_000) } });
  await autoPublish({ workspaceId: ws, brandId: brand, userId: who.userId }, itemId);
}
/** A workflow started before draft only beside an account was refused (2026-12-22): its targets as stored then. */
async function legacy(targets: unknown[]) {
  const wf = await started(await post(targets.filter((t) => (t as { connectionId: string | null }).connectionId)));
  const input = (await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: wf.id } })).input as object;
  await prisma.contentWorkflow.update({ where: { id: wf.id }, data: { input: { ...input, targets } as never } });
  return wf;
}
const bookedOn = () => booked.mock.calls.map(([b]) => [(b as { itemId: string }).itemId, (b as { connectionId: string }).connectionId]);

describe("starting", () => {
  it("with the switch off, refuses a second destination on a channel as before, and starts nothing", async () => {
    vi.stubEnv("MULTI_ACCOUNT_WORKFLOWS_ENABLED", "false");
    for (const targets of [[fb(pageA), fb(pageB)], [fb(pageA), DRAFT]]) expect(await refused(await post(targets))).toBe("One destination per channel for now");
    expect(await prisma.contentWorkflow.count({ where: { brandId: brand } })).toBe(0);
  });

  it("with it on, takes several accounts, but not the same one twice, nor draft only beside an account, nor another brand's", async () => {
    expect((await started(await post([fb(pageA), fb(pageB)]))).input.targets).toEqual([fb(pageA), fb(pageB)]);
    expect((await started(await post([DRAFT, { channel: "PINTEREST_PIN", connectionId: pin }]))).input.targets).toHaveLength(2);
    for (const targets of [[fb(pageA), DRAFT], [DRAFT, fb(pageA), fb(pageB)]]) expect(await refused(await post(targets))).toBe("Choose accounts or draft only for a channel, not both");
    const twice = "Choose each account, or draft only, once per channel";
    expect(await refused(await post([fb(pageA), fb(pageA)]))).toBe(twice);
    expect(await refused(await post([DRAFT, fb(null, { draftOnly: false })]))).toBe(twice);
    expect(await refused(await post([fb(pageA), fb(foreign)]))).toContain("isn't connected to this brand");
  });

  it("takes 9 accounts and networks, not channels, and refuses a tenth in plain words", async () => {
    const igs = await Promise.all(Array.from({ length: 7 }, (_, i) => prisma.integrationConnection.create({ data: { workspaceId: ws, brandId: brand, provider: "INSTAGRAM", externalAccountId: `ig${i}`, displayName: `@${i}`, scopes: [], credentialKeyVersion: 1, connectedByUserId: who.userId } })));
    const nine = [...igs.flatMap((c) => ["INSTAGRAM_POST", "INSTAGRAM_CAROUSEL", "INSTAGRAM_STORY"].map((channel) => ({ channel, connectionId: c.id }))), fb(pageA), { channel: "PINTEREST_PIN", connectionId: pin }];
    expect((await started(await post(nine))).input.targets).toHaveLength(23);
    expect(await refused(await post([...nine, fb(pageB)]))).toBe("Choose at most 9 accounts and networks for one workflow");
  });
});

describe("planning and approving", () => {
  it("started before the rule, one idea on two Pages and draft only: three posts; only the Pages' own posts are booked, each on its Page", async () => {
    const wf = await legacy([fb(pageA), fb(pageB), DRAFT]);
    const posts = await plan(wf.id);
    expect(posts.map((p) => p.connectionId)).toEqual([pageA, pageB, null]);
    expect(new Set(posts.map((p) => p.scheduledFor!.getTime())).size).toBe(1);
    // The job runs again, cut off before it marked the idea and moved on: nothing is doubled.
    await cutOff(wf.id);
    await plan(wf.id).catch(() => null);
    expect(await postsOf(wf.id)).toHaveLength(3);
    for (const p of posts) await approve(p.id);
    expect(bookedOn()).toEqual([[posts[0]!.id, pageA], [posts[1]!.id, pageB]]);

    // The post's panel names the account each copy is for, and no account for the draft only one.
    const see = async (id: string) => {
      const r = (await releaseState({ workspaceId: ws, brandId: brand }, id, new Set(["content.approve"]), who.userId)) as { goesOut: { account: string | null }; copyFor?: unknown };
      return [r.goesOut.account, r.copyFor];
    };
    expect(await see(posts[0]!.id)).toEqual(["Page A", { account: "Page A", draftOnly: false, ready: true }]);
    expect(await see(posts[2]!.id)).toEqual([null, { account: null, draftOnly: true, ready: false }]);
  });

  it("a cut-off run's retry plans only the account left without its post", async () => {
    const wf = await started(await post([fb(pageA), fb(pageB)]));
    const [first, second] = await plan(wf.id);
    await prisma.contentItem.delete({ where: { id: second!.id } });
    await cutOff(wf.id);
    const after = await plan(wf.id);
    expect(after.map((p) => p.connectionId)).toEqual([pageA, pageB]);
    expect(after[0]!.id).toBe(first!.id);
  });

  it("one Page needing reconnecting: its post stays a draft with one notice, the other Page's goes out", async () => {
    const wf = await started(await post([fb(pageA), fb(pageB)]));
    await prisma.integrationConnection.update({ where: { id: pageB }, data: { status: "ERROR" } });
    const posts = await plan(wf.id);
    expect(posts.map((p) => p.connectionId)).toEqual([pageA, pageB]);
    expect((await prisma.notification.findMany({ where: { brandId: brand, kind: "CHANNEL_DISCONNECTED" } })).map((x) => x.data)).toEqual([{ provider: "META", count: 1 }]);
    for (const p of posts) await approve(p.id);
    expect(bookedOn()).toEqual([[posts[0]!.id, pageA]]);
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: posts[1]!.id } })).status).toBe("APPROVED");
    const panel = (await releaseState({ workspaceId: ws, brandId: brand }, posts[1]!.id, new Set(["content.approve"]), who.userId)) as { copyFor?: unknown };
    expect(panel.copyFor).toEqual({ account: "Page B", draftOnly: false, ready: false });
  });

  it("a workflow with one account per channel says nothing of copies", async () => {
    const wf = await started(await post([fb(pageA), { channel: "PINTEREST_PIN", connectionId: pin }]));
    const [only] = await plan(wf.id);
    expect(await releaseState({ workspaceId: ws, brandId: brand }, only!.id, new Set(["content.approve"]), who.userId)).not.toHaveProperty("copyFor");
  });
});

describe("changing the plan", () => {
  const move = async (wf: string, postId: string, connectionId: string | null) => act(wf, { action: "change-post", postId, connectionId });

  it("refuses an account outside the workflow and one that has the idea's post already; a removed copy frees its account", async () => {
    const wf = await legacy([fb(pageA), fb(pageB), DRAFT]);
    const [a, b, none] = await plan(wf.id);
    expect(await refused(await move(wf.id, a!.id, pageC))).toContain("isn't one this workflow was started with");
    expect(await refused(await move(wf.id, a!.id, pageB))).toBe("That account already has its copy of this post");
    expect(await refused(await move(wf.id, a!.id, null))).toBe("This post already has a draft only copy");
    expect((await move(wf.id, a!.id, pageA)).status).toBe(200); // where it is already
    expect((await act(wf.id, { action: "remove-post", postId: b!.id })).status).toBe(200);
    expect((await move(wf.id, none!.id, pageB)).status).toBe(200);
    expect((await postsOf(wf.id)).map((p) => p.connectionId)).toEqual([pageA, pageB]);
  });

  it("two moves onto one account at the same moment: one gets it", async () => {
    const wf = await started(await post([fb(pageA), fb(pageB), fb(pageC)]));
    const [a, b, c] = await plan(wf.id);
    await act(wf.id, { action: "remove-post", postId: c!.id });
    const res = await Promise.all([move(wf.id, a!.id, pageC), move(wf.id, b!.id, pageC)]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 422]);
  });

  it("a campaign's post with no idea is told apart by its title", async () => {
    const campaignId = (await prisma.campaign.create({ data: { workspaceId: ws, brandId: brand, name: "Oak week", startsAt: new Date(), endsAt: new Date(Date.now() + 20 * 86_400_000) } })).id;
    const wf = await started(await post([fb(pageA), fb(pageB)], { campaignId, ideaIds: undefined }));
    const about = (title: string) => ({ opportunityId: "", campaignId, title, channel: "FACEBOOK_POST", pillar: "p", angle: "a" });
    const posts = await plan(wf.id, [about("One"), about("Two")]);
    expect(posts.map((p) => [p.title, p.connectionId, p.campaignId])).toEqual([["One", pageA, campaignId], ["One", pageB, campaignId], ["Two", pageA, campaignId], ["Two", pageB, campaignId]]);
    expect((await move(wf.id, posts[0]!.id, pageB)).status).toBe(422);
    await act(wf.id, { action: "remove-post", postId: posts[1]!.id });
    expect((await move(wf.id, posts[0]!.id, pageB)).status).toBe(200);
  });

  it("a campaign's post renamed since is still told apart by the title it was planned with", async () => {
    const campaignId = (await prisma.campaign.create({ data: { workspaceId: ws, brandId: brand, name: "Oak week", startsAt: new Date(), endsAt: new Date(Date.now() + 20 * 86_400_000) } })).id;
    const wf = await started(await post([fb(pageA), fb(pageB), fb(pageC)], { campaignId, ideaIds: undefined }));
    const about = (title: string) => ({ opportunityId: "", campaignId, title, channel: "FACEBOOK_POST", pillar: "p", angle: "a" });
    const [a, b, c, otherA, otherB] = await plan(wf.id, [about("One"), about("Two")]);
    const rename = (p: { id: string; title: string }, to: string) => renamePost({ workspaceId: ws, brandId: brand, userId: who.userId }, p.id, p.title, to);
    await rename(a!, "Three");
    await rename({ ...a!, title: "Three" }, "Four");
    expect((await move(wf.id, a!.id, pageB)).status).toBe(422); // the one moved was renamed
    expect((await move(wf.id, b!.id, pageA)).status).toBe(422); // the one already there was
    // Another post given that title doesn't become its copy.
    await act(wf.id, { action: "remove-post", postId: c!.id });
    await act(wf.id, { action: "remove-post", postId: b!.id });
    await rename(otherB!, "One");
    expect((await move(wf.id, a!.id, pageB)).status).toBe(200);
    expect((await move(wf.id, otherA!.id, pageB)).status).toBe(422);
  });

  it("a one-account workflow moves to any active account with the switch off, only to its own (or draft only) with it on", async () => {
    const wf = await started(await post([fb(pageA)]));
    const [only] = await plan(wf.id);
    expect(await refused(await move(wf.id, only!.id, pageB))).toContain("isn't one this workflow was started with");
    expect((await move(wf.id, only!.id, null)).status).toBe(200);
    expect((await move(wf.id, only!.id, pageA)).status).toBe(200);
    vi.stubEnv("MULTI_ACCOUNT_WORKFLOWS_ENABLED", "false");
    expect((await move(wf.id, only!.id, pageB)).status).toBe(200);
  });
});

describe("carrying on waiting posts", () => {
  const waiting = async () => {
    const make = (title: string, connectionId: string | null) => prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title, channel: "FACEBOOK_POST", status: "PLANNED", connectionId, scheduledFor: new Date(Date.now() + ++n * 60_000 + 86_400_000) } });
    return [await make("a", pageA), await make("b", pageB), await make("none", null)];
  };
  const carryOn = async () => started(await post([], { start: "brief", source: "web-chain", productMode: "catalogue", ideaIds: undefined }));

  it("posts on several accounts: a target for each, and each is booked on its own account, the one without on none", async () => {
    const items = await waiting();
    const wf = await carryOn();
    expect(wf.input.targets).toEqual([fb(pageA), fb(pageB), fb(null)]);
    for (const i of items) await approve(i.id);
    expect(bookedOn()).toEqual([[items[0]!.id, pageA], [items[1]!.id, pageB]]);
  });

  it("with the switch off, one target per channel and the post without an account on the first active one, as before", async () => {
    vi.stubEnv("MULTI_ACCOUNT_WORKFLOWS_ENABLED", "false");
    const items = await waiting();
    const wf = await carryOn();
    expect(wf.input.targets).toEqual([fb(pageA)]);
    for (const i of items) await approve(i.id);
    expect(bookedOn()).toEqual([[items[0]!.id, pageA], [items[1]!.id, pageB], [items[2]!.id, pageA]]);
  });
});
