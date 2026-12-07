import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));

import { prisma } from "@/server/db/prisma";
import { POST as start } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content-workflows/route";
import { GET as read, PATCH as patch } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content-workflows/[workflowId]/route";
import { briefAgent } from "@/server/agents/definitions/brief";
import { plannerAgent } from "@/server/agents/definitions/planner";
import { scoutAgent } from "@/server/agents/definitions/scout";
import { NothingToDoError } from "@/server/agents/engine";
import { creditBalance } from "@/server/services/credits";
import { workflowStatus } from "@/server/content/workflow";
import { GET as ideasList } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/route";
import { PlanRequiredError, requirePlan } from "@/server/services/subscriptions";

/**
 * Phase 3 on a real database: a workflow that starts with Scout, Scout's products per idea (only ones it was offered),
 * the REVIEW_IDEAS gate (paid: it starts the Planner), the ideas' products carried onto the posts, the schedule's
 * start and per-destination limit, and the review a gate sends.
 */
let ws: string;
let brand: string;
let other: { product: string };
let products: string[];
let ig: string;
const owner = { id: "" };

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-scout" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "agents.read", "agents.run"] } });
  owner.id = (await prisma.user.create({ data: { email: "owner@scout.test", name: "Owner" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner.id, roleId: role.id } });
  await prisma.creditEntry.create({ data: { workspaceId: ws, delta: 200, reason: "plan-credits", refId: "test" } });
  products = [];
  for (const title of ["Oak table", "Oak chair", "Walnut shelf"]) {
    products.push((await prisma.product.create({ data: { workspaceId: ws, brandId: brand, source: "MANUAL", title, url: null, inStock: true } })).id);
  }
  ig = (await prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: brand, provider: "INSTAGRAM", externalAccountId: "ig1", displayName: "@oak", scopes: [], credentialKeyVersion: 1, connectedByUserId: owner.id },
  })).id;
  const ows = (await prisma.workspace.create({ data: { name: "O", slug: "o-scout" } })).id;
  const ob = (await prisma.brand.create({ data: { workspaceId: ows, slug: "o", displayName: "Other" } })).id;
  other = { product: (await prisma.product.create({ data: { workspaceId: ows, brandId: ob, source: "MANUAL", title: "Oak theirs", inStock: true } })).id };
});

beforeEach(() => {
  who.userId = owner.id;
});

const base = () => `http://x/api/v1/workspaces/${ws}/brands/${brand}`;
const json = (body: unknown, method = "POST") => ({ method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const post = (body: unknown) => start(new Request(`${base()}/content-workflows`, json(body)), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
const act = (id: string, body: unknown) =>
  patch(new Request(`${base()}/content-workflows/${id}`, json(body, "PATCH")), { params: Promise.resolve({ workspaceId: ws, brandId: brand, workflowId: id }) });
const get = (id: string) => read(new Request(`${base()}/content-workflows/${id}`), { params: Promise.resolve({ workspaceId: ws, brandId: brand, workflowId: id }) });
let n = 0;
const request = (over: object = {}) => ({
  requestId: `scout-${++n}-${Date.now()}`, source: "web-wizard", start: "scout", targets: [{ channel: "INSTAGRAM_POST", connectionId: ig }], productMode: "scout", ...over,
});
type View = { id: string; status: string; input: { ideaIds?: string[] }; stages: { stage: string; state: string; runId: string | null }[]; posts: Record<string, number>; review?: { gate: string; ideas: { id: string; productIds: string[] }[]; posts: { id: string }[]; products: { id: string; name: string }[] } };
const ctx = (ai: (input: { mock: unknown; prompt: string; schema?: unknown }) => Promise<unknown>) =>
  ({ runId: "test-run", userId: owner.id, brand: { workspaceId: ws, brandId: brand, displayName: "Oak & Co", websiteUrl: null, locales: [] }, log: vi.fn(async () => {}), ai: { generateObject: ai } }) as never;
const finish = (workflowId: string) => prisma.agentRun.updateMany({ where: { workflowId, status: { in: ["QUEUED", "RUNNING"] } }, data: { status: "SUCCEEDED" } });
const runsOf = async (workflowId: string) => (await prisma.agentRun.findMany({ where: { workflowId }, orderBy: { createdAt: "asc" } })).map((r) => r.agentKey);
const statusOf = async (workflowId: string) => (await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: workflowId } })).status;
const idea = (title: string, over: object = {}) => ({
  title, summary: "s", angle: "a", channels: ["INSTAGRAM_POST", "PINTEREST_PIN"], decision: "RECOMMEND", reason: "r", score: 70, timing: "soon", sources: [], products: [], ...over,
});
/** Scout's model answering these ideas; records the prompt it was given. */
const scoutSays = (ideas: object[], seen: { prompt?: string } = {}) =>
  ctx(async ({ prompt }) => {
    seen.prompt = prompt;
    return { opportunities: ideas };
  });

describe("starting a workflow with Scout", () => {
  it("refuses chosen ideas with Scout, and Scout's products without Scout", async () => {
    expect((await post(request({ ideaIds: ["x"] }))).status).toBe(422);
    expect((await post(request({ start: "planner" }))).status).toBe(422);
    expect(await prisma.contentWorkflow.count({ where: { brandId: brand } })).toBe(0);
  });

  it("charges Scout once and starts it with only the workflow's id", async () => {
    const before = (await creditBalance(ws)) + 20; // the starter grant lands on the first spend
    const res = await post(request());
    expect(res.status, await res.clone().text()).toBe(201);
    const { workflow } = (await res.json()) as { workflow: View };
    expect(workflow.status).toBe("SCOUTING");
    const runs = await prisma.agentRun.findMany({ where: { workflowId: workflow.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ agentKey: "scout", trigger: "manual" });
    expect(Object.keys(runs[0]!.input as object).sort()).toEqual(["chargeId", "workflowId"]);
    expect(await creditBalance(ws)).toBe(before - 5);
    expect((await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: workflow.id } })).chargeIds).toEqual([`workflow:${workflow.id}:scout`]);
    expect(workflow.stages.map((s) => s.stage)).toEqual(["scout", "planner", "brief", "creator", "quality"]);
    await prisma.agentRun.updateMany({ where: { workflowId: workflow.id }, data: { status: "FAILED" } }); // out of the way
  });
});

describe("Scout in a workflow", () => {
  it("links only products it was offered, keeps its reasons, and waits for the ideas' approval", async () => {
    const { workflow } = (await (await post(request())).json()) as { workflow: View };
    const seen: { prompt?: string } = {};
    await scoutAgent.run(
      scoutSays(
        [
          idea("Oak care week", { products: [{ id: products[0], reason: "Solid oak needs care" }, { id: other.product, reason: "x" }, { id: "nope", reason: "x" }] }),
          idea("Our workshop story"),
        ],
        seen,
      ),
      { workflowId: workflow.id },
    );
    await finish(workflow.id);
    // The catalogue was offered, nothing of another brand.
    expect(seen.prompt).toContain(products[0]);
    expect(seen.prompt).not.toContain(other.product);
    const found = await prisma.opportunity.findMany({ where: { workflowId: workflow.id }, orderBy: { title: "asc" } });
    expect(found.map((o) => [o.title, o.productIds])).toEqual([["Oak care week", [products[0]]], ["Our workshop story", []]]);
    expect(found[0]!.productReasons).toEqual({ [products[0]!]: "Solid oak needs care" });
    // Only the workflow's channels.
    for (const o of found) expect(o.channels).toEqual(["INSTAGRAM_POST"]);
    expect(await statusOf(workflow.id)).toBe("REVIEW_IDEAS");
    // Waiting for a person, with no posts: not done.
    expect((await workflowStatus({ workspaceId: ws, brandId: brand }, workflow.id)).status).toBe("REVIEW_IDEAS");
    expect(await runsOf(workflow.id)).toEqual(["scout"]);
  });

  it("manual mode offers only the chosen products; none offers none", async () => {
    const manual = ((await (await post(request({ productMode: "manual", productIds: [products[1]] }))).json()) as { workflow: View }).workflow;
    const seen: { prompt?: string } = {};
    await scoutAgent.run(scoutSays([idea("Chairs for guests", { products: [{ id: products[0], reason: "x" }, { id: products[1], reason: "y" }] })], seen), { workflowId: manual.id });
    expect(seen.prompt).toContain(products[1]);
    expect(seen.prompt).not.toContain(products[0]);
    expect((await prisma.opportunity.findFirstOrThrow({ where: { workflowId: manual.id } })).productIds).toEqual([products[1]]);

    const none = ((await (await post(request({ productMode: "none" }))).json()) as { workflow: View }).workflow;
    const seenNone: { prompt?: string } = {};
    await scoutAgent.run(scoutSays([idea("Brand values", { products: [{ id: products[0], reason: "x" }] })], seenNone), { workflowId: none.id });
    expect(seenNone.prompt).not.toContain(products[0]);
    expect((await prisma.opportunity.findFirstOrThrow({ where: { workflowId: none.id } })).productIds).toEqual([]);
  });

  it("never takes another workflow's idea; finding nothing new needs attention", async () => {
    const first = ((await (await post(request())).json()) as { workflow: View }).workflow;
    await scoutAgent.run(scoutSays([idea("Shared title")]), { workflowId: first.id });
    await finish(first.id);
    const second = ((await (await post(request())).json()) as { workflow: View }).workflow;
    await expect(scoutAgent.run(scoutSays([idea("Shared title")]), { workflowId: second.id })).rejects.toThrow(NothingToDoError);
    expect((await prisma.opportunity.findFirstOrThrow({ where: { brandId: brand, title: "Shared title" } })).workflowId).toBe(first.id);
    // Nor does the daily (plain) Scout rewrite it while a person may be reviewing it.
    await scoutAgent.run(scoutSays([idea("Shared title", { summary: "rewritten" })]), {});
    expect((await prisma.opportunity.findFirstOrThrow({ where: { brandId: brand, title: "Shared title" } })).summary).toBe("s");
    // What the engine does with a NothingToDo run: FAILED, its last event INFO.
    const run = await prisma.agentRun.findFirstOrThrow({ where: { workflowId: second.id } });
    await prisma.agentRun.update({ where: { id: run.id }, data: { status: "FAILED" } });
    await prisma.agentEvent.create({ data: { workspaceId: ws, brandId: brand, runId: run.id, agentKey: "scout", level: "INFO", message: "Nothing new" } });
    expect((await workflowStatus({ workspaceId: ws, brandId: brand }, second.id)).status).toBe("NEEDS_ATTENTION");
  });

  it("a cancelled workflow's Scout doesn't move it to review", async () => {
    const { workflow } = (await (await post(request())).json()) as { workflow: View };
    await act(workflow.id, { action: "cancel" });
    await expect(scoutAgent.run(scoutSays([idea("Too late")]), { workflowId: workflow.id })).rejects.toThrow(NothingToDoError);
    expect(await statusOf(workflow.id)).toBe("CANCELLED");
  });

  it("a plain Scout run (the daily one) has no workflow and links only the brand's own products (owner decision)", async () => {
    await scoutAgent.run(ctx(async ({ mock }) => mock), {});
    const plain = await prisma.opportunity.findMany({ where: { brandId: brand, workflowId: null, agentRunId: "test-run" } });
    expect(plain.length).toBeGreaterThan(0);
    expect(plain.some((o) => o.productIds.length)).toBe(true);
    for (const o of plain) for (const id of o.productIds) expect(products).toContain(id);
  });
});

describe("approving the ideas", () => {
  it("checks the ideas and products, then pays for and starts the Planner once; the posts carry each idea's products", async () => {
    const { workflow } = (await (await post(request())).json()) as { workflow: View };
    await scoutAgent.run(scoutSays([idea("Table care", { products: [{ id: products[0], reason: "r" }] }), idea("Shelf styling", { products: [{ id: products[2], reason: "r" }] }), idea("Not this one")]), { workflowId: workflow.id });
    await finish(workflow.id);
    const ideas = await prisma.opportunity.findMany({ where: { workflowId: workflow.id }, orderBy: { title: "asc" } });
    const [shelf, table] = [ideas.find((i) => i.title === "Shelf styling")!, ideas.find((i) => i.title === "Table care")!];
    const outside = await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: "outside", title: "Outside", summary: "s", angle: "a", channels: [], decision: "RECOMMEND", reason: "r", score: 1 } });

    // The review: the workflow's ideas and their products.
    const review = ((await (await get(workflow.id)).json()) as { workflow: View }).workflow.review!;
    expect(review.gate).toBe("ideas");
    expect(review.ideas.map((i) => i.id).sort()).toEqual(ideas.map((i) => i.id).sort());
    expect(review.products.map((p) => p.name).sort()).toEqual(["Oak table", "Walnut shelf"]);

    for (const ideasBody of [[{ id: outside.id }], [{ id: table.id, productIds: [other.product] }], [{ id: table.id }, { id: table.id }]]) {
      expect((await act(workflow.id, { action: "approve", stage: "ideas", ideas: ideasBody })).status, JSON.stringify(ideasBody)).toBe(422);
    }
    expect((await act(workflow.id, { action: "approve", stage: "plan" })).status).toBe(409);
    expect((await act(workflow.id, { action: "retry", stage: "planner" })).status).toBe(409); // ideas not approved yet
    expect(await runsOf(workflow.id)).toEqual(["scout"]);

    const balance = await creditBalance(ws);
    // Keep two ideas; the shelf one swaps its product for the chair. A double click starts one Planner.
    const body = { action: "approve", stage: "ideas", ideas: [{ id: table.id }, { id: shelf.id, productIds: [products[1]] }] };
    const clicks = await Promise.all([act(workflow.id, body), act(workflow.id, body)]);
    expect(clicks.map((r) => r.status).sort()).toEqual([200, 202]);
    expect(await runsOf(workflow.id)).toEqual(["scout", "planner"]);
    expect(await creditBalance(ws)).toBe(balance - 5);
    expect(await statusOf(workflow.id)).toBe("PLANNING");
    const stored = await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: workflow.id } });
    expect((stored.input as { ideaIds: string[] }).ideaIds).toEqual([table.id, shelf.id]);
    expect(stored.chargeIds).toEqual([`workflow:${workflow.id}:scout`, `workflow:${workflow.id}:planner`]);
    expect((await prisma.opportunity.findUniqueOrThrow({ where: { id: shelf.id } })).productIds).toEqual([products[1]]);
    // A Scout retry now would undo the person's choice.
    await finish(workflow.id);
    expect((await act(workflow.id, { action: "retry", stage: "scout" })).status).toBe(409);

    // The Planner: each post features its idea's products, whatever the model said.
    await plannerAgent.run(
      ctx(async ({ mock }) => ({ posts: (mock as { posts: object[] }).posts.map((p) => ({ ...p, productIds: [products[2]] })) })),
      { chain: true, workflowId: workflow.id },
    );
    const planned = await prisma.contentItem.findMany({ where: { workflowId: workflow.id } });
    expect(planned.length).toBeGreaterThan(0);
    for (const item of planned) expect(item.productIds).toEqual(item.opportunityId === table.id ? [products[0]] : [products[1]]);
    expect(await statusOf(workflow.id)).toBe("REVIEW_PLAN");
    // The idea left out goes back to the brand's list as a plain new idea (no longer this workflow's), so it can be
    // planned later; Scout moving the workflow back is refused (only from SCOUTING).
    expect(await prisma.opportunity.findFirstOrThrow({ where: { brandId: brand, title: "Not this one" } })).toMatchObject({ status: "NEW", workflowId: null });
    await scoutAgent.run(scoutSays([idea("A job retry")]), { workflowId: workflow.id }).catch(() => null);
    expect(await statusOf(workflow.id)).toBe("REVIEW_PLAN");
  });

  it("a cancel gives the workflow's waiting ideas back; until then another workflow can't plan them", async () => {
    const { workflow } = (await (await post(request({ productMode: "none" }))).json()) as { workflow: View };
    await scoutAgent.run(scoutSays([idea("Given back")]), { workflowId: workflow.id });
    await finish(workflow.id);
    const given = await prisma.opportunity.findFirstOrThrow({ where: { workflowId: workflow.id } });
    const planIt = () => post(request({ start: "planner", productMode: "none", ideaIds: [given.id] }));
    const held = async () => ((await (await ideasList(new Request(`${base()}/opportunities`), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) })).json()) as { opportunities: { id: string; inWorkflow: boolean }[] }).opportunities.find((o) => o.id === given.id)!.inWorkflow;
    expect((await planIt()).status).toBe(422);
    expect(await held()).toBe(true);
    await act(workflow.id, { action: "cancel" });
    expect(await prisma.opportunity.findUniqueOrThrow({ where: { id: given.id } })).toMatchObject({ status: "NEW", workflowId: null });
    expect(await held()).toBe(false);
    const planned = await planIt();
    expect(planned.status, await planned.clone().text()).toBe(201);
    await finish(((await planned.json()) as { workflow: View }).workflow.id);
  });

  it("a plain Planner run leaves a shortlisted idea a workflow holds for review; one naming a workflow past that is planned", async () => {
    const b2 = (await prisma.brand.create({ data: { workspaceId: ws, slug: `held-${Date.now()}`, displayName: "Held & Co" } })).id;
    await prisma.integrationConnection.create({
      data: { workspaceId: ws, brandId: b2, provider: "INSTAGRAM", externalAccountId: `ig-held-${Date.now()}`, displayName: "@held", scopes: [], credentialKeyVersion: 1, connectedByUserId: owner.id },
    });
    const wfRow = (status: "REVIEW_IDEAS" | "REVIEW_PLAN") =>
      prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: b2, requestId: `${status}-${Date.now()}`, source: "web-wizard", status, input: {} } });
    const shortlisted = (key: string, workflowId: string | null) =>
      prisma.opportunity.create({ data: { workspaceId: ws, brandId: b2, dedupeKey: key, title: key, summary: "s", angle: "a", channels: ["INSTAGRAM_POST"], decision: "RECOMMEND", reason: "r", score: 50, status: "SHORTLISTED", workflowId } });
    const held = await shortlisted("held", (await wfRow("REVIEW_IDEAS")).id);
    const stale = await shortlisted("stale", (await wfRow("REVIEW_PLAN")).id);
    const free = await shortlisted("free", null);
    const plainCtx = { runId: "test-run", userId: owner.id, brand: { workspaceId: ws, brandId: b2, displayName: "Held & Co" }, log: vi.fn(async () => {}), ai: { generateObject: async ({ mock }: { mock: unknown }) => mock } } as never;
    await plannerAgent.run(plainCtx, {});
    const planned = new Set((await prisma.contentItem.findMany({ where: { brandId: b2 } })).map((i) => i.opportunityId));
    expect(planned.has(held.id)).toBe(false);
    expect(planned.has(stale.id) && planned.has(free.id)).toBe(true);
    expect((await prisma.opportunity.findUniqueOrThrow({ where: { id: held.id } })).status).toBe("SHORTLISTED");
  });

  it("an idea still naming a workflow that has moved past its ideas (left from before) is free to plan", async () => {
    const past = await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: brand, requestId: `past-${Date.now()}`, source: "web-wizard", status: "REVIEW_PLAN", input: {} } });
    const stranded = await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: `stranded-${Date.now()}`, title: "Stranded", summary: "s", angle: "a", channels: [], decision: "RECOMMEND", reason: "r", score: 1, workflowId: past.id } });
    const res = await post(request({ start: "planner", productMode: "none", ideaIds: [stranded.id] }));
    expect(res.status, await res.clone().text()).toBe(201);
    await finish(((await res.json()) as { workflow: View }).workflow.id);
  });

  it("without credits the approval is refused and the ideas wait", async () => {
    const { workflow } = (await (await post(request({ productMode: "none" }))).json()) as { workflow: View };
    await scoutAgent.run(scoutSays([idea("Broke idea")]), { workflowId: workflow.id });
    await finish(workflow.id);
    const kept = await prisma.opportunity.findFirstOrThrow({ where: { workflowId: workflow.id } });
    const balance = await creditBalance(ws);
    await prisma.creditEntry.create({ data: { workspaceId: ws, delta: -balance, reason: "test-drain", refId: `drain-${workflow.id}` } });
    const res = await act(workflow.id, { action: "approve", stage: "ideas", ideas: [{ id: kept.id }] });
    expect(res.status).toBe(402);
    expect(await statusOf(workflow.id)).toBe("REVIEW_IDEAS");
    expect(await runsOf(workflow.id)).toEqual(["scout"]);
    await prisma.creditEntry.create({ data: { workspaceId: ws, delta: balance, reason: "test-refill", refId: `refill-${workflow.id}` } });
    expect((await act(workflow.id, { action: "approve", stage: "ideas", ideas: [{ id: kept.id, productIds: [products[0]] }] })).status).toBe(422); // brand posts only
  });

  it("approving again after the status move was lost keeps the paid Planner going: no second charge, no refund", async () => {
    const { workflow } = (await (await post(request({ productMode: "none" }))).json()) as { workflow: View };
    await scoutAgent.run(scoutSays([idea("Lost move")]), { workflowId: workflow.id });
    await finish(workflow.id);
    const kept = await prisma.opportunity.findFirstOrThrow({ where: { workflowId: workflow.id } });
    expect((await act(workflow.id, { action: "approve", stage: "ideas", ideas: [{ id: kept.id }] })).status).toBe(202);
    await prisma.contentWorkflow.update({ where: { id: workflow.id }, data: { status: "REVIEW_IDEAS" } }); // the crash
    const balance = await creditBalance(ws);
    expect((await act(workflow.id, { action: "approve", stage: "ideas", ideas: [{ id: kept.id }] })).status).toBe(200);
    expect(await creditBalance(ws)).toBe(balance);
    expect(await runsOf(workflow.id)).toEqual(["scout", "planner"]);
    expect(await statusOf(workflow.id)).toBe("PLANNING");
    await finish(workflow.id);
  });

  it("a repeat of a start or of the ideas' approval gets its answer back after the plan lapsed; new work needs the plan", async () => {
    const lapsed = () => vi.mocked(requirePlan).mockRejectedValue(new PlanRequiredError());
    const body = request({ productMode: "none" });
    const { workflow } = (await (await post(body)).json()) as { workflow: View };
    await scoutAgent.run(scoutSays([idea("Lapsed plan")]), { workflowId: workflow.id });
    await finish(workflow.id);
    const kept = await prisma.opportunity.findFirstOrThrow({ where: { workflowId: workflow.id } });
    const approve = { action: "approve", stage: "ideas", ideas: [{ id: kept.id }] };
    expect((await act(workflow.id, approve)).status).toBe(202);
    lapsed();
    try {
      expect((await post(body)).status).toBe(200);
      expect((await act(workflow.id, approve)).status).toBe(200);
      expect((await post(request({ productMode: "none" }))).status).toBe(402);
    } finally {
      vi.mocked(requirePlan).mockResolvedValue(undefined);
    }
    await finish(workflow.id);
  });

  it("a Scout that failed is retried with a new charge, the earlier one given back", async () => {
    const { workflow } = (await (await post(request())).json()) as { workflow: View };
    // A real failure: the run ends FAILED with an error last.
    const run = await prisma.agentRun.findFirstOrThrow({ where: { workflowId: workflow.id } });
    await prisma.agentRun.update({ where: { id: run.id }, data: { status: "FAILED" } });
    await prisma.agentEvent.create({ data: { workspaceId: ws, brandId: brand, runId: run.id, agentKey: "scout", level: "ERROR", message: "The model failed" } });
    expect((await workflowStatus({ workspaceId: ws, brandId: brand }, workflow.id)).status).toBe("FAILED");
    const balance = await creditBalance(ws);
    expect((await act(workflow.id, { action: "retry", stage: "scout" })).status).toBe(202);
    expect(await creditBalance(ws)).toBe(balance);
    expect((await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: workflow.id } })).chargeIds).toEqual([`workflow:${workflow.id}:scout`, `workflow:${workflow.id}:scout:2`]);
  });
});

describe("the rest of the chain in a Scout workflow", () => {
  it("a post whose idea has no product is a brand post: the Brief writer never ranks the catalogue for it", async () => {
    const { workflow } = (await (await post(request())).json()) as { workflow: View };
    // Not "Workshop story": Scout reads that as the earlier "Our workshop story" and doesn't save it again.
    await scoutAgent.run(scoutSays([idea("Meet the upholsterer")]), { workflowId: workflow.id });
    await finish(workflow.id);
    const kept = await prisma.opportunity.findFirstOrThrow({ where: { workflowId: workflow.id } });
    expect((await act(workflow.id, { action: "approve", stage: "ideas", ideas: [{ id: kept.id }] })).status).toBe(202);
    await plannerAgent.run(ctx(async ({ mock }) => mock), { chain: true, workflowId: workflow.id });
    await finish(workflow.id);
    for (const item of await prisma.contentItem.findMany({ where: { workflowId: workflow.id } })) expect(item.productIds).toEqual([]);
    expect((await act(workflow.id, { action: "approve", stage: "plan" })).status).toBe(202);
    const prompts: string[] = [];
    await briefAgent.run(ctx(async ({ mock, prompt }) => { prompts.push(prompt); return mock; }), { chain: true, workflowId: workflow.id });
    expect(prompts.length).toBeGreaterThan(0);
    for (const p of prompts) expect(p).toContain("Products: none");
  });

  it("the plain Planner's fallback never plans ideas waiting in a workflow", async () => {
    await prisma.contentItem.deleteMany({ where: { brandId: brand } });
    await prisma.opportunity.updateMany({ where: { brandId: brand, workflowId: null }, data: { status: "DISMISSED" } });
    // Only workflow ideas are NEW RECOMMEND now: nothing for the plain Planner to fall back on.
    expect(await prisma.opportunity.count({ where: { brandId: brand, status: "NEW", decision: "RECOMMEND", workflowId: { not: null } } })).toBeGreaterThan(0);
    await expect(plannerAgent.run(ctx(async ({ mock }) => mock), {})).rejects.toThrow(NothingToDoError);
  });
});

describe("the schedule", () => {
  it("refuses a start in the past or a plan over the post cap", async () => {
    const day = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);
    expect((await post(request({ schedule: { from: day(-2), postsPerDestination: 2 } }))).status).toBe(422);
    expect((await post(request({ schedule: { from: day(90), postsPerDestination: 2 } }))).status).toBe(422);
    expect((await post(request({ schedule: { from: "2026-02-31", postsPerDestination: 2 } }))).status).toBe(422);
    const many = [{ channel: "INSTAGRAM_POST", connectionId: null }, { channel: "FACEBOOK_POST", connectionId: null }, { channel: "PINTEREST_PIN", connectionId: null }, { channel: "THREADS_POST", connectionId: null }];
    expect((await post(request({ targets: many, schedule: { from: day(1), postsPerDestination: 8 } }))).status).toBe(422);
  });

  it("checks the start day against the brand's today, not UTC's", async () => {
    // A zone whose day differs from UTC's right now: Pago Pago (UTC-11) is still on yesterday before 11:00 UTC,
    // Kiritimati (UTC+14) is already on tomorrow from 10:00 UTC.
    const early = new Date().getUTCHours() < 10;
    const timeZone = early ? "Pacific/Pago_Pago" : "Pacific/Kiritimati";
    const brandToday = new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date());
    const utcToday = new Date().toISOString().slice(0, 10);
    expect(brandToday).not.toBe(utcToday);
    await prisma.brandProfile.upsert({ where: { brandId: brand }, create: { workspaceId: ws, brandId: brand, timeZone }, update: { timeZone } });
    try {
      if (early) {
        // The brand's today is UTC's yesterday: a plan starting on it is accepted.
        expect((await post(request({ productMode: "none", schedule: { from: brandToday, postsPerDestination: 1 } }))).status).not.toBe(422);
      } else {
        // UTC's today is the brand's yesterday: refused.
        expect((await post(request({ productMode: "none", schedule: { from: utcToday, postsPerDestination: 1 } }))).status).toBe(422);
      }
    } finally {
      await prisma.brandProfile.update({ where: { brandId: brand }, data: { timeZone: null } });
    }
  });

  it("plans from the chosen day and at most N posts per destination (one account's formats count together)", async () => {
    const from = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
    const targets = [{ channel: "INSTAGRAM_POST", connectionId: ig }, { channel: "INSTAGRAM_CAROUSEL", connectionId: ig }];
    const { workflow } = (await (await post(request({ productMode: "none", targets, schedule: { from, postsPerDestination: 2 } }))).json()) as { workflow: View };
    await scoutAgent.run(scoutSays([idea("Sched A"), idea("Sched B"), idea("Sched C")]), { workflowId: workflow.id });
    await finish(workflow.id);
    const ideas = await prisma.opportunity.findMany({ where: { workflowId: workflow.id } });
    expect((await act(workflow.id, { action: "approve", stage: "ideas", ideas: ideas.map((i) => ({ id: i.id })) })).status).toBe(202);
    const prompts: string[] = [];
    // The model proposes a post and a carousel for every idea: six, over the limit of 2 for the account.
    await plannerAgent.run(
      ctx(async ({ prompt }) => {
        prompts.push(prompt);
        return { posts: ideas.flatMap((i) => ["INSTAGRAM_POST", "INSTAGRAM_CAROUSEL"].map((channel) => ({ opportunityId: i.id, campaignId: "", title: `${i.title} ${channel}`, channel, pillar: "p", angle: "a" }))) };
      }),
      { chain: true, workflowId: workflow.id },
    );
    expect(prompts[0]).toContain("at most 2 posts");
    const planned = await prisma.contentItem.findMany({ where: { workflowId: workflow.id } });
    expect(planned).toHaveLength(2);
    for (const p of planned) expect(p.scheduledFor!.toISOString().slice(0, 10) >= from).toBe(true);
  });
});

describe("the schedule's limit with every channel chosen", () => {
  it("marks planned only the ideas that got a post; the ones the limit left out stay to plan", async () => {
    const all = ["INSTAGRAM_POST", "INSTAGRAM_CAROUSEL", "INSTAGRAM_STORY", "FACEBOOK_POST", "PINTEREST_PIN", "THREADS_POST"].map((channel) => ({ channel, connectionId: null }));
    const { workflow } = (await (await post(request({ productMode: "none", targets: all, schedule: { from: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10), postsPerDestination: 1 } }))).json()) as { workflow: View };
    await scoutAgent.run(scoutSays([idea("Cap one"), idea("Cap two"), idea("Cap three")]), { workflowId: workflow.id });
    await finish(workflow.id);
    const ideas = await prisma.opportunity.findMany({ where: { workflowId: workflow.id } });
    expect((await act(workflow.id, { action: "approve", stage: "ideas", ideas: ideas.map((i) => ({ id: i.id })) })).status).toBe(202);
    // Every idea on Instagram posts: the account takes one.
    await plannerAgent.run(
      ctx(async () => ({ posts: ideas.map((i) => ({ opportunityId: i.id, campaignId: "", title: i.title, channel: "INSTAGRAM_POST", pillar: "p", angle: "a" })) })),
      { chain: true, workflowId: workflow.id },
    );
    const planned = await prisma.contentItem.findMany({ where: { workflowId: workflow.id } });
    expect(planned).toHaveLength(1);
    const after = await prisma.opportunity.findMany({ where: { id: { in: ideas.map((i) => i.id) } } });
    expect(after.filter((o) => o.status === "PLANNED").map((o) => o.id)).toEqual([planned[0]!.opportunityId]);
    // The ones left out go back to the brand's list: any plan can take them now.
    for (const o of after.filter((x) => x.status !== "PLANNED")) expect(o).toMatchObject({ status: "NEW", workflowId: null });
  });
});

describe("product variants", () => {
  it("two variants of one product picked from the list are stored once, as the product's first variant", async () => {
    const a = await prisma.product.create({ data: { workspaceId: ws, brandId: brand, source: "WEBSITE", externalId: "1", title: "Bench — Oak", url: "https://oak.example/products/bench", inStock: true } });
    const b = await prisma.product.create({ data: { workspaceId: ws, brandId: brand, source: "WEBSITE", externalId: "2", title: "Bench — Ash", url: "https://oak.example/products/bench", inStock: true } });
    const res = await post(request({ start: "planner", productMode: "manual", productIds: [b.id, a.id], ideaIds: undefined }));
    expect(res.status, await res.clone().text()).toBe(201);
    const { workflow } = (await res.json()) as { workflow: View };
    expect((await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: workflow.id } })).input).toMatchObject({ productIds: [a.id] });
  });
});
