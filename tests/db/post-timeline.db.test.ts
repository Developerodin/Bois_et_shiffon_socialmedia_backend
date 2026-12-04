import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import { prisma } from "@/server/db/prisma";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/timeline/route";
import { packageHash } from "@/server/services/publishing";
import { registerManualPost } from "@/server/services/manual-post";

/** A post's timeline: steps dated from their rows, in order; agent runs only for agents.read; another brand's post is not found. */
let ws: string;
let brand: string;
let otherBrand: string;
const owner = { id: "" };
const viewer = { id: "" };

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-timeline" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
  otherBrand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "o", displayName: "Other" } })).id;
  const full = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "agents.read"] } });
  const plain = await prisma.role.create({ data: { workspaceId: ws, slug: "viewer", name: "viewer", permissions: ["brand.read"] } });
  owner.id = (await prisma.user.create({ data: { email: "owner@timeline.test", name: "Owner" } })).id;
  viewer.id = (await prisma.user.create({ data: { email: "viewer@timeline.test", name: "Viewer" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner.id, roleId: full.id } });
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: viewer.id, roleId: plain.id } });
});

beforeEach(() => {
  who.userId = owner.id;
});

const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 9, min));
const read = (b: string, id: string) =>
  GET(new Request(`http://x/api/v1/workspaces/${ws}/brands/${b}/content/${id}/timeline`), { params: Promise.resolve({ workspaceId: ws, brandId: b, contentId: id }) });

type Body = { status: string; stages: { key: string; reached: boolean; at: string | null }[]; agents: { agentKey: string; status: string; message: string }[] | null };

/** A post published through the whole chain: idea, plan, brief, two drafts with checks, approval, attempt, published. */
async function publishedPost(channel: "INSTAGRAM_POST" | "LINKEDIN_POST" = "INSTAGRAM_POST") {
  const idea = await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: `t-${channel}-${Math.random()}`, title: "Care", summary: "s", angle: "a", channels: [channel], decision: "RECOMMEND", reason: "r", score: 50, createdAt: at(0) } });
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "Post", channel, status: channel === "LINKEDIN_POST" ? "APPROVED" : "PUBLISHED", opportunityId: idea.id, createdAt: at(1) } });
  const run = (agentKey: string, status: "SUCCEEDED" | "FAILED" = "SUCCEEDED") => prisma.agentRun.create({ data: { workspaceId: ws, brandId: brand, agentKey, trigger: "event", status, input: {} } });
  const brief = await run("brief");
  const creator = await run("creator");
  const log = (runId: string, agentKey: string, level: "INFO" | "SUCCESS" | "WARN", message: string, min: number) =>
    prisma.agentEvent.create({ data: { workspaceId: ws, brandId: brand, runId, agentKey, level, message, entityType: "ContentItem", entityId: item.id, createdAt: at(min) } });
  await log(brief.id, "brief", "SUCCESS", "Brief ready: Post", 2);
  await log(creator.id, "creator", "INFO", "Writing the instagram post: Post", 3);
  await log(creator.id, "creator", "SUCCESS", "Draft v1 ready", 4);
  const v1 = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, body: {}, createdBy: "agent", createdAt: at(4) } });
  const v2 = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 2, body: {}, createdBy: owner.id, createdAt: at(8) } });
  await prisma.qualityCheck.create({ data: { contentVersionId: v1.id, overall: "WARN", results: [], createdAt: at(5) } });
  await prisma.qualityCheck.create({ data: { contentVersionId: v2.id, overall: "PASS", results: [], createdAt: at(9) } });
  await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: v1.id, packageHash: "h1", verdict: "APPROVED", userId: owner.id, createdAt: at(6) } });
  await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: v2.id, packageHash: "h2", verdict: "APPROVED", userId: owner.id, createdAt: at(10) } });
  if (channel === "INSTAGRAM_POST") {
    const conn = await prisma.integrationConnection.create({ data: { workspaceId: ws, brandId: brand, provider: "INSTAGRAM", externalAccountId: `ig-${item.id}`, displayName: "ig", status: "ACTIVE", scopes: [], credentialKeyVersion: 1, connectedByUserId: owner.id } });
    await prisma.publicationAttempt.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: v2.id, packageHash: "h2", connectionId: conn.id, provider: "INSTAGRAM", target: {}, status: "PUBLISHED", runAt: at(30), publishedAt: at(31), createdByUserId: owner.id, createdAt: at(11) } });
  }
  return item.id;
}

describe("GET content/[id]/timeline", () => {
  it("dates each step from its rows, in order, with the latest approval and the agents' runs", async () => {
    const id = await publishedPost();
    const res = await read(brand, id);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Body;
    expect(body.status).toBe("PUBLISHED");
    expect(body.stages.map((s) => s.key)).toEqual(["idea", "planned", "brief", "draft", "checked", "awaiting", "approved", "scheduled", "published"]);
    const when = Object.fromEntries(body.stages.map((s) => [s.key, s.at]));
    expect(when).toEqual({
      idea: at(0).toISOString(), planned: at(1).toISOString(), brief: at(2).toISOString(), draft: at(4).toISOString(), checked: at(5).toISOString(),
      awaiting: null, approved: at(10).toISOString(), scheduled: at(11).toISOString(), published: at(31).toISOString(),
    });
    expect(body.stages.every((s) => s.reached)).toBe(true);
    expect(body.agents?.map((a) => [a.agentKey, a.status, a.message])).toEqual([
      ["brief", "SUCCEEDED", "Brief ready: Post"],
      ["creator", "SUCCEEDED", "Draft v1 ready"],
    ]);
  });

  it("a by-hand channel shows Ready to post by hand instead of Scheduled", async () => {
    const id = await publishedPost("LINKEDIN_POST");
    const body = (await (await read(brand, id)).json()) as Body;
    expect(body.stages.map((s) => s.key)).toContain("manual");
    expect(body.stages.map((s) => s.key)).not.toContain("scheduled");
    expect(body.stages.find((s) => s.key === "manual")).toEqual({ key: "manual", reached: true, at: at(10).toISOString() });
    expect(body.stages.find((s) => s.key === "published")?.reached).toBe(false);
  });

  /** An approved post with a holding approval and no attempt, then "I posted it" through the real service. */
  async function postedByHand(channel: "INSTAGRAM_POST" | "LINKEDIN_POST" | "X_POST") {
    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "By hand", channel, status: "APPROVED", scheduledFor: at(40), createdAt: at(1) } });
    const v = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, body: { caption: "Oak." }, createdBy: owner.id, createdAt: at(2) } });
    await prisma.qualityCheck.create({ data: { contentVersionId: v.id, overall: "PASS", results: [], createdAt: at(3) } });
    await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: v.id, packageHash: packageHash(item, v), verdict: "APPROVED", userId: owner.id, createdAt: at(4) } });
    const before = Date.now();
    await registerManualPost({ workspaceId: ws, brandId: brand, userId: owner.id }, item.id, undefined);
    return { id: item.id, before };
  }

  it("a post on an auto-publish channel posted by hand: Published with the time it was posted, and Scheduled never reached", async () => {
    const { id, before } = await postedByHand("INSTAGRAM_POST");
    const body = (await (await read(brand, id)).json()) as Body;
    expect(body.status).toBe("PUBLISHED");
    const published = body.stages.find((s) => s.key === "published")!;
    expect(published.reached).toBe(true);
    expect(new Date(published.at!).getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(body.stages.find((s) => s.key === "scheduled")).toEqual({ key: "scheduled", reached: false, at: null });
  });

  it("LinkedIn and X posts marked posted: Published is dated", async () => {
    for (const channel of ["LINKEDIN_POST", "X_POST"] as const) {
      const { id, before } = await postedByHand(channel);
      const body = (await (await read(brand, id)).json()) as Body;
      expect(body.stages.find((s) => s.key === "manual")).toEqual({ key: "manual", reached: true, at: at(4).toISOString() });
      const published = body.stages.find((s) => s.key === "published")!;
      expect(published.reached).toBe(true);
      expect(new Date(published.at!).getTime()).toBeGreaterThanOrEqual(before - 1000);
    }
  });

  it("a planned post has only Planned reached", async () => {
    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "New", channel: "FACEBOOK_POST", status: "PLANNED" } });
    const body = (await (await read(brand, item.id)).json()) as Body;
    expect(body.stages.filter((s) => s.reached).map((s) => s.key)).toEqual(["planned"]);
    expect(body.agents).toEqual([]);
  });

  it("a post approved, then redrafted, is back before approval: its old approval doesn't tick Approved", async () => {
    const id = await publishedPost("LINKEDIN_POST");
    await prisma.contentItem.update({ where: { id }, data: { status: "DRAFT_REVIEW" } });
    const body = (await (await read(brand, id)).json()) as Body;
    expect(body.stages.filter((s) => s.reached).map((s) => s.key)).toEqual(["idea", "planned", "brief", "draft", "checked"]);
  });

  it("a post whose schedule was cancelled is back at Approved: the cancelled attempt doesn't tick Scheduled", async () => {
    const id = await publishedPost();
    await prisma.publicationAttempt.updateMany({ where: { contentItemId: id }, data: { status: "CANCELLED", publishedAt: null } });
    await prisma.contentItem.update({ where: { id }, data: { status: "APPROVED" } });
    const body = (await (await read(brand, id)).json()) as Body;
    expect(body.stages.find((s) => s.key === "approved")).toEqual({ key: "approved", reached: true, at: at(10).toISOString() });
    expect(body.stages.filter((s) => ["scheduled", "published"].includes(s.key)).map((s) => s.reached)).toEqual([false, false]);
  });

  it("leaves out the agents' runs for someone who can't read the agent log, but still dates the brief", async () => {
    const id = await publishedPost();
    who.userId = viewer.id;
    const body = (await (await read(brand, id)).json()) as Body;
    expect(body.agents).toBeNull();
    expect(body.stages.find((s) => s.key === "brief")?.at).toBe(at(2).toISOString());
  });

  it("another brand's post is not found", async () => {
    const id = await publishedPost();
    const res = await read(otherBrand, id);
    expect(res.status).toBe(404);
  });
});
