import { beforeAll, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import { GET as getHolders } from "@/app/api/v1/workspaces/[workspaceId]/roles/[roleId]/holders/route";
import type { PermissionKey } from "@/server/auth/permissions.catalog";
import { prisma } from "@/server/db/prisma";
import { addMember, settingsWorkspace } from "./settings-helpers";

let w: Awaited<ReturnType<typeof settingsWorkspace>>;
let projectB: string;
let projRole: string;
const caller: Record<string, string> = {};

const role = async (name: string, scope: "WORKSPACE" | "PROJECT", permissions: PermissionKey[]) =>
  (await prisma.role.create({ data: { workspaceId: w.ws, slug: name.toLowerCase(), name, scope, permissions } })).id;

/** A caller with a custom workspace role holding `permissions`. */
async function callerWith(key: string, permissions: PermissionKey[]) {
  const r = await role(`ws-${key}`, "WORKSPACE", permissions);
  const user = await prisma.user.create({ data: { email: `${key}@holders.test`, name: key, status: "ACTIVE" } });
  await prisma.workspaceMember.create({ data: { workspaceId: w.ws, userId: user.id, roleId: r } });
  caller[key] = user.id;
}

const get = async (userId: string, roleId: string, ws = w.ws) => {
  who.userId = userId;
  const res = await getHolders(new Request("http://localhost/x", { headers: { "X-Workspace-Id": ws } }), {
    params: Promise.resolve({ workspaceId: ws, roleId }),
  });
  return { status: res.status, body: res.status === 200 ? await res.json() : null };
};

beforeAll(async () => {
  w = await settingsWorkspace("w-holders");
  projectB = (await prisma.brand.create({ data: { workspaceId: w.ws, slug: "w-holders-c", displayName: "Project C" } })).id;
  projRole = await role("Proj", "PROJECT", ["content.create"]);
  const viewer = await role("Opener", "PROJECT", ["brand.read"]);
  await callerWith("none", ["audit.read"]);
  await callerWith("rolesonly", ["roles.read"]);
  await callerWith("manager", ["roles.read", "roles.manage"]);
  // Names, but only project B (w.brandId, "Project B") open through a grant: C's holders are a count.
  await callerWith("reader", ["roles.read", "members.read"]);
  await prisma.brandMember.create({ data: { workspaceId: w.ws, brandId: w.brandId, userId: caller.reader!, roleId: viewer } });
  // Holders of the project role: Ann on B and C, Ben on B, Cat on C only.
  for (const [email, name, brands] of [
    ["ann@holders.test", "Ann", [w.brandId, projectB]],
    ["ben@holders.test", "Ben", [w.brandId]],
    ["cat@holders.test", "Cat", [projectB]],
  ] as const) {
    const { user } = await addMember(w.ws, w.roles, email, "member", name);
    for (const brandId of brands) await prisma.brandMember.create({ data: { workspaceId: w.ws, brandId, userId: user.id, roleId: projRole } });
  }
});

describe("GET roles/:id/holders", () => {
  it("403 without roles.read, and with roles.read alone", async () => {
    expect((await get(caller.none!, projRole)).status).toBe(403);
    expect((await get(caller.rolesonly!, projRole)).status).toBe(403);
  });

  it("an owner sees every project, by project then name, with emails", async () => {
    const { body } = await get(w.owner.id, projRole);
    expect(body).toEqual({
      total: 3,
      otherPeople: 0,
      projects: [
        { brandId: w.brandId, brandName: "Project B", count: 2, people: [expect.objectContaining({ name: "Ann", email: "ann@holders.test" }), expect.objectContaining({ name: "Ben" })] },
        { brandId: projectB, brandName: "Project C", count: 2, people: [expect.objectContaining({ name: "Ann" }), expect.objectContaining({ name: "Cat" })] },
      ],
    });
    expect(Object.keys(body.projects[0].people[0]).sort()).toEqual(["email", "grantId", "name"]);
  });

  it("a caller who opens only one project sees its names and counts the rest", async () => {
    const { body } = await get(caller.reader!, projRole);
    expect(body.total).toBe(3);
    expect(body.projects.map((p: { brandId: string }) => p.brandId)).toEqual([w.brandId]);
    // Cat holds the role only on C: counted, never named. Ann is on B too, so she is visible.
    expect(body.otherPeople).toBe(1);
    expect(JSON.stringify(body)).not.toContain("cat@holders.test");
  });

  it("roles.manage without members.read: counts only, no people or email keys anywhere", async () => {
    const proj = await get(caller.manager!, projRole);
    expect(proj.status).toBe(200);
    expect(JSON.stringify(proj.body)).not.toMatch(/"people"|"email"|"name"/);
    expect(proj.body.total).toBe(3);
    const ws = await get(caller.manager!, w.roles.member!);
    expect(Object.keys(ws.body)).toEqual(["total"]);
  });

  it("a workspace role lists its members by name", async () => {
    const { body } = await get(w.owner.id, w.roles.member!);
    expect(body.total).toBe(3);
    expect(body.people.map((p: { name: string }) => p.name)).toEqual(["Ann", "Ben", "Cat"]);
    expect(Object.keys(body.people[0]).sort()).toEqual(["email", "memberId", "name"]);
  });

  it("another workspace's role is 404", async () => {
    const other = await settingsWorkspace("w-holders-other");
    expect((await get(other.owner.id, projRole, other.ws)).status).toBe(404);
  });
});
