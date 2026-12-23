import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ authorize: vi.fn() }));
vi.mock("@/server/db/prisma", async () => ({ prisma: (await import("./stubs/stepped-db")).db.prisma }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: m.authorize }));

import type { Prisma } from "@prisma/client";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/tasks/route";
import { AccessDeniedError } from "@/server/auth/errors";
import { db } from "./stubs/stepped-db";

/** GET tasks?view=today: which reads wait for which. */
const NOW = new Date();
const task = (id: string, o: Record<string, unknown> = {}) => ({
  id, workspaceId: "w1", brandId: "b1", title: id, description: null, status: "TODO", priority: "NORMAL", areas: ["GENERAL"], ownerId: "u1", ownerRoleId: null, ownerRole: null,
  reviewerId: null, createdById: null, dueOn: null, blockedReason: null, blockedOnId: null, workProjectId: null, contentItemId: null, url: null, changeKind: null,
  acceptanceCriteria: null, previewUrl: null, checkedLiveAt: null, checkedLiveById: null, findingKind: null, findingUrls: [], findingClearedAt: null, recheckOn: null,
  completedAt: null, createdAt: NOW, updatedAt: NOW, workProject: null, contentItem: null, ...o,
});
const rows = [task("mine", { dueOn: new Date("2026-01-01T00:00:00Z") }), task("review", { ownerId: "u2", status: "IN_REVIEW", reviewerId: "u1" })];
const pick = (grp: string, t: (typeof rows)[number], due: string) => ({ grp, id: t.id, due, ownerId: t.ownerId, ownerRoleId: null, status: t.status, reviewerId: t.reviewerId });
const get = () => db.steps(() => GET(new Request("http://x/api?view=today"), { params: Promise.resolve({ workspaceId: "w1", brandId: "b1" }) }));

beforeEach(() => {
  for (const k of Object.keys(db.answers)) delete db.answers[k];
  m.authorize.mockResolvedValue({ workspaceId: "w1", brandId: "b1", userId: "u1", perms: new Set(["brand.read", "tasks.read", "tasks.manage"]), clientReviewer: false });
  db.answers["brandProfile.findFirst"] = () => null;
  db.answers["sql:Task"] = (sql: Prisma.Sql) => (sql.sql.includes("count(*)") ? [{ mine: 1, approvals: 1, blockers: 0 }] : [pick("mine", rows[0]!, "2026-01-01"), pick("approvals", rows[1]!, "infinity")]);
  db.answers["task.findMany"] = () => rows;
  db.answers["auditEvent.findMany"] = () => [{ entityId: "review", actorUserId: "u1" }];
});

describe("GET tasks?view=today, reads together", () => {
  it("the zone beside the groups, then the rows beside what their actions need", async () => {
    const { steps, out } = await get();
    expect(out.status).toBe(200);
    expect(steps).toHaveLength(2);
    expect(steps[0]).toContain("brandProfile.findFirst");
    expect(steps[0]!.filter((r) => r === "sql:Task")).toHaveLength(2);
    expect(steps[1]).toEqual(expect.arrayContaining(["task.findMany", "taskChecklistItem.groupBy", "auditEvent.findMany"]));
    const body = await out.json();
    expect(body.mine).toMatchObject({ count: 1, tasks: [{ id: "mine" }] });
    expect(body.approvals).toMatchObject({ count: 1, tasks: [{ id: "review" }] });
  });

  it("whoever sent a task for review isn't offered Approve, unless nobody else is on the staff", async () => {
    const staff = (ids: string[]) => ids.map((userId) => ({ userId, role: "MEMBER", user: { name: userId, email: `${userId}@x.dev`, status: "ACTIVE", deletedAt: null }, roleRef: { name: "x", isSystem: false, slug: "x", permissions: ["tasks.read"] } }));
    const actions = async () => (await (await get()).out.json()).approvals.tasks[0].actions;
    db.answers["workspaceMember.findMany"] = () => staff(["u1", "u2"]);
    expect(await actions()).not.toContain("approve");
    db.answers["workspaceMember.findMany"] = () => staff(["u1"]);
    expect(await actions()).toContain("approve");
  });

  it("no task: nothing is read about tasks after the groups", async () => {
    db.answers["sql:Task"] = (sql: Prisma.Sql) => (sql.sql.includes("count(*)") ? [{ mine: 0, approvals: 0, blockers: 0 }] : []);
    const { steps, out } = await get();
    expect(steps.flat()).not.toContain("task.findMany");
    expect(steps.flat()).not.toContain("taskChecklistItem.groupBy");
    expect(await out.json()).toEqual({ mine: { count: 0, tasks: [] }, approvals: { count: 0, tasks: [] }, blockers: { count: 0, tasks: [] } });
  });

  it("a refused person reads nothing: 403", async () => {
    m.authorize.mockRejectedValue(new AccessDeniedError("no"));
    const { steps, out } = await get();
    expect([out.status, steps]).toEqual([403, []]);
  });
});
