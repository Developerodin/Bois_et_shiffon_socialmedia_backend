import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));

import { prisma } from "@/server/db/prisma";
import { GET as read, PATCH as patch } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content-workflows/[workflowId]/route";

/**
 * Editing the plan at REVIEW_PLAN (remove-post, change-post): only at that gate, only this workflow's posts, products
 * and accounts checked against the brand and the workflow's product mode, and taking turns with an approval.
 */
let ws: string;
let brand: string;
let products: string[];
let ig: string;
let ig2: string;
let igBroken: string;
let fb: string;
let foreign: { product: string; connection: string; workflow: string; post: string };
const owner = { id: "" };
const viewer = { id: "" };

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-plan-edit" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "agents.read", "agents.run"] } });
  const readOnly = await prisma.role.create({ data: { workspaceId: ws, slug: "viewer", name: "viewer", permissions: ["brand.read", "agents.read"] } });
  owner.id = (await prisma.user.create({ data: { email: "owner@plan-edit.test", name: "Owner" } })).id;
  viewer.id = (await prisma.user.create({ data: { email: "viewer@plan-edit.test", name: "Viewer" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner.id, roleId: role.id } });
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: viewer.id, roleId: readOnly.id } });
  products = [];
  for (const title of ["Oak table", "Oak chair", "Walnut shelf", "Pine stool"]) {
    products.push((await prisma.product.create({ data: { workspaceId: ws, brandId: brand, source: "MANUAL", title, url: null, inStock: true } })).id);
  }
  const conn = (provider: "INSTAGRAM" | "META", externalAccountId: string, status: "ACTIVE" | "ERROR" = "ACTIVE", where = { workspaceId: ws, brandId: brand }) =>
    prisma.integrationConnection.create({ data: { ...where, provider, externalAccountId, displayName: externalAccountId, status, scopes: [], credentialKeyVersion: 1, connectedByUserId: owner.id } }).then((c) => c.id);
  ig = await conn("INSTAGRAM", "ig1");
  ig2 = await conn("INSTAGRAM", "ig2");
  igBroken = await conn("INSTAGRAM", "ig3", "ERROR");
  fb = await conn("META", "page1");

  const ows = (await prisma.workspace.create({ data: { name: "O", slug: "o-plan-edit" } })).id;
  const ob = (await prisma.brand.create({ data: { workspaceId: ows, slug: "o", displayName: "Other" } })).id;
  const otherWf = await prisma.contentWorkflow.create({ data: { workspaceId: ows, brandId: ob, requestId: "other", source: "web-wizard", status: "REVIEW_PLAN", input: {} } });
  foreign = {
    product: (await prisma.product.create({ data: { workspaceId: ows, brandId: ob, source: "MANUAL", title: "Theirs", inStock: true } })).id,
    connection: await conn("INSTAGRAM", "ig-other", "ACTIVE", { workspaceId: ows, brandId: ob }),
    workflow: otherWf.id,
    post: (await prisma.contentItem.create({ data: { workspaceId: ows, brandId: ob, title: "Theirs", channel: "INSTAGRAM_POST", status: "PLANNED", workflowId: otherWf.id } })).id,
  };
});

beforeEach(() => {
  who.userId = owner.id;
});

const base = () => `http://x/api/v1/workspaces/${ws}/brands/${brand}`;
const params = (id: string) => ({ params: Promise.resolve({ workspaceId: ws, brandId: brand, workflowId: id }) });
const act = (id: string, body: unknown) =>
  patch(new Request(`${base()}/content-workflows/${id}`, { method: "PATCH", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), params(id));
const review = async (id: string) =>
  ((await (await read(new Request(`${base()}/content-workflows/${id}`), params(id))).json()) as { workflow: { status: string; review?: { posts: { id: string; productIds: string[]; connectionId: string | null }[]; products: { id: string }[] } } }).workflow;

let n = 0;
/** A workflow on two Instagram accounts waiting at REVIEW_PLAN after a Planner run, with `count` planned posts from one idea on the first. */
async function planned(over: { productMode?: string; productIds?: string[]; count?: number; status?: "REVIEW_PLAN" | "RUNNING" | "CANCELLED" | "REVIEW_BRIEFS" } = {}) {
  const requestId = `plan-edit-${++n}`;
  const input = { requestId, source: "web-wizard", start: "planner", targets: [{ channel: "INSTAGRAM_POST", connectionId: ig }, { channel: "INSTAGRAM_POST", connectionId: ig2 }], productMode: over.productMode ?? "catalogue", productIds: over.productIds ?? [] };
  const wf = await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: brand, requestId, source: "web-wizard", status: over.status ?? "REVIEW_PLAN", input, createdByUserId: owner.id } });
  await prisma.agentRun.create({ data: { workspaceId: ws, brandId: brand, agentKey: "planner", trigger: "manual", status: "SUCCEEDED", workflowId: wf.id, input: { chain: true, workflowId: wf.id } } });
  const idea = (await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: requestId, title: "Care for oak", summary: "s", angle: "a", channels: ["INSTAGRAM_POST"], decision: "RECOMMEND", reason: "r", score: 50, status: "PLANNED" } })).id;
  const posts: string[] = [];
  for (let i = 0; i < (over.count ?? 2); i++) {
    posts.push((await prisma.contentItem.create({
      data: { workspaceId: ws, brandId: brand, title: `Post ${i}`, channel: "INSTAGRAM_POST", status: "PLANNED", workflowId: wf.id, connectionId: ig, opportunityId: idea, productIds: [products[0]], scheduledFor: new Date(Date.now() + (i + 1) * 86_400_000) },
    })).id);
  }
  return { id: wf.id, posts, idea };
}
const item = (id: string) => prisma.contentItem.findUniqueOrThrow({ where: { id }, select: { status: true, productIds: true, connectionId: true } });

describe("removing a planned post", () => {
  it("cancels it, a repeat answers as done, and the review lists the rest", async () => {
    const wf = await planned();
    const res = await act(wf.id, { action: "remove-post", postId: wf.posts[0] });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(((await res.json()) as { workflow: { status: string } }).workflow.status).toBe("REVIEW_PLAN");
    expect((await item(wf.posts[0])).status).toBe("CANCELLED");
    expect((await act(wf.id, { action: "remove-post", postId: wf.posts[0] })).status).toBe(200);
    expect((await review(wf.id)).review!.posts.map((p) => p.id)).toEqual([wf.posts[1]]);
    // The idea still has a post: it stays planned.
    expect((await prisma.opportunity.findUniqueOrThrow({ where: { id: wf.idea } })).status).toBe("PLANNED");
  });

  it("removing the last post leaves the plan at its gate, refuses approving it, and gives the idea back", async () => {
    const wf = await planned({ count: 1 });
    expect((await act(wf.id, { action: "remove-post", postId: wf.posts[0] })).status).toBe(200);
    const view = await review(wf.id);
    expect(view.status).toBe("REVIEW_PLAN");
    expect(view.review!.posts).toEqual([]);
    const approve = await act(wf.id, { action: "approve", stage: "plan" });
    expect(approve.status).toBe(409);
    expect(((await approve.json()) as { detail: string }).detail).toMatch(/No posts are left to approve/);
    expect(await prisma.agentRun.count({ where: { workflowId: wf.id, agentKey: "brief" } })).toBe(0);
    expect(await prisma.opportunity.findUniqueOrThrow({ where: { id: wf.idea } })).toMatchObject({ status: "NEW", workflowId: null }); // nobody shortlisted it
    // Cancel still works.
    expect((await act(wf.id, { action: "cancel" })).status).toBe(200);
  });
});

describe("changing a planned post", () => {
  it("sets its products (stored once, at most three) and its account, or draft only when the idea has no account's copy", async () => {
    const wf = await planned();
    const res = await act(wf.id, { action: "change-post", postId: wf.posts[0], productIds: [products[1], products[2]], connectionId: ig2 });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await item(wf.posts[0])).toMatchObject({ status: "PLANNED", productIds: [products[1], products[2]], connectionId: ig2 });
    // The review names the new products.
    expect((await review(wf.id)).review!.products.map((p) => p.id).sort()).toEqual([products[0], products[1], products[2]].sort());
    // The idea's other post is on an account: draft only beside it is refused, as at the start.
    const beside = await act(wf.id, { action: "change-post", postId: wf.posts[0], connectionId: null });
    expect(beside.status).toBe(422);
    expect(((await beside.json()) as { detail: string }).detail).toBe("Choose accounts or draft only for a channel, not both");
    expect(await item(wf.posts[0])).toMatchObject({ connectionId: ig2 });
    expect((await act(wf.id, { action: "change-post", postId: wf.posts[0], productIds: [] })).status).toBe(200);
    expect((await item(wf.posts[0])).productIds).toEqual([]);
    // The other post is untouched.
    expect(await item(wf.posts[1])).toMatchObject({ productIds: [products[0]], connectionId: ig });
    // The idea's only post can go to draft only, and back.
    const one = await planned({ count: 1 });
    expect((await act(one.id, { action: "change-post", postId: one.posts[0], connectionId: null })).status).toBe(200);
    expect(await item(one.posts[0])).toMatchObject({ connectionId: null });
    expect((await act(one.id, { action: "change-post", postId: one.posts[0], connectionId: ig2 })).status).toBe(200);
  });

  it("started before the rule with an account and draft only: no move makes a draft only copy beside an account's", async () => {
    const wf = await planned();
    const input = (await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: wf.id } })).input as { targets: unknown[] };
    await prisma.contentWorkflow.update({ where: { id: wf.id }, data: { input: { ...input, targets: [{ channel: "INSTAGRAM_POST", connectionId: ig }, { channel: "INSTAGRAM_POST", connectionId: null }] } } });
    await prisma.contentItem.updateMany({ where: { id: { in: wf.posts } }, data: { connectionId: null } });
    // Both copies draft only: moving one to the account would leave the other beside it.
    const res = await act(wf.id, { action: "change-post", postId: wf.posts[0], connectionId: ig });
    expect(((await res.json()) as { detail: string }).detail).toBe("Choose accounts or draft only for a channel, not both");
    expect(await item(wf.posts[0])).toMatchObject({ connectionId: null });
    // Once the other copy is removed, it can.
    expect((await act(wf.id, { action: "remove-post", postId: wf.posts[1] })).status).toBe(200);
    expect((await act(wf.id, { action: "change-post", postId: wf.posts[0], connectionId: ig })).status).toBe(200);
  });

  it("refuses another brand's product or account, the wrong network, a broken account, and too many products", async () => {
    const wf = await planned();
    const before = await item(wf.posts[0]);
    for (const body of [
      { productIds: [foreign.product] },
      { productIds: ["no-such-product"] },
      { connectionId: foreign.connection },
      { connectionId: fb },
      { connectionId: igBroken },
    ]) {
      const res = await act(wf.id, { action: "change-post", postId: wf.posts[0], ...body });
      expect(res.status, JSON.stringify(body)).toBe(422);
    }
    expect((await act(wf.id, { action: "change-post", postId: wf.posts[0], productIds: products })).status).toBe(422);
    expect((await act(wf.id, { action: "change-post", postId: wf.posts[0] })).status).toBe(422);
    expect((await act(wf.id, { action: "change-post", postId: wf.posts[0], channel: "FACEBOOK_POST" })).status).toBe(422);
    expect(await item(wf.posts[0])).toEqual(before);
  });

  it("keeps a manual workflow to its products and a brand-post workflow to none", async () => {
    const manual = await planned({ productMode: "manual", productIds: [products[0], products[1]] });
    expect((await act(manual.id, { action: "change-post", postId: manual.posts[0], productIds: [products[1]] })).status).toBe(200);
    expect((await act(manual.id, { action: "change-post", postId: manual.posts[0], productIds: [products[2]] })).status).toBe(422);
    expect((await act(manual.id, { action: "change-post", postId: manual.posts[0], productIds: [] })).status).toBe(422);
    // Its review lists all its products, so the person can pick among them.
    expect((await review(manual.id)).review!.products.map((p) => p.id).sort()).toEqual([products[0], products[1]].sort());
    const none = await planned({ productMode: "none" });
    expect((await act(none.id, { action: "change-post", postId: none.posts[0], productIds: [products[0]] })).status).toBe(422);
    expect((await act(none.id, { action: "change-post", postId: none.posts[0], productIds: [] })).status).toBe(200);
  });
});

describe("when the plan can't be edited", () => {
  it("only at REVIEW_PLAN: running, at the briefs or cancelled is a 409", async () => {
    for (const status of ["RUNNING", "REVIEW_BRIEFS", "CANCELLED"] as const) {
      const wf = await planned({ status });
      expect((await act(wf.id, { action: "remove-post", postId: wf.posts[0] })).status, status).toBe(409);
      expect((await act(wf.id, { action: "change-post", postId: wf.posts[0], connectionId: null })).status, status).toBe(409);
      expect((await item(wf.posts[0])).status).toBe("PLANNED");
    }
  });

  it("another workflow's post or another brand's workflow is a 404; a removed post can't be changed", async () => {
    const wf = await planned();
    const other = await planned();
    expect((await act(wf.id, { action: "remove-post", postId: other.posts[0] })).status).toBe(404);
    expect((await act(wf.id, { action: "change-post", postId: foreign.post, connectionId: null })).status).toBe(404);
    expect((await act(foreign.workflow, { action: "remove-post", postId: foreign.post })).status).toBe(404);
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: foreign.post } })).status).toBe("PLANNED");
    await act(wf.id, { action: "remove-post", postId: wf.posts[0] });
    expect((await act(wf.id, { action: "change-post", postId: wf.posts[0], connectionId: null })).status).toBe(409);
  });

  it("needs agents.run, as approving does", async () => {
    const wf = await planned();
    who.userId = viewer.id;
    expect((await act(wf.id, { action: "remove-post", postId: wf.posts[0] })).status).toBe(403);
    expect((await item(wf.posts[0])).status).toBe("PLANNED");
  });
});

describe("an edit and an approval at once", () => {
  it("take turns: one Brief writer at most, and an edit refused after the approval changed nothing", async () => {
    for (let i = 0; i < 3; i++) {
      const wf = await planned();
      const [edit, approve] = await Promise.all([
        act(wf.id, { action: "change-post", postId: wf.posts[0], connectionId: ig2 }),
        act(wf.id, { action: "approve", stage: "plan" }),
      ]);
      expect(approve.status).toBe(202);
      expect([200, 409]).toContain(edit.status);
      expect(await prisma.agentRun.count({ where: { workflowId: wf.id, agentKey: "brief" } })).toBe(1);
      expect((await item(wf.posts[0])).connectionId).toBe(edit.status === 200 ? ig2 : ig);
      // Out of the way, so the next round's approval isn't folded into this Brief writer.
      await prisma.agentRun.updateMany({ where: { workflowId: wf.id, agentKey: "brief" }, data: { status: "SUCCEEDED" } });
    }
  });

  it("an edit and a cancel at once: the workflow and the post end cancelled, whichever lands first", async () => {
    for (let i = 0; i < 3; i++) {
      const wf = await planned();
      const [edit, cancel] = await Promise.all([
        act(wf.id, { action: "change-post", postId: wf.posts[0], productIds: [products[1]] }),
        act(wf.id, { action: "cancel" }),
      ]);
      expect(cancel.status).toBe(200);
      expect([200, 409]).toContain(edit.status);
      expect((await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: wf.id } })).status).toBe("CANCELLED");
      expect((await item(wf.posts[0])).status).toBe("CANCELLED");
    }
  });
});
