import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));

import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { POST as start } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content-workflows/route";
import { plannerAgent } from "@/server/agents/definitions/planner";

/**
 * Plan Phase 4, channel variants: one idea about one product across several destinations becomes one post per
 * destination, each on its own account (so each gets its own brief, draft, check and approval), and a retried Planner
 * run that was cut off after some of an idea's variants plans the rest without doubling the ones already there.
 */
let ws: string;
let brand: string;
let product: string;
let idea: string;
const conns: Record<string, string> = {};
const owner = { id: "" };

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-variants" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "agents.read", "agents.run"] } });
  owner.id = (await prisma.user.create({ data: { email: "owner@variants.test", name: "Owner" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner.id, roleId: role.id } });
  await prisma.creditEntry.create({ data: { workspaceId: ws, delta: 100, reason: "plan-credits", refId: "test" } });
  product = (await prisma.product.create({ data: { workspaceId: ws, brandId: brand, source: "MANUAL", title: "Oak table", url: null, inStock: true } })).id;
  for (const provider of ["INSTAGRAM", "META", "PINTEREST"] as const) {
    conns[provider] = (await prisma.integrationConnection.create({
      data: { workspaceId: ws, brandId: brand, provider, externalAccountId: provider, displayName: provider, scopes: [], credentialKeyVersion: 1, connectedByUserId: owner.id },
    })).id;
  }
});

beforeEach(() => {
  who.userId = owner.id;
});

const TARGETS = [
  { channel: "INSTAGRAM_POST", provider: "INSTAGRAM" },
  { channel: "FACEBOOK_POST", provider: "META" },
  { channel: "PINTEREST_PIN", provider: "PINTEREST" },
] as const;

let n = 0;
/** A manual workflow about the one product, on Instagram, a Facebook Page and Pinterest, for a fresh idea. */
async function workflow() {
  idea = (await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: `idea-${++n}`, title: `Oak care ${n}`, summary: "s", angle: "a", channels: [], decision: "RECOMMEND", reason: "r", score: 50 } })).id;
  const body = {
    requestId: `variants-${n}-${Date.now()}`, source: "web-wizard", productMode: "manual", productIds: [product], ideaIds: [idea],
    targets: TARGETS.map((t) => ({ channel: t.channel, connectionId: conns[t.provider] })),
  };
  const res = await start(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content-workflows`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
  expect(res.status).toBeLessThan(300);
  return ((await res.json()) as { workflow: { id: string } }).workflow.id;
}

/** The model plans the idea once per destination. */
const variants = () => ({ posts: TARGETS.map((t) => ({ opportunityId: idea, campaignId: "", title: `Oak care on ${t.channel}`, channel: t.channel, pillar: "p", angle: "a", productIds: [product] })) });
const ctx = () => ({ runId: "run", userId: owner.id, brand: { workspaceId: ws, brandId: brand, displayName: "Oak & Co" }, log: vi.fn(async () => {}), ai: { generateObject: vi.fn(async () => variants()) } }) as never;
const postsOf = async (id: string) => (await prisma.contentItem.findMany({ where: { workflowId: id, status: { not: "CANCELLED" } } })).sort((a, b) => a.channel.localeCompare(b.channel));

describe("channel variants from one idea", () => {
  it("one product × three destinations makes three posts, each on its own account", async () => {
    const id = await workflow();
    await plannerAgent.run(ctx(), { chain: true, workflowId: id });
    const posts = await postsOf(id);
    expect(posts.map((p) => [p.channel, p.connectionId, p.productIds, p.opportunityId])).toEqual([
      ["FACEBOOK_POST", conns.META, [product], idea],
      ["INSTAGRAM_POST", conns.INSTAGRAM, [product], idea],
      ["PINTEREST_PIN", conns.PINTEREST, [product], idea],
    ]);
    expect(new Set(posts.map((p) => p.id)).size).toBe(3);
  });

  it("a retry after a cut-off run plans the idea's missing variants and never doubles one already planned", async () => {
    const id = await workflow();
    // The first attempt wrote the Instagram variant, then died before the others.
    await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "Oak care on INSTAGRAM_POST", channel: "INSTAGRAM_POST", status: "PLANNED", workflowId: id, connectionId: conns.INSTAGRAM, opportunityId: idea, productIds: [product] } });
    await plannerAgent.run(ctx(), { chain: true, workflowId: id });
    const posts = await postsOf(id);
    expect(posts.map((p) => p.channel)).toEqual(["FACEBOOK_POST", "INSTAGRAM_POST", "PINTEREST_PIN"]);
  });

  it("dates the variants on the brand's preferred posting days and time", async () => {
    await prisma.brandProfile.upsert({ where: { brandId: brand }, create: { workspaceId: ws, brandId: brand, postingSlots: { days: [0], time: "18:30" } }, update: { postingSlots: { days: [0], time: "18:30" } } });
    const id = await workflow();
    await plannerAgent.run(ctx(), { chain: true, workflowId: id });
    const posts = await postsOf(id);
    expect(posts).toHaveLength(3);
    // No zone set: UTC. Every post on a Sunday at 18:30, whatever its channel's usual days.
    for (const p of posts) expect([p.scheduledFor!.getUTCDay(), p.scheduledFor!.toISOString().slice(11, 16)]).toEqual([0, "18:30"]);
    await prisma.brandProfile.update({ where: { brandId: brand }, data: { postingSlots: Prisma.DbNull } });
  });
});
