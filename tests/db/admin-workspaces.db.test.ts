import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/usage/fx", () => ({ usdInrRate: async () => null }));

import type { AdminLogsResponse, AdminPeople, AdminWorkspaceDetail, AdminWorkspaces } from "@/shared";
import { GET as logsRoute } from "@/app/api/v1/admin/logs/route";
import { GET as peopleRoute } from "@/app/api/v1/admin/people/route";
import { GET as workspacesRoute } from "@/app/api/v1/admin/workspaces/route";
import { GET as detailRoute } from "@/app/api/v1/admin/workspaces/[workspaceId]/route";
import { prisma } from "@/server/db/prisma";
import { addMember, settingsWorkspace } from "./settings-helpers";

/** The Workspaces list and card with plans, People of one workspace, and log texts kept back until a workspace is chosen. */
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const get = async <T>(route: (r: Request) => Promise<Response>, path: string) => {
  const res = await route(new Request(`http://x/api/v1/admin/${path}`));
  expect(res.status).toBe(200);
  return (await res.json()) as T;
};
const list = (q = "") => get<AdminWorkspaces>(workspacesRoute, `workspaces?${q}`);
const detail = async (workspaceId: string) => get<AdminWorkspaceDetail>((r) => detailRoute(r, { params: Promise.resolve({ workspaceId }) }), "workspaces/w");

let w: Awaited<ReturnType<typeof settingsWorkspace>>;
let admin = "";
beforeAll(async () => {
  admin = (await prisma.user.create({ data: { email: "admin@x.test", status: "ACTIVE", isPlatformAdmin: true } })).id;
  w = await settingsWorkspace("w-main");
  const make = (id: string, days: number, plan?: { planId: string; status?: "CANCELED" }) =>
    prisma.workspace.create({ data: { id, name: id, slug: id, createdAt: ago(days), ...(plan ? { subscription: { create: { ...plan, periodStart: ago(5), periodEnd: ago(-25) } } } : {}) } });
  await make("canceled", 1, { planId: "professional", status: "CANCELED" });
  await make("starter", 2, { planId: "starter" });
  await make("pro-old", 4, { planId: "professional" });
  await make("pro-new", 3, { planId: "professional" });
});
beforeEach(() => {
  who.userId = admin;
});

describe("plans on the Workspaces list", () => {
  it("shows each workspace's active plan", async () => {
    expect(Object.fromEntries((await list()).rows.map((r) => [r.slug, r.plan]))).toEqual({ "w-main": null, canceled: null, starter: "starter", "pro-old": "professional", "pro-new": "professional" });
  });

  it("marks the workspaces with unlimited credits, on the list and on their page", async () => {
    vi.stubEnv("UNLIMITED_CREDIT_WORKSPACES", `other, ${w.ws}`);
    expect((await list()).rows.filter((r) => r.unlimited).map((r) => r.slug)).toEqual(["w-main"]);
    expect((await list()).rows.find((r) => r.slug === "starter")!.unlimited).toBe(false);
    expect([(await detail(w.ws)).unlimited, (await detail("starter")).unlimited]).toEqual([true, false]);
    vi.unstubAllEnvs();
  });

  it("sorts by the bigger plan, then the newest", async () => {
    expect((await list("sort=plan")).rows.map((r) => r.slug)).toEqual(["pro-new", "pro-old", "starter", "w-main", "canceled"]);
  });

  it("counts only what the customer does as activity, in the column and in the sort", async () => {
    const audit = (workspaceId: string, action: string, days: number) => prisma.auditEvent.create({ data: { workspaceId, action, entityType: "X", entityId: "x", createdAt: ago(days) } });
    await audit("starter", "content.created", 9);
    await audit("starter", "platform.workspace_viewed", 1);
    await audit("pro-old", "content.created", 8);
    await audit("pro-new", "plan.set", 2);
    const { rows } = await list("sort=active");
    expect(rows.slice(0, 2).map((r) => r.slug)).toEqual(["pro-old", "starter"]);
    expect(rows.find((r) => r.slug === "pro-new")!.lastActive).toBeNull();
    expect(rows[1]!.lastActive!.slice(0, 10)).toBe(ago(9).toISOString().slice(0, 10));
  });
});

describe("the plan card", () => {
  it("shows the plan, its period and what its credits did in it", async () => {
    const sub = await prisma.subscription.findUniqueOrThrow({ where: { workspaceId: "starter" } });
    const ref = (d: Date) => `${sub.id}:starter:${d.toISOString().slice(0, 10)}`;
    const entry = (delta: number, reason: string, refId: string, days: number) => ({ workspaceId: "starter", delta, reason, refId, createdAt: ago(days) });
    await prisma.creditEntry.createMany({
      data: [
        entry(20, "initial-grant", "initial", 40),
        entry(60, "plan-credits", ref(ago(35)), 35), // the period before
        entry(60, "plan-credits", ref(sub.periodStart), 5),
        entry(-7, "agent-run:writer", "before", 6), // the period before
        entry(-10, "agent-run:writer", "run1", 4),
        entry(-5, "site-audit", "run2", 3),
        entry(5, "refund", "run2", 3),
        entry(7, "refund", "before", 2), // a charge of the period before, given back in this one
      ],
    });
    const d = await detail("starter");
    expect(d.credits).toBe(130);
    expect(d.subscription).toEqual({ plan: "starter", status: "ACTIVE", periodStart: sub.periodStart.toISOString(), periodEnd: sub.periodEnd.toISOString(), granted: 60, spent: 10 });
    expect(d.plans).toEqual([{ id: "starter", credits: 60 }, { id: "professional", credits: 200 }]);
  });

  it("is empty without a plan, and says canceled after one", async () => {
    expect((await detail(w.ws)).subscription).toBeNull();
    expect((await detail("canceled")).subscription).toMatchObject({ plan: "professional", status: "CANCELED", granted: 0, spent: 0 });
  });
});

describe("People of one workspace", () => {
  it("lists its members only, combines with the search, and records the opening", async () => {
    await addMember(w.ws, w.roles, "mia@x.test", "member");
    const other = await settingsWorkspace("w-other");
    await prisma.auditEvent.deleteMany();
    const read = (q: string) => get<AdminPeople>(peopleRoute, `people?${q}`);
    const all = await read("");
    expect(all.rows.map((r) => r.email)).toEqual(expect.arrayContaining(["admin@x.test", "mia@x.test", "owner@w-other.test"]));
    expect(all.workspaces).toContainEqual({ id: other.ws, name: "W" });
    expect(await prisma.auditEvent.count()).toBe(0);

    const mine = await read(`ws=${w.ws}`);
    expect(mine.total).toBe(2);
    expect(mine.rows.map((r) => r.email).sort()).toEqual(["mia@x.test", "owner@w-main.test"]);
    expect((await read(`ws=${w.ws}&q=mia`)).rows.map((r) => r.email)).toEqual(["mia@x.test"]);
    expect((await read("ws=nope")).rows).toEqual([]);
    expect(await prisma.auditEvent.findMany()).toMatchObject([{ action: "platform.workspace_viewed", workspaceId: w.ws, actorUserId: admin }]);
  });
});

describe("log texts", () => {
  const SECRET = "Couldn't post “Our secret launch”";
  beforeAll(async () => {
    const run = (error: string | null) => prisma.agentRun.create({ data: { workspaceId: w.ws, brandId: w.brandId, agentKey: "writer", trigger: "manual", status: error ? "FAILED" : "SUCCEEDED", error } });
    const failed = await run(SECRET);
    await run(null);
    await prisma.agentEvent.create({ data: { workspaceId: w.ws, brandId: w.brandId, runId: failed.id, agentKey: "writer", level: "ERROR", message: SECRET } });
    const call = (workspaceId: string, error: string | null) =>
      prisma.aiWorkflowRun.create({ data: { workspaceId, brandId: w.brandId, workflowId: "t", promptVersion: "1", provider: "openai", model: "gpt", status: error ? "FAILED" : "SUCCEEDED", error } });
    await call(w.ws, SECRET);
    await call(w.ws, null);
    await call("eval", SECRET);
  });
  beforeEach(async () => {
    await prisma.auditEvent.deleteMany({ where: { action: "platform.workspace_viewed" } });
  });
  const views = () => prisma.auditEvent.count({ where: { action: "platform.workspace_viewed", workspaceId: w.ws } });
  const KINDS = [["runs", "error"], ["events", "message"], ["calls", "error"]] as const;

  it.each(KINDS)("%s: platform-wide says only that there is one, whatever else narrows it", async (kind, field) => {
    for (const q of ["", "&tests=1", "&status=FAILED", "&who=owner", "&ws=", "&workspaceId="]) {
      const l = await get<AdminLogsResponse>(logsRoute, `logs?log=${kind}${q}`);
      expect(JSON.stringify(l)).not.toContain("secret launch");
      for (const r of l.rows) expect(r[field]).toBeNull();
      if (!q.includes("who")) expect(l.rows.filter((r) => r.textHidden).length).toBe(q === "&tests=1" && kind === "calls" ? 2 : 1);
    }
    expect(await views()).toBe(0);
  });

  it.each(KINDS)("%s: one workspace's log has it, and records the opening", async (kind, field) => {
    for (const q of [`ws=${w.ws}`, `workspaceId=${w.ws}`]) {
      const { rows } = await get<AdminLogsResponse>(logsRoute, `logs?log=${kind}&${q}`);
      expect(rows.map((r) => r[field]).filter(Boolean)).toEqual([SECRET]);
      expect(rows.some((r) => r.textHidden)).toBe(false);
    }
    expect(await views()).toBe(1);
  });
});
