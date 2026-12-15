import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async (r: Request) => r.headers.get("x-user") ?? who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));

import type { ContentWorkflowStatus, IntegrationProvider, OpportunityStatus, Prisma } from "@prisma/client";
import { GET as START, POST as PLAN } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/[opportunityId]/plan/route";
import { GET as LIST } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/route";
import { POST as ACT } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { GET as CONTENT } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { briefAgent } from "@/server/agents/definitions/brief";
import { creatorAgent } from "@/server/agents/definitions/creator";
import { plannerAgent } from "@/server/agents/definitions/planner";
import { qualityAgent } from "@/server/agents/definitions/quality";
import { executeAgentRun, NothingToDoError, onAgentRunFailure } from "@/server/agents/engine";
import { prisma } from "@/server/db/prisma";
import { runMonthlyPlans } from "@/server/services/automations";
import { creditBalance } from "@/server/services/credits";
import type { IdeaPlanned, IdeaPlanStart } from "@/shared";

/** "Plan post": a person puts an idea on the calendar, through the real routes, with the races it can lose. */
let ws: string;
let brand: string;
let other: string;
const users: Record<string, string> = {};
const accounts: Record<string, string> = {};
const DAY = 86_400_000;
const soon = (days = 3) => new Date(Math.floor((Date.now() + days * DAY) / 60_000) * 60_000).toISOString();

const idea = (status: OpportunityStatus = "SHORTLISTED", extra: Partial<Prisma.OpportunityUncheckedCreateInput> = {}) =>
  prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: randomUUID(), title: "Caring for oiled oak in winter", summary: "s", angle: "One weekend, one cloth", reason: "r", decision: "RECOMMEND", channels: ["INSTAGRAM_POST", "PINTEREST_PIN"], score: 50, status, ...extra } });
const params = (opportunityId?: string, b = brand) => ({ params: Promise.resolve({ workspaceId: ws, brandId: b, opportunityId: opportunityId ?? "" }) });
type Slot = { channel: string; connectionId: string | null; scheduledFor: string };
const slot = (over: Partial<Slot> = {}): Slot => ({ channel: "INSTAGRAM_POST", connectionId: null, scheduledFor: soon(), ...over });
type Answer = IdeaPlanned & { code?: string; status?: number };
const plan = async (id: string, posts: unknown, requestId: unknown = randomUUID(), b = brand, user = who.userId) => {
  const res = await PLAN(new Request("http://x", { method: "POST", headers: { "x-user": user }, body: JSON.stringify({ requestId, posts }) }), params(id, b));
  return { status: res.status, body: (await res.json()) as Answer };
};
const start = async (id: string) => (await (await START(new Request("http://x"), params(id))).json()) as IdeaPlanStart;
const made = (opportunityId: string) => prisma.contentItem.findMany({ where: { opportunityId }, orderBy: { createdAt: "asc" } });
const ctx = (over: object = {}) => ({ runId: `r-${randomUUID()}`, brand: { workspaceId: ws, brandId: brand, displayName: "Oak & Co" }, log: async () => {}, ai: { generateObject: async ({ mock }: { mock: unknown }) => mock }, ...over }) as never;
const plannerRun = (data: object) => prisma.agentRun.create({ data: { workspaceId: ws, brandId: brand, agentKey: "planner", trigger: "manual", ...data } });
const account = async (key: string, provider: IntegrationProvider, extra: object = {}) =>
  (accounts[key] = (await prisma.integrationConnection.create({ data: { workspaceId: ws, brandId: brand, provider, externalAccountId: key, displayName: `@${key}`, scopes: [], credentialKeyVersion: 1, connectedByUserId: users.editor!, ...extra } })).id);

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-plan-post" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
  other = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b2", displayName: "Other" } })).id;
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: brand, timeZone: "Europe/Paris" } });
  const roles = { editor: ["brand.read", "content.create"], second: ["brand.read", "content.create"], reviewer: ["brand.read"], publisher: ["brand.read", "content.create", "publish.execute"] };
  for (const [k, permissions] of Object.entries(roles)) {
    const role = await prisma.role.create({ data: { workspaceId: ws, slug: k, name: k, permissions } });
    users[k] = (await prisma.user.create({ data: { email: `${k}@plan-post.test`, name: k } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: users[k]!, roleId: role.id } });
  }
  await account("oak", "INSTAGRAM");
  await account("oak2", "INSTAGRAM");
  await account("gone", "INSTAGRAM", { status: "REVOKED" });
  await account("broken", "INSTAGRAM", { status: "ERROR" });
  await account("page", "META");
  await account("theirs", "INSTAGRAM", { brandId: other });
});

beforeEach(async () => {
  who.userId = users.editor!;
  await prisma.agentRun.deleteMany({ where: { brandId: brand } });
  await prisma.contentItem.deleteMany({ where: { brandId: brand } });
  await prisma.opportunity.deleteMany({ where: { brandId: brand } });
  await prisma.rateLimitBucket.deleteMany();
});

describe("what the window starts with", () => {
  it("names the idea, the channels Scout suggested, the live accounts and the next free day at the brand's time", async () => {
    await prisma.brandProfile.update({ where: { brandId: brand }, data: { postingSlots: { days: [0, 1, 2, 3, 4, 5, 6], time: "10:30" } } });
    const o = await idea();
    const first = await start(o.id);
    expect(first.idea).toEqual({ id: o.id, title: o.title, angle: o.angle });
    expect(first.timeZone).toBe("Europe/Paris");
    expect(first.posts).toEqual([]);
    expect(first.channels).toHaveLength(9);
    const of = (s: IdeaPlanStart, c: string) => s.channels.find((x) => x.channel === c)!;
    expect(first.channels.filter((c) => c.suggested).map((c) => c.channel)).toEqual(["INSTAGRAM_POST", "PINTEREST_PIN"]);
    // Another brand's, a revoked and a broken account are never offered.
    expect(of(first, "INSTAGRAM_POST").accounts).toEqual([{ connectionId: accounts.oak, name: "@oak" }, { connectionId: accounts.oak2, name: "@oak2" }]);
    expect(of(first, "FACEBOOK_POST").accounts).toEqual([{ connectionId: accounts.page, name: "@page" }]);
    expect(of(first, "LINKEDIN_POST").accounts).toEqual([]);
    const next = new Date(of(first, "INSTAGRAM_POST").next!);
    expect(next.getTime()).toBeGreaterThan(Date.now());
    expect(next.toLocaleTimeString("en-GB", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" })).toBe("10:30");
    // That day taken on Instagram moves Instagram only.
    await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "t", channel: "INSTAGRAM_POST", scheduledFor: next } });
    const second = await start(o.id);
    expect(new Date(of(second, "INSTAGRAM_POST").next!).getTime()).toBeGreaterThan(next.getTime());
    expect(of(second, "FACEBOOK_POST").next).toBe(of(first, "FACEBOOK_POST").next);
    await prisma.brandProfile.update({ where: { brandId: brand }, data: { postingSlots: { days: [2], time: "09:00" } } });
  });

  it("is a 404 for another brand's idea and a 403 without content.create", async () => {
    const o = await idea();
    expect((await START(new Request("http://x"), params(o.id, other))).status).toBe(404);
    expect((await plan(o.id, [slot()], randomUUID(), other)).status).toBe(404);
    who.userId = users.reviewer!;
    expect((await START(new Request("http://x"), params(o.id))).status).toBe(403);
    expect((await plan(o.id, [slot()])).status).toBe(403);
    expect(await made(o.id)).toEqual([]);
  });
});

describe("planning an idea by hand", () => {
  it("makes one post per channel and account under the idea's name, and marks the idea planned", async () => {
    const live = await prisma.product.create({ data: { workspaceId: ws, brandId: brand, source: "MANUAL", title: "Oak table", inStock: true } });
    const archived = await prisma.product.create({ data: { workspaceId: ws, brandId: brand, source: "MANUAL", title: "Old", archivedAt: new Date() } });
    const theirs = await prisma.product.create({ data: { workspaceId: ws, brandId: other, source: "MANUAL", title: "Theirs" } });
    const o = await idea("NEW", { productIds: [archived.id, live.id, theirs.id] });
    const asked = [slot({ connectionId: accounts.oak! }), slot({ connectionId: accounts.oak2!, scheduledFor: soon(4) }), slot({ channel: "LINKEDIN_POST", scheduledFor: "2099-01-05T09:00:00+02:00" })];
    const requestId = randomUUID();
    const { status, body } = await plan(o.id, asked, requestId);
    expect(status).toBe(201);
    expect(body.posts.map((p) => [p.title, p.channel, p.status])).toEqual(asked.map((a) => [o.title, a.channel, "PLANNED"]));
    expect(body.posts.map((p) => Date.parse(p.scheduledFor!))).toEqual(asked.map((a) => Date.parse(a.scheduledFor)));
    const rows = await made(o.id);
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r).toMatchObject({ workspaceId: ws, brandId: brand, title: o.title, status: "PLANNED", brief: { angle: o.angle }, productIds: [live.id], ownerId: users.editor, workflowId: null });
    expect(new Set(rows.map((r) => r.connectionId))).toEqual(new Set([accounts.oak, accounts.oak2, null]));
    expect(await prisma.auditEvent.count({ where: { entityType: "ContentItem", entityId: { in: rows.map((r) => r.id) }, action: "content.date.set", metadata: { path: ["source"], equals: "create" } } })).toBe(3);
    const after = await prisma.opportunity.findUniqueOrThrow({ where: { id: o.id } });
    expect(after).toMatchObject({ status: "PLANNED", statusByUserId: users.editor });
    expect(after.statusAt).not.toBeNull();
    const moves = await prisma.auditEvent.findMany({ where: { entityType: "Opportunity", entityId: o.id } });
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({ action: "opportunity.planned", actorUserId: users.editor, metadata: { from: "NEW", to: "PLANNED" } });

    // A retry gets the same posts, even once their dates have passed.
    expect(await plan(o.id, [slot({ scheduledFor: new Date(Date.now() - DAY).toISOString() })], requestId)).toEqual({ status: 200, body });
    expect(await made(o.id)).toHaveLength(3);
    // A new request is told it is planned already, with the posts.
    const again = await plan(o.id, [slot()]);
    expect([again.status, again.body.code]).toEqual([409, "already_planned"]);
    expect(again.body.posts.map((p) => p.id).sort()).toEqual(rows.map((r) => r.id).sort());
    expect((await start(o.id)).posts).toHaveLength(3);
  });

  it("refuses bad requests and makes nothing", async () => {
    const o = await idea();
    const cases: [unknown, string | undefined][] = [
      [[slot({ scheduledFor: new Date(Date.now() - DAY).toISOString() })], "past_date"],
      [[slot({ channel: "YOUTUBE_VIDEO" })], "bad_channel"],
      [[slot({ channel: "MYSPACE" })], "bad_channel"],
      [[slot({ connectionId: accounts.theirs! })], "bad_account"],
      [[slot({ connectionId: accounts.gone! })], "bad_account"],
      [[slot({ connectionId: accounts.broken! })], "bad_account"],
      [[slot({ connectionId: accounts.page! })], "bad_account"],
      [[slot({ channel: "LINKEDIN_POST", connectionId: accounts.page! })], "bad_account"],
      [[slot(), slot({ channel: "PINTEREST_PIN", connectionId: "nope" })], "bad_account"],
      [[slot({ connectionId: accounts.oak! }), slot({ connectionId: accounts.oak!, scheduledFor: soon(5) })], "same_twice"],
      [[slot(), slot()], "same_twice"],
      [[slot(), slot({ connectionId: accounts.oak! })], "same_twice"],
      [[slot({ scheduledFor: "9999-12-31T23:59:59-12:00" })], undefined],
      [[slot({ connectionId: "a\0b" })], undefined],
      [[], undefined],
      [Array.from({ length: 10 }, () => slot()), undefined],
      [[slot({ scheduledFor: "tomorrow" })], undefined],
      [[slot({ scheduledFor: "2099-01-05T09:00:00" })], undefined], // no offset
    ];
    for (const [posts, code] of cases) {
      const r = await plan(o.id, posts);
      expect([r.status, r.body.code]).toEqual([422, code]);
    }
    expect((await plan(o.id, [slot()], "short")).status).toBe(422);
    expect(await made(o.id)).toEqual([]);
    expect((await prisma.opportunity.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("SHORTLISTED");
  });

  it("refuses an idea put aside, past its window, or held by a running workflow", async () => {
    for (const status of ["DISMISSED", "SNOOZED", "EXPIRED", "ARCHIVED", "NEEDS_REFRESH"] as const) {
      expect((await plan((await idea(status)).id, [slot()])).body.code).toBe("not_plannable");
    }
    expect((await plan((await idea("SHORTLISTED", { validUntil: new Date(Date.now() - 1000) })).id, [slot()])).body.code).toBe("not_plannable");
    const wf = (status: ContentWorkflowStatus) => prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: brand, requestId: randomUUID(), source: "web-wizard", status, input: {} } });
    const held = await plan((await idea("NEW", { workflowId: (await wf("REVIEW_IDEAS")).id })).id, [slot()]);
    expect([held.status, held.body.code]).toEqual([409, "in_workflow"]);
    expect((await plan((await idea("NEW", { workflowId: (await wf("DONE")).id })).id, [slot()])).status).toBe(201);
  });

  it("plans a planned idea again once none of its posts is left", async () => {
    const o = await idea();
    const first = (await plan(o.id, [slot()])).body.posts[0]!;
    await prisma.contentItem.update({ where: { id: first.id }, data: { status: "CANCELLED" } });
    expect((await start(o.id)).posts).toEqual([]);
    const second = await plan(o.id, [slot({ channel: "FACEBOOK_POST" })]);
    expect(second.status).toBe(201);
    expect(second.body.posts).toHaveLength(1);
  });
});

describe("races", () => {
  it("a double click makes the posts once", async () => {
    const o = await idea();
    const requestId = randomUUID();
    const posts = [slot(), slot({ channel: "FACEBOOK_POST" })];
    const all = await Promise.all(Array.from({ length: 5 }, () => plan(o.id, posts, requestId)));
    expect(all.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(new Set(all.map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect(await made(o.id)).toHaveLength(2);
  });

  it("two people at once: one plans it, the other gets that person's posts", async () => {
    const o = await idea();
    const as = (user: string, channel: string) => plan(o.id, [slot({ channel })], randomUUID(), brand, user);
    const both = await Promise.all([as(users.editor!, "INSTAGRAM_POST"), as(users.second!, "FACEBOOK_POST")]);
    const won = both.find((r) => r.status === 201)!;
    const lost = both.find((r) => r.status === 409)!;
    expect(lost.body.code).toBe("already_planned");
    expect(lost.body.posts).toEqual(won.body.posts);
    const [only, ...rest] = await made(o.id);
    expect(rest).toEqual([]);
    expect(only!.ownerId).toBe(both[0] === won ? users.editor : users.second);
  });

  it("two people planning two ideas at once don't get in each other's way", async () => {
    const ideas = await Promise.all(Array.from({ length: 4 }, () => idea()));
    expect((await Promise.all(ideas.map((o) => plan(o.id, [slot()])))).map((r) => r.status)).toEqual([201, 201, 201, 201]);
  });

  it("refuses while a Planner run is queued or running; an ended or long stuck one doesn't block", async () => {
    const o = await idea();
    for (const status of ["QUEUED", "RUNNING"] as const) {
      const run = await plannerRun({ status });
      const r = await plan(o.id, [slot()]);
      expect([r.status, r.body.code]).toEqual([409, "planner_running"]);
      await prisma.agentRun.delete({ where: { id: run.id } });
    }
    await plannerRun({ status: "SUCCEEDED" });
    await plannerRun({ status: "QUEUED", createdAt: new Date(Date.now() - 31 * 60_000) });
    expect((await plan(o.id, [slot()])).status).toBe(201);
  });

  it("refuses while a Planner holds the brand, whatever its run row says, and never plans its idea twice", async () => {
    const o = await idea();
    let during: Awaited<ReturnType<typeof plan>> | undefined;
    await plannerAgent.run(ctx({ ai: { generateObject: async ({ mock }: { mock: unknown }) => ((during = await plan(o.id, [slot()])), mock) } }), {});
    expect([during!.status, during!.body.code]).toEqual([409, "planner_running"]);
    const after = await plan(o.id, [slot()]);
    expect(after.body.code).toBe("already_planned");
  });

  it("a Planner starting just after waits, then finds the idea planned", async () => {
    const o = await idea();
    let release!: () => void;
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const released = new Promise<void>((r) => (release = r));
    // Nobody can write a post until this lets go: the person's request stops halfway, holding the idea and the brand.
    const block = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`LOCK TABLE "ContentItem" IN SHARE MODE`;
      locked();
      await released;
    }, { timeout: 20_000 });
    await isLocked;
    const person = plan(o.id, [slot()]);
    const ai = vi.fn(async ({ mock }: { mock: unknown }) => mock);
    let run: Promise<unknown>;
    try {
      await vi.waitFor(async () => {
        const [{ n }] = await prisma.$queryRaw<[{ n: number }]>`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND relation = '"ContentItem"'::regclass`;
        expect(n).toBe(1);
      }, { timeout: 5000 });
      run = plannerAgent.run(ctx({ userId: users.second, ai: { generateObject: ai } }), {}).catch((e: unknown) => e);
      await new Promise((r) => setTimeout(r, 300));
      expect(ai).not.toHaveBeenCalled();
    } finally {
      release();
      await block;
    }
    expect((await person).status).toBe(201);
    expect(await run).toBeInstanceOf(NothingToDoError);
    expect(ai).not.toHaveBeenCalled();
    expect(await made(o.id)).toHaveLength(1);
  });

  it("a dismissal at the same moment: either it is planned or dismissed, never both", async () => {
    const { applyIdeaAction } = await import("@/server/content/idea-lifecycle");
    for (let n = 0; n < 5; n++) {
      const o = await idea();
      const [p] = await Promise.all([plan(o.id, [slot()]), applyIdeaAction({ workspaceId: ws, brandId: brand, userId: users.second! }, [o.id], { action: "dismiss" })]);
      const status = (await prisma.opportunity.findUniqueOrThrow({ where: { id: o.id } })).status;
      expect([p.status, status, (await made(o.id)).length]).toEqual(p.status === 201 ? [201, "PLANNED", 1] : [409, "DISMISSED", 0]);
    }
  });
});

describe("the monthly plan with nothing shortlisted", () => {
  it("plans no idea nobody chose: it ends as nothing to do, and the credits come back", async () => {
    await prisma.subscription.create({ data: { workspaceId: ws, planId: "starter", periodStart: new Date(Date.now() - DAY), periodEnd: new Date(Date.now() + 20 * DAY) } });
    await prisma.creditEntry.create({ data: { workspaceId: ws, delta: 50, reason: "plan-credits", refId: "monthly-test" } });
    await prisma.brandProfile.update({ where: { brandId: brand }, data: { automations: { monthlyPlan: true } } });
    const o = await idea("NEW");
    await runMonthlyPlans(new Date("2026-12-01T03:00:00Z"));
    await prisma.brandProfile.update({ where: { brandId: brand }, data: { automations: {} } });
    const run = await prisma.agentRun.findFirstOrThrow({ where: { brandId: brand, agentKey: "planner", trigger: "schedule" } });
    expect(await prisma.creditEntry.count({ where: { workspaceId: ws, delta: -5, reason: "agent-run:planner" } })).toBe(1);
    const charged = await creditBalance(ws);

    // As the job runner: nothing to do isn't retried.
    const payload = { runId: run.id, workspaceId: ws, brandId: brand };
    const error = await executeAgentRun(payload).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(NothingToDoError);
    await onAgentRunFailure(payload, error, true);
    expect(await prisma.agentEvent.findFirstOrThrow({ where: { runId: run.id }, orderBy: { id: "desc" } })).toMatchObject({ level: "INFO", message: "Shortlist an idea first" });
    expect(await creditBalance(ws)).toBe(charged + 5);
    expect(await made(o.id)).toEqual([]);
    expect((await prisma.opportunity.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("NEW");
    expect(await prisma.agentRun.count({ where: { brandId: brand, agentKey: { not: "planner" } } })).toBe(0);
  });
});

describe("Delete post", () => {
  const remove = async (contentId: string, b = brand) => {
    const res = await ACT(new Request("http://x", { method: "POST", headers: { "x-user": who.userId }, body: JSON.stringify({ action: "remove" }) }), { params: Promise.resolve({ workspaceId: ws, brandId: b, contentId }) });
    return { status: res.status, code: res.status === 204 ? undefined : ((await res.json()) as { code?: string }).code };
  };
  const statusOf = async (id: string) => (await prisma.opportunity.findUniqueOrThrow({ where: { id } })).status;
  const posts = async (n = 1) => {
    const o = await idea("NEW");
    return { o, made: (await plan(o.id, ["INSTAGRAM_POST", "FACEBOOK_POST"].slice(0, n).map((channel) => slot({ channel })))).body.posts };
  };

  it("gives the idea back to plan again with its last post, recorded as the person's", async () => {
    const { o, made: [a, b] } = await posts(2);
    expect(await remove(a!.id)).toEqual({ status: 204, code: undefined });
    expect(await statusOf(o.id)).toBe("PLANNED");
    expect((await start(o.id)).posts.map((p) => p.id)).toEqual([b!.id]);
    expect((await remove(b!.id)).status).toBe(204);
    expect((await remove(b!.id)).status).toBe(404);
    expect(await made(o.id)).toEqual([]);
    expect(await statusOf(o.id)).toBe("SHORTLISTED");
    expect(await prisma.auditEvent.count({ where: { entityId: o.id, action: "opportunity.shortlisted", actorUserId: users.editor } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { entityId: b!.id, action: "content.delete" } })).toBe(1);
    expect((await plan(o.id, [slot({ channel: "PINTEREST_PIN" })])).status).toBe(201);
  });

  it("an agent writing it meanwhile doesn't bring it back, and its lines in the run go", async () => {
    const { made: [a] } = await posts();
    await prisma.agentRun.create({ data: { workspaceId: ws, brandId: brand, agentKey: "planner", trigger: "manual", status: "SUCCEEDED", events: { create: { workspaceId: ws, brandId: brand, agentKey: "planner", message: "Planned", entityType: "ContentItem", entityId: a!.id } } } });
    const ai = { generateObject: async ({ mock }: { mock: unknown }) => { await remove(a!.id); return mock; } };
    await briefAgent.run(ctx({ ai }), {});
    expect(await prisma.contentItem.count({ where: { id: a!.id } })).toBe(0);
    expect(await prisma.agentEvent.count({ where: { entityId: a!.id } })).toBe(0);
  });

  it("isn't named again by an agent that was working on it when it was deleted", async () => {
    const { made: [a] } = await posts();
    const run = await prisma.agentRun.create({ data: { workspaceId: ws, brandId: brand, agentKey: "brief", trigger: "manual" } });
    const spy = vi.spyOn(briefAgent, "run").mockImplementation(async (c) => {
      await c.log("INFO", "Writing", { type: "ContentItem", id: a!.id });
      expect(await prisma.agentEvent.count({ where: { entityId: a!.id } })).toBe(1);
      await remove(a!.id);
      await c.log("INFO", "Skipped", { type: "ContentItem", id: a!.id });
      return { summary: "Done" } as never;
    });
    await executeAgentRun({ runId: run.id, workspaceId: ws, brandId: brand }).finally(() => spy.mockRestore());
    expect(await prisma.agentEvent.count({ where: { entityId: a!.id } })).toBe(0);
  });

  it("deletes a written and a scheduled post with its booking, for who may publish", async () => {
    const { o, made: [a] } = await posts();
    await prisma.contentItem.update({ where: { id: a!.id }, data: { status: "SCHEDULED", versions: { create: { version: 1, body: {}, createdBy: "agent" } } } });
    const v = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: a!.id } });
    const attempt = await prisma.publicationAttempt.create({ data: { workspaceId: ws, brandId: brand, contentItemId: a!.id, contentVersionId: v.id, connectionId: accounts.oak!, provider: "INSTAGRAM", packageHash: "h", target: {}, runAt: new Date(Date.now() + DAY), createdByUserId: users.editor! } });
    await prisma.job.create({ data: { type: "publish", payload: {}, runAt: new Date(Date.now() + DAY), idempotencyKey: `publish:${attempt.id}` } as never });
    expect(await remove(a!.id)).toEqual({ status: 403, code: "post.scheduled" });
    expect((await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).status).toBe("SCHEDULED");
    who.userId = users.publisher!;
    for (const status of ["PUBLISHING", "PENDING_VERIFY", "PARTIAL", "PUBLISHED"] as const) {
      await prisma.publicationAttempt.update({ where: { id: attempt.id }, data: { status } });
      expect(await remove(a!.id)).toEqual({ status: 409, code: "post.published" });
    }
    await prisma.publicationAttempt.update({ where: { id: attempt.id }, data: { status: "SCHEDULED" } });
    expect((await remove(a!.id)).status).toBe(204);
    expect(await prisma.contentVersion.count({ where: { id: v.id } })).toBe(0);
    expect(await prisma.publicationAttempt.count({ where: { id: attempt.id } })).toBe(0);
    expect((await prisma.job.findFirstOrThrow({ where: { idempotencyKey: `publish:${attempt.id}` } })).status).toBe("COMPLETED");
    expect(await statusOf(o.id)).toBe("SHORTLISTED");
  });

  it("refuses a published post, another brand's, and people who can't", async () => {
    const { o, made: [a] } = await posts();
    expect((await remove(a!.id, other)).status).toBe(404);
    who.userId = users.reviewer!;
    expect((await remove(a!.id)).status).toBe(403);
    who.userId = users.editor!;
    await prisma.contentItem.update({ where: { id: a!.id }, data: { status: "PUBLISHED" } });
    expect(await remove(a!.id)).toEqual({ status: 409, code: "post.published" });
    expect(await statusOf(o.id)).toBe("PLANNED");
  });

  it("removed and planned at the same moment: one live plan at most, never an idea shortlisted with a post", async () => {
    for (let i = 0; i < 5; i++) {
      const { o, made: [a] } = await posts();
      const [, again] = await Promise.all([remove(a!.id), plan(o.id, [slot({ channel: "THREADS_POST" })])]);
      const live = (await made(o.id)).filter((p) => p.status !== "CANCELLED").length;
      expect([live, await statusOf(o.id)]).toEqual(again.status === 201 ? [1, "PLANNED"] : [0, "SHORTLISTED"]);
    }
  });
});

describe("after planning by hand", () => {
  it("every channel's post goes through the Brief writer, the Creator and Quality like a Planner's, a story too", async () => {
    const o = await idea();
    const channels = ["INSTAGRAM_POST", "INSTAGRAM_STORY", "FACEBOOK_POST", "LINKEDIN_POST"];
    expect((await plan(o.id, channels.map((channel) => slot({ channel })))).status).toBe(201);
    await briefAgent.run(ctx(), {});
    let rows = await made(o.id);
    expect(rows.map((r) => r.status)).toEqual(channels.map(() => "BRIEF_READY"));
    for (const r of rows) expect(r.brief).toMatchObject({ angle: o.angle, keyMessage: expect.any(String) });
    await creatorAgent.run(ctx(), {});
    rows = await made(o.id);
    expect(rows.map((r) => r.status)).toEqual(channels.map(() => "DRAFT_REVIEW"));
    await qualityAgent.run(ctx(), {});
    const checked = await prisma.contentItem.findMany({ where: { opportunityId: o.id }, include: { versions: { include: { checks: true } } } });
    for (const r of checked) expect(r.versions[0]!.checks).toHaveLength(1);
    expect(checked.every((r) => r.title === o.title)).toBe(true);
  });

  it("shows in the calendar with its idea's id and title", async () => {
    const o = await idea();
    const when = soon();
    await plan(o.id, [slot({ scheduledFor: when })]);
    const read = async (q: string) => ((await (await CONTENT(new Request(`http://x/api${q}`), params())).json()) as { items: { title: string; scheduledFor: string; opportunityId: string; opportunity: { title: string } }[] }).items;
    for (const q of ["", `?from=${new Date(Date.parse(when) - DAY).toISOString()}&to=${new Date(Date.parse(when) + DAY).toISOString()}`]) {
      expect(await read(q)).toMatchObject([{ title: o.title, scheduledFor: when, opportunityId: o.id, opportunity: { title: o.title } }]);
    }
  });

  it("the ideas list counts the shortlist past its first page and leaves cancelled posts out of postIds", async () => {
    const wf = await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: brand, requestId: randomUUID(), source: "web-wizard", status: "REVIEW_IDEAS", input: {} } });
    for (let n = 0; n < 3; n++) await idea();
    await idea("SHORTLISTED", { workflowId: wf.id });
    await idea("SHORTLISTED", { validUntil: new Date(Date.now() - 1000) });
    const o = await idea("SHORTLISTED", { score: 99 });
    const [kept, cancelled] = (await plan(o.id, [slot(), slot({ channel: "FACEBOOK_POST" })])).body.posts;
    await prisma.contentItem.update({ where: { id: cancelled!.id }, data: { status: "CANCELLED" } });
    const list = async (q: string) => (await (await LIST(new Request(`http://x/api?${q}`), params())).json()) as { opportunities: { id: string; inWorkflow: boolean; postIds?: string[] }[]; nextCursor: string | null; total: number; facets: { shortlisted: number; shortlistedFree: number } };
    const page = await list("status=shortlisted&limit=2");
    expect(page).toMatchObject({ total: 4, facets: { shortlisted: 4, shortlistedFree: 3 } });
    const rest = await list(`status=shortlisted&limit=2&cursor=${page.nextCursor}`);
    expect([...page.opportunities, ...rest.opportunities].map((x) => x.inWorkflow).sort()).toEqual([false, false, false, true]);
    expect((await list("status=planned")).opportunities.map((x) => [x.id, x.postIds])).toEqual([[o.id, [kept!.id]]]);
  });
});
