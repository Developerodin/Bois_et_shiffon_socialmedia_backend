import { execFileSync } from "node:child_process";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import type { AdminPlanResult, AdminPlans } from "@/shared";
import { GET as plansRoute } from "@/app/api/v1/admin/plans/route";
import { POST as suspend } from "@/app/api/v1/admin/people/[userId]/suspend/route";
import { POST as planRoute } from "@/app/api/v1/admin/workspaces/[workspaceId]/plan/route";
import { prisma } from "@/server/db/prisma";
import { activityList, personTimeline } from "@/server/services/activity";
import { renewDuePlans } from "@/server/services/subscriptions";

/** Changing a workspace's plan in the console: one grant per period, whole or not at all, with the admin's name on it. */
const DAY = 86_400_000;
const day = (d: Date) => d.toISOString().slice(0, 10);
let admin = "";
let admin2 = "";
const set = async (workspaceId: string, body: unknown) => {
  const res = await planRoute(new Request("http://x/api/v1/admin/workspaces/w/plan", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }), { params: Promise.resolve({ workspaceId }) });
  return { status: res.status, body: (await res.json()) as AdminPlanResult & { detail?: string } };
};
const grants = () => prisma.creditEntry.findMany({ where: { reason: "plan-credits" }, orderBy: { createdAt: "asc" } });
const sub = () => prisma.subscription.findUnique({ where: { workspaceId: "w" } });
const changes = () => prisma.auditEvent.findMany({ where: { action: "plan.set" }, orderBy: { createdAt: "asc" } });

beforeAll(async () => {
  const make = async (email: string) => (await prisma.user.create({ data: { email, status: "ACTIVE", isPlatformAdmin: true } })).id;
  admin = await make("admin@x.test");
  admin2 = await make("admin2@x.test");
});
beforeEach(async () => {
  vi.unstubAllEnvs();
  vi.stubEnv("UNLIMITED_CREDIT_WORKSPACES", "");
  who.userId = admin;
  for (const t of ["workspace", "auditEvent", "rateLimitBucket"] as const) await (prisma[t] as typeof prisma.workspace).deleteMany();
  await prisma.workspace.create({ data: { id: "w", name: "W", slug: "w" } });
});

describe("POST /admin/workspaces/:id/plan", () => {
  it("starts the plan's period with its credits, logged as the admin, and tells nobody", async () => {
    const res = await set("w", { planId: "starter" });
    expect(res).toMatchObject({ status: 200, body: { credits: 60, subscription: { plan: "starter", status: "ACTIVE", granted: 60, spent: 0 } } });
    const s = (await sub())!;
    expect(+s.periodEnd - +s.periodStart).toBe(30 * DAY);
    expect(res.body.subscription!.periodEnd).toBe(s.periodEnd.toISOString());
    expect(await grants()).toMatchObject([{ workspaceId: "w", delta: 60 }]);
    expect(await changes()).toMatchObject([{ actorUserId: admin, workspaceId: "w", metadata: { from: null, to: "starter" } }]);
    for (const t of ["emailOutbox", "job", "notification"] as const) expect(await (prisma[t] as typeof prisma.job).count()).toBe(0);
  });

  it("called twice, or by two admins at once, grants once", async () => {
    const one = set("w", { planId: "professional" });
    who.userId = admin2;
    const results = await Promise.all([one, set("w", { planId: "professional" }), set("w", { planId: "professional" })]);
    expect(results.map((r) => [r.status, r.body.credits])).toEqual([[200, 200], [200, 200], [200, 200]]);
    expect((await set("w", { planId: "professional" })).status).toBe(200);
    expect(await grants()).toHaveLength(1);
    expect(await changes()).toHaveLength(1); // the others changed nothing
  });

  it("two admins choosing different plans at once: both logged, one plan left, each granted once", async () => {
    const one = set("w", { planId: "starter" });
    who.userId = admin2;
    await Promise.all([one, set("w", { planId: "professional" })]);
    const log = await changes();
    expect(log.map((c) => c.actorUserId).sort()).toEqual([admin, admin2].sort());
    const [first, last] = [...log].sort((a, b) => Number((a.metadata as { from: unknown }).from !== null) - Number((b.metadata as { from: unknown }).from !== null));
    expect((first!.metadata as { to: string }).to).toBe((last!.metadata as { from: string }).from); // one after the other
    expect((await sub())!.planId).toBe((last!.metadata as { to: string }).to);
    expect((await grants()).map((g) => g.delta).sort()).toEqual([200, 60]);
  });

  it("cancels, keeping the credits, and undoing that the same day grants nothing more", async () => {
    await set("w", { planId: "starter" });
    expect(await set("w", { planId: null })).toMatchObject({ status: 200, body: { credits: 60, subscription: { plan: "starter", status: "CANCELED" } } });
    expect(await set("w", { planId: "starter" })).toMatchObject({ status: 200, body: { credits: 60, subscription: { status: "ACTIVE" } } });
    expect((await changes()).map((c) => c.metadata)).toEqual([{ from: null, to: "starter" }, { from: "starter", to: null }, { from: null, to: "starter" }]);
  });

  it("canceling without a plan leaves none", async () => {
    expect(await set("w", { planId: null })).toMatchObject({ status: 200, body: { credits: 0, subscription: null } });
  });

  it.each([["an unknown plan", { planId: "gold" }], ["an object's own method", { planId: "toString" }], ["a list", { planId: ["starter"] }], ["nothing", {}], ["no JSON", "starter"], ["JSON null", null]])("400 for %s", async (_, body) => {
    expect(await set("w", body)).toMatchObject({ status: 400, body: { detail: "planId must be starter, professional or null." } });
    expect(await sub()).toBeNull();
    expect(await changes()).toEqual([]);
  });

  it("404 for a workspace that doesn't exist", async () => {
    for (const planId of ["starter", null]) expect((await set("nope", { planId })).status).toBe(404);
    expect(await prisma.auditEvent.count()).toBe(0);
  });

  it("leaves nothing behind when any part fails", async () => {
    await prisma.$executeRaw`ALTER TABLE "AuditEvent" ADD CONSTRAINT no_plan CHECK (action <> 'plan.set')`;
    try {
      await expect(set("w", { planId: "starter" })).rejects.toThrow();
    } finally {
      await prisma.$executeRaw`ALTER TABLE "AuditEvent" DROP CONSTRAINT no_plan`;
    }
    expect(await sub()).toBeNull();
    expect(await grants()).toEqual([]);
  });

  it("doesn't make the admin look active in the customer's workspace", async () => {
    await set("w", { planId: "starter" });
    expect((await activityList({ workspaceId: "w" })).rows).toEqual([]);
    expect((await personTimeline({ userId: admin, workspaceId: "w" })).items).toEqual([]);
    await prisma.auditEvent.create({ data: { workspaceId: "w", actorUserId: admin, action: "content.created", entityType: "X", entityId: "x" } });
    expect((await activityList({ workspaceId: "w" })).rows).toMatchObject([{ userId: admin, actions: 1 }]);
  });

  it("says someone else is changing it when the workspace stays busy, and changes nothing", async () => {
    let release!: () => void;
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    const other = prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = 'w' FOR NO KEY UPDATE`;
        locked();
        await new Promise<void>((r) => (release = r));
      },
      { timeout: 15_000 },
    );
    await holding;
    try {
      expect(await set("w", { planId: "starter" })).toMatchObject({ status: 409, body: { detail: "Someone else is changing this plan right now. Try again in a moment." } });
    } finally {
      release();
      await other;
    }
    expect(await sub()).toBeNull();
    expect(await grants()).toEqual([]);
    expect((await set("w", { planId: "starter" })).status).toBe(200);
  }, 20_000);

  it("shares the 30 changes an hour with the People actions", async () => {
    for (let i = 0; i < 30; i++) expect((await set("w", { planId: i % 2 ? null : "starter" })).status).toBe(200);
    expect((await set("w", { planId: "starter" })).status).toBe(429);
    expect((await suspend(new Request("http://x", { method: "POST" }), { params: Promise.resolve({ userId: "u" }) })).status).toBe(429);
    who.userId = admin2;
    expect((await set("w", { planId: "starter" })).status).toBe(200);
  });
});

describe("the daily renewal", () => {
  const due = (planId: string) => prisma.subscription.create({ data: { workspaceId: "w", planId, periodStart: new Date(Date.now() - 31 * DAY), periodEnd: new Date(Date.now() - DAY) } });

  it("renews once, even run twice at once", async () => {
    const before = await due("starter");
    await Promise.all([renewDuePlans(), renewDuePlans()]);
    expect(await grants()).toHaveLength(1);
    expect(await sub()).toMatchObject({ periodStart: before.periodEnd, periodEnd: new Date(+before.periodEnd + 30 * DAY) });
  });

  it.each([["canceled", null], ["changed", "professional"]] as const)("leaves a plan an admin %s while it waited", async (_, planId) => {
    await due("starter");
    let release!: () => void;
    let locked!: () => void;
    const holding = new Promise<void>((r) => (locked = r));
    const now = new Date();
    const admins = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Workspace" WHERE id = 'w' FOR NO KEY UPDATE`;
      await tx.subscription.update({ where: { workspaceId: "w" }, data: planId ? { planId, periodStart: now, periodEnd: new Date(+now + 30 * DAY) } : { status: "CANCELED" } });
      locked();
      await new Promise<void>((r) => (release = r));
    });
    await holding;
    const renewal = renewDuePlans();
    await new Promise((r) => setTimeout(r, 300));
    release();
    await Promise.all([admins, renewal]);
    expect(await grants()).toEqual([]);
    if (planId) expect(await sub()).toMatchObject({ planId, periodStart: now });
  });
});

describe("npm run set-plan", () => {
  it("still sets and cancels a plan, with no admin's name", async () => {
    const script = (plan: string) => execFileSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "--conditions=react-server", "scripts/set-plan.ts", "w", plan], { encoding: "utf8", stdio: "pipe" });
    expect(script("professional")).toContain(`W: professional until ${day(new Date(Date.now() + 30 * DAY))}`);
    expect(await grants()).toMatchObject([{ delta: 200 }]);
    expect(script("none")).toContain("W: no plan");
    expect((await sub())!.status).toBe("CANCELED");
    expect((await changes()).map((c) => c.actorUserId)).toEqual([null, null]);
  }, 60_000);
});

describe("GET /admin/plans", () => {
  const read = async (q = "") => (await (await plansRoute(new Request(`http://x/api/v1/admin/plans${q}`))).json()) as AdminPlans;

  it("counts workspaces per plan and lists every one that has or had a plan", async () => {
    const make = (id: string, planId: string, endsIn: number, status: "ACTIVE" | "CANCELED" = "ACTIVE") =>
      prisma.workspace.create({ data: { id, name: id.toUpperCase(), slug: id, subscription: { create: { planId, status, periodStart: new Date(Date.now() - DAY), periodEnd: new Date(Date.now() + endsIn * DAY) } } } });
    await make("a", "starter", 20);
    await make("b", "professional", 10);
    await make("c", "starter", 5, "CANCELED");
    await prisma.creditEntry.createMany({ data: [{ workspaceId: "b", delta: 50, reason: "top-up", refId: "t" }, { workspaceId: "b", delta: -8, reason: "site-audit", refId: "s" }] });
    const p = await read();
    expect(p.plans).toEqual([{ id: "starter", credits: 60, workspaces: 1 }, { id: "professional", credits: 200, workspaces: 1 }]);
    expect(p.withoutPlan).toBe(2); // w and c
    expect(p).toMatchObject({ total: 3, page: 1, pages: 1, next: null });
    expect(p.rows.map((r) => [r.workspaceId, r.status])).toEqual([["b", "ACTIVE"], ["a", "ACTIVE"], ["c", "CANCELED"]]);
    expect(p.rows[0]).toMatchObject({ workspace: "B", plan: "professional", credits: 42, granted: 0, spent: 8 });
    expect(await prisma.auditEvent.count()).toBe(0); // names and sums only: not an opening
    expect((await read("?page=2")).rows).toEqual([]);
    expect(p.rows.map((r) => r.unlimited)).toEqual([false, false, false]);
    vi.stubEnv("UNLIMITED_CREDIT_WORKSPACES", "a");
    expect((await read()).rows.map((r) => [r.workspaceId, r.unlimited])).toEqual([["b", false], ["a", true], ["c", false]]);
  });
});
