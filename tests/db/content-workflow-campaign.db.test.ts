import { beforeAll, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));

import type { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { POST as start } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content-workflows/route";
import { plannerAgent } from "@/server/agents/definitions/planner";

/** A workflow started with a campaign, on a real database: the start's refusals, then its Planner and a retry. */
const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY);
let ws: string;
let brand: string;
let otherBrand: string;
let ig: string;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-wf-campaign" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
  otherBrand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "o", displayName: "Other" } })).id;
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "agents.read", "agents.run"] } });
  who.userId = (await prisma.user.create({ data: { email: "owner@wf-campaign.test", name: "Owner" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: who.userId, roleId: role.id } });
  await prisma.creditEntry.create({ data: { workspaceId: ws, delta: 100, reason: "plan-credits", refId: "test" } });
  ig = (await prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: brand, provider: "INSTAGRAM", externalAccountId: "ig", displayName: "@oak", scopes: [], credentialKeyVersion: 1, connectedByUserId: who.userId },
  })).id;
});

const campaign = async (over: Partial<Prisma.CampaignUncheckedCreateInput> = {}) =>
  (await prisma.campaign.create({ data: { workspaceId: ws, brandId: brand, name: "Oak week", startsAt: inDays(-1), endsAt: inDays(20), ...over } })).id;
let n = 0;
const post = (campaignId: string, over: object = {}) =>
  start(
    new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content-workflows`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: `campaign-${++n}-${Date.now()}`, source: "web-wizard", productMode: "catalogue", targets: [{ channel: "INSTAGRAM_POST", connectionId: ig }, { channel: "FACEBOOK_POST", connectionId: null }], campaignId, ...over }),
    }),
    { params: Promise.resolve({ workspaceId: ws, brandId: brand }) },
  );
const ctx = () => ({ runId: "run", userId: who.userId, brand: { workspaceId: ws, brandId: brand, displayName: "Oak & Co" }, log: vi.fn(async () => {}), ai: { generateObject: vi.fn(async (i: { mock: unknown }) => i.mock) } }) as never;
const postsOf = (workflowId: string) => prisma.contentItem.findMany({ where: { workflowId, status: { not: "CANCELLED" } } });

describe("starting a workflow with a campaign", () => {
  it("refuses an archived campaign and one over by the plan's first day, charging nothing; a foreign one as before", async () => {
    const day = (d: number) => ({ schedule: { from: inDays(d).toISOString().slice(0, 10), postsPerDestination: 1 } });
    for (const [id, over] of [
      [await campaign({ archivedAt: new Date() }), {}],
      [await campaign({ startsAt: inDays(-9), endsAt: inDays(-2) }), {}],
      [await campaign({ endsAt: inDays(0.5) }), {}], // over before tomorrow's first slot
      [await campaign({ endsAt: inDays(5) }), day(10)],
    ] as const) {
      const res = await post(id, over);
      expect(res.status).toBe(422);
      expect(await res.text()).toContain("This campaign has ended");
    }
    const foreign = await post(await campaign({ brandId: otherBrand }));
    expect(foreign.status).toBe(422);
    expect(await foreign.text()).toContain("The campaign isn't in this brand");
    expect(await prisma.contentWorkflow.count({ where: { brandId: brand } })).toBe(0);
    expect(await prisma.creditEntry.count({ where: { workspaceId: ws, delta: { lt: 0 } } })).toBe(0);
  });
});

describe("a campaign workflow's Planner", () => {
  it("plans its own posts beside 2 from a plain run; a retry adds only the one missing", async () => {
    const id = await campaign();
    for (const title of ["a", "b"]) await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title, channel: "INSTAGRAM_POST", campaignId: id, scheduledFor: inDays(3) } });
    const res = await post(id);
    expect(res.status, await res.clone().text()).toBe(201);
    const wf = ((await res.json()) as { workflow: { id: string } }).workflow.id;
    await plannerAgent.run(ctx(), { chain: true, workflowId: wf });
    const posts = await postsOf(wf);
    expect(posts.map((p) => [p.channel, p.campaignId]).sort()).toEqual([["FACEBOOK_POST", id], ["FACEBOOK_POST", id], ["INSTAGRAM_POST", id], ["INSTAGRAM_POST", id]]);

    // Cut off before its last post and before moving to review: the job runs again, after the campaign was archived.
    const lost = posts.find((p) => p.channel === "FACEBOOK_POST")!;
    await prisma.contentItem.delete({ where: { id: lost.id } });
    await prisma.contentWorkflow.update({ where: { id: wf }, data: { status: "PLANNING" } });
    await prisma.campaign.update({ where: { id }, data: { archivedAt: new Date() } });
    await plannerAgent.run(ctx(), { chain: true, workflowId: wf });
    await prisma.contentWorkflow.update({ where: { id: wf }, data: { status: "PLANNING" } });
    await plannerAgent.run(ctx(), { chain: true, workflowId: wf }); // nothing missing any more
    const after = await postsOf(wf);
    expect(after.map((p) => p.channel).sort()).toEqual(["FACEBOOK_POST", "FACEBOOK_POST", "INSTAGRAM_POST", "INSTAGRAM_POST"]);
    expect(after.every((p) => p.campaignId === id)).toBe(true);
    expect((await prisma.contentWorkflow.findUniqueOrThrow({ where: { id: wf } })).status).toBe("REVIEW_PLAN");
  });
});
