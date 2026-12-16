import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));

import { prisma } from "@/server/db/prisma";
import { GET as list } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { creatorAgent } from "@/server/agents/definitions/creator";
import { qualityAgent } from "@/server/agents/definitions/quality";

/**
 * Phase 5 on a real database: the Creator ↔ Quality loop with a model that keeps finding a blocker stops after two
 * automatic rewrites (owner answer 4), the post reads "needs attention", and a person's Rewrite (the content route's
 * "rewrite") starts one Creator run: permission-checked, version-checked, and one run for a double click. Then
 * Quality's product rows on a manual workflow's post with the product links it carries.
 */
let ws: string;
let brand: string;
let products: { oak: string; walnut: string };
const owner = { id: "" };
const viewer = { id: "" };

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-rewrite-cap" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: brand, websiteUrl: "https://www.oak.example/fr" } });
  const writer = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "content.read", "content.create", "agents.run"] } });
  const reader = await prisma.role.create({ data: { workspaceId: ws, slug: "viewer", name: "viewer", permissions: ["brand.read", "content.read"] } });
  owner.id = (await prisma.user.create({ data: { email: "owner@cap.test", name: "Owner" } })).id;
  viewer.id = (await prisma.user.create({ data: { email: "viewer@cap.test", name: "Viewer" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner.id, roleId: writer.id } });
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: viewer.id, roleId: reader.id } });
  const product = (title: string, handle: string) =>
    prisma.product.create({ data: { workspaceId: ws, brandId: brand, source: "MANUAL", title, url: `https://www.oak.example/products/${handle}`, inStock: true, description: `${title}, solid wood.` } });
  products = { oak: (await product("Oak table", "oak-table")).id, walnut: (await product("Walnut shelf", "walnut-shelf")).id };
});

beforeEach(() => {
  who.userId = owner.id;
});

const blocker = { results: [{ check: "Product accuracy", status: "blocker", note: "Claims FSC", fix: "Remove the FSC claim." }] };
type Call = { schemaName: string; mock: unknown; prompt: string; links?: unknown };
const calls: Call[] = [];
const ctx = (quality: unknown = blocker) =>
  ({
    runId: "test-run", userId: owner.id, brand: { workspaceId: ws, brandId: brand, displayName: "Oak & Co" }, log: vi.fn(async () => {}),
    ai: { generateObject: async (input: Call) => (calls.push(input), input.schemaName === "quality_review" ? quality : input.mock) },
  }) as never;
const base = () => `http://x/api/v1/workspaces/${ws}/brands/${brand}`;
const params = (contentId?: string) => Promise.resolve({ workspaceId: ws, brandId: brand, ...(contentId ? { contentId } : {}) });
const rewrite = (id: string, version: number) =>
  act(new Request(`${base()}/content/${id}`, { method: "POST", body: JSON.stringify({ action: "rewrite", version }), headers: { "content-type": "application/json" } }), { params: params(id) as never });
const listed = async (id: string) => {
  const res = await list(new Request(`${base()}/content?id=${id}`), { params: params() as never });
  return ((await res.json()) as { items: { id: string; needsAttention: boolean }[] }).items.find((i) => i.id === id)!;
};
const newPost = (over: object = {}) =>
  prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "Care for oak", channel: "INSTAGRAM_POST", status: "BRIEF_READY", brief: { keyMessage: "Oil twice a year" }, productIds: [products.oak], ...over } });
const versions = (id: string) => prisma.contentVersion.count({ where: { contentItemId: id } });

describe("the rewrite cap", () => {
  it("rewrites twice after a blocker, then needs attention with no third automatic run", async () => {
    const post = await newPost();
    await creatorAgent.run(ctx(), {}); // v1
    await qualityAgent.run(ctx(), {}); // blocked
    expect((await listed(post.id)).needsAttention).toBe(false);
    for (const n of [2, 3]) {
      await creatorAgent.run(ctx(), {}); // automatic rewrite
      expect(await versions(post.id)).toBe(n);
      await qualityAgent.run(ctx(), {});
    }
    // The Creator got the findings and their fix.
    expect(calls.filter((c) => c.schemaName === "content_draft").at(-1)!.prompt).toContain("- [blocker] Product accuracy: Claims FSC Fix: Remove the FSC claim.");
    await expect(creatorAgent.run(ctx(), {})).rejects.toThrow(/Nothing to write/);
    expect(await versions(post.id)).toBe(3);
    expect((await listed(post.id)).needsAttention).toBe(true);

    // A person's Rewrite: a viewer can't, a stale version can't, a double click starts one run.
    who.userId = viewer.id;
    expect((await rewrite(post.id, 3)).status).toBe(403);
    who.userId = owner.id;
    expect((await rewrite(post.id, 2)).status).toBe(409);
    const [a, b] = await Promise.all([rewrite(post.id, 3), rewrite(post.id, 3)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const runs = await prisma.agentRun.findMany({ where: { brandId: brand, agentKey: "creator" }, select: { input: true } });
    expect(runs.map((r) => r.input)).toEqual([{ itemId: post.id }]);

    // That run (by id) writes v4; blocked again, the post still needs attention and no automatic run takes it.
    await creatorAgent.run(ctx(), { itemId: post.id });
    await qualityAgent.run(ctx(), { itemId: post.id });
    expect(await versions(post.id)).toBe(4);
    expect((await listed(post.id)).needsAttention).toBe(true);
    await expect(creatorAgent.run(ctx(), {})).rejects.toThrow(/Nothing to write/);
    // Once the version moved on, the old Rewrite is refused.
    expect((await rewrite(post.id, 3)).status).toBe(409);
    await prisma.contentItem.delete({ where: { id: post.id } });
  });

  it("a person's own edit restarts the count", async () => {
    const post = await newPost({ status: "DRAFT_REVIEW" });
    for (const [version, createdBy] of [[1, "agent"], [2, "agent"], [3, "agent"], [4, owner.id]] as const) {
      const v = await prisma.contentVersion.create({ data: { contentItemId: post.id, version, createdBy, body: { hook: "h", caption: "c", hashtags: [], slides: [], script: [], pinTitle: "", altText: "a", productIds: [products.oak] } } });
      await prisma.qualityCheck.create({ data: { contentVersionId: v.id, overall: "BLOCKER", results: blocker.results } });
    }
    expect((await listed(post.id)).needsAttention).toBe(false);
    await creatorAgent.run(ctx(), {}); // v5, the first automatic rewrite since the person's edit
    expect(await versions(post.id)).toBe(5);
    await prisma.contentItem.delete({ where: { id: post.id } });
  });
});

describe("Quality's product rows on a manual workflow's post", () => {
  it("checks identity, presence, product links and claims to confirm, and gives the Creator the page and description", async () => {
    const wf = await prisma.contentWorkflow.create({
      data: { workspaceId: ws, brandId: brand, requestId: "r-cap", source: "web-wizard", status: "RUNNING", input: { requestId: "r-cap", source: "web-wizard", targets: [], productMode: "manual", productIds: [products.oak] } },
    });
    const post = await newPost({ workflowId: wf.id, productIds: [products.oak] });
    calls.length = 0;
    await creatorAgent.run(ctx(), { workflowId: wf.id });
    const draft = calls.find((c) => c.schemaName === "content_draft")!;
    expect(draft.prompt).toContain('"url":"https://www.oak.example/products/oak-table"');
    expect(draft.prompt).toContain('"description":"Oak table, solid wood."');
    expect(draft.links).toEqual({ siteHost: "oak.example", productKeys: ["oak.example/products/oak-table"], handles: [] });

    // The next draft links the walnut shelf's page in the caption and swaps the product (as an approver's switch would).
    const v1 = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: post.id } });
    await prisma.contentVersion.create({
      data: { contentItemId: post.id, version: 2, createdBy: "agent", body: { ...(v1.body as object), caption: "Voir https://www.oak.example/products/walnut-shelf", productIds: [products.walnut], needsConfirmation: ["Livré en 48 h"] } },
    });
    await qualityAgent.run(ctx({ results: [] }), { workflowId: wf.id });
    const check = await prisma.qualityCheck.findFirstOrThrow({ where: { version: { contentItemId: post.id, version: 2 } } });
    const rows = check.results as { check: string; status: string }[];
    expect(check.overall).toBe("BLOCKER");
    expect(rows).toContainEqual(expect.objectContaining({ check: "Product identity", status: "blocker" }));
    expect(rows).toContainEqual(expect.objectContaining({ check: "Product present", status: "pass" }));
    expect(rows).toContainEqual(expect.objectContaining({ check: "Product link", status: "pass" })); // walnut is now the linked one
    expect(rows).toContainEqual(expect.objectContaining({ check: "Needs confirmation", status: "warn" }));
    // Only a person can fix the product: no automatic rewrite.
    await expect(creatorAgent.run(ctx(), { workflowId: wf.id })).rejects.toThrow(/Nothing to write/);
    // ...and a person's Rewrite is refused too (a new draft can't fix it), with no run started.
    const runs = await prisma.agentRun.count({ where: { brandId: brand, agentKey: "creator" } });
    expect((await rewrite(post.id, 2)).status).toBe(409);
    expect(await prisma.agentRun.count({ where: { brandId: brand, agentKey: "creator" } })).toBe(runs);
  });

  it("blocks a link to another product's page, written at the end of a sentence or with a variant", async () => {
    const post = await newPost({ status: "DRAFT_REVIEW" });
    const body = { hook: "h", caption: "Notre table. Voir aussi https://www.oak.example/products/walnut-shelf?variant=2.", hashtags: [], slides: [], script: [], pinTitle: "", altText: "a", productIds: [products.oak] };
    await prisma.contentVersion.create({ data: { contentItemId: post.id, version: 1, createdBy: "agent", body } });
    await qualityAgent.run(ctx({ results: [] }), { itemId: post.id });
    const check = await prisma.qualityCheck.findFirstOrThrow({ where: { version: { contentItemId: post.id } } });
    expect(check.overall).toBe("BLOCKER");
    expect(check.results).toContainEqual(expect.objectContaining({ check: "Product link", status: "blocker", note: expect.stringContaining("page of Walnut shelf") }));
    await prisma.contentItem.delete({ where: { id: post.id } });
  });
});
