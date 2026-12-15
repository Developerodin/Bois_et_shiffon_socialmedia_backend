import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/usage/fx", () => ({ usdInrRate: async () => null }));

import { GET as activity } from "@/app/api/v1/admin/activity/route";
import { GET as timeline } from "@/app/api/v1/admin/activity/[userId]/route";
import { GET as credits } from "@/app/api/v1/admin/credits/route";
import { GET as logs } from "@/app/api/v1/admin/logs/route";
import { GET as person } from "@/app/api/v1/admin/people/[userId]/route";
import { POST as visitPerson } from "@/app/api/v1/admin/people/[userId]/visit/route";
import { GET as spend } from "@/app/api/v1/admin/spend/route";
import { GET as detail } from "@/app/api/v1/admin/workspaces/[workspaceId]/route";
import { GET as header } from "@/app/api/v1/admin/workspaces/[workspaceId]/header/route";
import { POST as visitWorkspace } from "@/app/api/v1/admin/workspaces/[workspaceId]/visit/route";
import { GET as members } from "@/app/api/v1/workspaces/[workspaceId]/members/route";
import { prisma } from "@/server/db/prisma";
import { platformLogs } from "@/server/services/platform-admin";
import { addMember, settingsWorkspace } from "./settings-helpers";

/** Opening a workspace or a person in the console is recorded by the read itself, at most once per admin per 10 minutes. */
let w: Awaited<ReturnType<typeof settingsWorkspace>>;
let admin = "";
let admin2 = "";
let someone = "";
const req = (path: string, method = "GET") => new Request(`http://x/api/v1/${path}`, { method });
const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });
const views = () => prisma.auditEvent.findMany({ where: { action: { endsWith: "_viewed" } } });
const workspaceViews = async () => (await views()).filter((v) => v.action === "platform.workspace_viewed");

beforeAll(async () => {
  w = await settingsWorkspace("w-views");
  const make = (email: string) => prisma.user.create({ data: { email, status: "ACTIVE", isPlatformAdmin: true } });
  admin = (await make("views-admin@x.test")).id;
  admin2 = (await make("views-admin2@x.test")).id;
  someone = (await addMember(w.ws, w.roles, "someone@x.test", "member")).user.id;
});
beforeEach(async () => {
  who.userId = admin;
  await prisma.auditEvent.deleteMany();
});

const reads: [string, () => Promise<Response>][] = [
  ["the header", () => header(req("admin/workspaces/w/header"), ctx({ workspaceId: w.ws }))],
  ["the workspace", () => detail(req("admin/workspaces/w"), ctx({ workspaceId: w.ws }))],
  ["its logs", () => logs(req(`admin/logs?workspaceId=${w.ws}`))],
  ["the platform logs narrowed to it", () => logs(req(`admin/logs?ws=${w.ws}`))],
  ["its spend", () => spend(req(`admin/spend?workspaceId=${w.ws}`))],
  ["its credits", () => credits(req(`admin/credits?workspaceId=${w.ws}`))],
  ["its activity", () => activity(req(`admin/activity?ws=${w.ws}`))],
  ["a person's timeline in it", () => timeline(req(`admin/activity/u?ws=${w.ws}`), ctx({ userId: someone }))],
];

describe("opening a workspace", () => {
  it.each(reads)("reading %s records it once, and not again within 10 minutes", async (_, read) => {
    expect((await read()).status).toBe(200);
    expect(await workspaceViews()).toMatchObject([{ workspaceId: w.ws, actorUserId: admin, action: "platform.workspace_viewed", entityType: "Workspace", entityId: w.ws }]);
    expect((await read()).status).toBe(200);
    expect(await workspaceViews()).toHaveLength(1);
  });

  it("one page load's reads at once leave one row", async () => {
    for (const res of await Promise.all(reads.map(([, read]) => read()))) expect(res.status).toBe(200);
    expect(await workspaceViews()).toHaveLength(1);
  });

  it("is recorded again after 10 minutes, and for another admin", async () => {
    await reads[0]![1]();
    await prisma.auditEvent.updateMany({ data: { createdAt: new Date(Date.now() - 11 * 60_000) } });
    await reads[0]![1]();
    expect(await views()).toHaveLength(2);
    who.userId = admin2;
    await reads[0]![1]();
    expect(await views()).toHaveLength(3);
  });

  it("platform-wide reads, a missing workspace and the old visit calls record nothing", async () => {
    await logs(req("admin/logs"));
    await spend(req("admin/spend"));
    await credits(req("admin/credits"));
    await activity(req("admin/activity"));
    await logs(req("admin/logs?ws=nope"));
    expect((await header(req("admin/workspaces/nope/header"), ctx({ workspaceId: "nope" }))).status).toBe(404);
    expect((await detail(req("admin/workspaces/nope"), ctx({ workspaceId: "nope" }))).status).toBe(404);
    expect((await visitWorkspace(req("admin/workspaces/w/visit", "POST"))).status).toBe(200);
    expect((await visitPerson(req("admin/people/u/visit", "POST"))).status).toBe(200);
    expect(await views()).toEqual([]);
  });

  it("a non-admin's attempt records nothing", async () => {
    who.userId = someone;
    expect((await reads[0]![1]()).status).toBe(404);
    expect(await views()).toEqual([]);
  });

  it("returns no data when the record can't be written", async () => {
    await prisma.$executeRaw`ALTER TABLE "AuditEvent" ADD CONSTRAINT no_views CHECK (action <> 'platform.workspace_viewed')`;
    try {
      for (const [, read] of reads) await expect(read()).rejects.toThrow();
    } finally {
      await prisma.$executeRaw`ALTER TABLE "AuditEvent" DROP CONSTRAINT no_views`;
    }
  });
});

describe("opening a person", () => {
  const open = (userId: string) => person(req("admin/people/u"), ctx({ userId }));

  it("is recorded once, in no workspace's log, and not again within 10 minutes", async () => {
    expect((await open(someone)).status).toBe(200);
    expect((await open(someone)).status).toBe(200);
    expect(await views()).toMatchObject([{ workspaceId: null, actorUserId: admin, action: "platform.person_viewed", entityType: "User", entityId: someone }]);
  });

  it.each([["everywhere", ""], ["outside any workspace", "?ws=none"], ["in one workspace", "?ws="]])("their activity %s records it too, together with their page", async (_, q) => {
    const read = () => timeline(req(`admin/activity/u${q}${q === "?ws=" ? w.ws : ""}`), ctx({ userId: someone }));
    expect((await read()).status).toBe(200);
    expect((await read()).status).toBe(200);
    const personViews = async () => (await views()).filter((v) => v.action === "platform.person_viewed");
    expect(await personViews()).toMatchObject([{ workspaceId: null, actorUserId: admin, entityId: someone }]);
    await open(someone);
    expect(await personViews()).toHaveLength(1);
    expect(await workspaceViews()).toHaveLength(q === "?ws=" ? 1 : 0);
  });

  it("a missing person is 404 and records nothing", async () => {
    expect((await timeline(req("admin/activity/u"), ctx({ userId: "nope" }))).status).toBe(404);
    expect((await open("nope")).status).toBe(404);
    expect(await views()).toEqual([]);
  });
});

describe("what a platform admin doesn't get", () => {
  it("workspace data, without a membership", async () => {
    const ask = () => members(req(`workspaces/${w.ws}/members`), ctx({ workspaceId: w.ws }));
    expect([403, 404]).toContain((await ask()).status);
    who.userId = w.owner.id;
    expect((await ask()).status).toBe(200);
  });
});

describe("the Platform admin log filter", () => {
  it("holds console work, AI model, AI tier and plan changes, and nothing else", async () => {
    const actions = ["platform.currency_rate_set", "ai_model.updated", "ai_tier.updated", "plan.set"];
    await prisma.auditEvent.createMany({ data: [...actions, "auth.login", "content.created"].map((action) => ({ action, entityType: "X", entityId: "x" })) });
    const l = await platformLogs({ kind: "audit", status: "platform" });
    expect(l.rows.map((r) => "action" in r && r.action).sort()).toEqual([...actions].sort());
  });
});
