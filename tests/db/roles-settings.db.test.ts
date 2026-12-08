import { beforeAll, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import { PATCH as patchRole } from "@/app/api/v1/workspaces/[workspaceId]/roles/[roleId]/route";
import type { PermissionKey } from "@/server/auth/permissions.catalog";
import { prisma } from "@/server/db/prisma";
import { createRole, deleteRole, listRoles, updateRole } from "@/server/services/workspace-admin";
import { addMember, invitationRow, settingsWorkspace } from "./settings-helpers";

let w: Awaited<ReturnType<typeof settingsWorkspace>>;

beforeAll(async () => {
  w = await settingsWorkspace("w-roles");
});

const customRole = (name: string, scope: "WORKSPACE" | "PROJECT" = "WORKSPACE", permissions: PermissionKey[] = ["content.download"]) =>
  createRole(w.ws, w.owner.id, { name, scope, permissions });

describe("listRoles", () => {
  it("adds updatedAt, peopleCount and heldByMe, keeping memberCount", async () => {
    const proj = await customRole("Proj lead", "PROJECT");
    const other = await prisma.brand.create({ data: { workspaceId: w.ws, slug: "w-roles-c", displayName: "Project C" } });
    const { user: ann } = await addMember(w.ws, w.roles, "ann@roles.test", "member", "Ann");
    const { user: ben } = await addMember(w.ws, w.roles, "ben@roles.test", "member", "Ben");
    // Ann holds it on two projects (one person), Ben on one: 2 people, 3 grants.
    await prisma.brandMember.createMany({
      data: [
        { workspaceId: w.ws, brandId: w.brandId, userId: ann.id, roleId: proj.id },
        { workspaceId: w.ws, brandId: other.id, userId: ann.id, roleId: proj.id },
        { workspaceId: w.ws, brandId: w.brandId, userId: ben.id, roleId: proj.id },
      ],
    });

    const roles = await listRoles(w.ws, ann.id);
    const p = roles.find((r) => r.id === proj.id)!;
    expect(p).toMatchObject({ peopleCount: 2, memberCount: 3, heldByMe: true, updatedAt: proj.updatedAt.toISOString() });
    const member = roles.find((r) => r.slug === "member")!;
    const memberHolders = await prisma.workspaceMember.count({ where: { workspaceId: w.ws, roleId: w.roles.member! } });
    expect(member).toMatchObject({ peopleCount: memberHolders, heldByMe: true });
    expect(roles.find((r) => r.slug === "owner")!.heldByMe).toBe(false);
    expect(Object.keys(p).sort()).toEqual(
      ["description", "heldByMe", "id", "isSystem", "memberCount", "name", "peopleCount", "permissions", "scope", "slug", "updatedAt"].sort(),
    );
    // A role no one holds; no viewer → heldByMe false everywhere.
    const fresh = await customRole("Nobody", "PROJECT");
    const anon = await listRoles(w.ws);
    expect(anon.find((r) => r.id === fresh.id)).toMatchObject({ peopleCount: 0, heldByMe: false });
    expect(anon.every((r) => !r.heldByMe)).toBe(true);
  });

  it("one role by id, scoped by workspace", async () => {
    const other = await settingsWorkspace("w-roles-other");
    const [one] = await listRoles(w.ws, undefined, { id: w.roles.member! });
    expect(one!.slug).toBe("member");
    expect(await listRoles(other.ws, undefined, { id: w.roles.member! })).toEqual([]);
  });
});

describe("stale edits", () => {
  it("a matching expectedUpdatedAt saves and moves updatedAt", async () => {
    const role = await customRole("Stale A");
    const updated = await updateRole(w.ws, w.owner.id, role.id, { permissions: ["content.download", "content.create"] }, role.updatedAt.toISOString());
    expect(updated.permissions).toEqual(["content.download", "content.create"]);
    expect(updated.updatedAt.getTime()).toBeGreaterThan(role.updatedAt.getTime());
  });

  it("an old expectedUpdatedAt answers 409 role.stale with the current role", async () => {
    const role = await customRole("Stale B");
    await updateRole(w.ws, w.owner.id, role.id, { permissions: ["content.download", "content.create"] });
    await expect(updateRole(w.ws, w.owner.id, role.id, { permissions: ["content.download"] }, role.updatedAt.toISOString())).rejects.toMatchObject({
      status: 409,
      extra: { code: "role.stale", body: { role: { id: role.id, permissions: ["content.download", "content.create"] } } },
    });
    // Nothing written.
    expect((await prisma.role.findUniqueOrThrow({ where: { id: role.id } })).permissions).toEqual(["content.download", "content.create"]);
  });

  it("without expectedUpdatedAt, the last write wins as before", async () => {
    const role = await customRole("Stale C");
    await updateRole(w.ws, w.owner.id, role.id, { permissions: ["content.download", "content.create"] });
    const again = await updateRole(w.ws, w.owner.id, role.id, { permissions: ["content.download"] });
    expect(again.permissions).toEqual(["content.download"]);
  });

  it("existing refusals still win over the stale check", async () => {
    const stale = new Date(0).toISOString();
    await expect(updateRole(w.ws, w.owner.id, w.roles.owner!, { permissions: [] }, stale)).rejects.toMatchObject({ status: 409, extra: undefined });
    await expect(updateRole(w.ws, w.owner.id, w.roles.admin!, { permissions: [] }, stale)).rejects.toMatchObject({ status: 409, extra: undefined });
    const role = await customRole("Held");
    const { user: hal } = await addMember(w.ws, w.roles, "hal@roles.test", "admin", "Hal");
    await prisma.brandMember.create({ data: { workspaceId: w.ws, brandId: w.brandId, userId: hal.id, roleId: role.id } });
    await expect(updateRole(w.ws, hal.id, role.id, { permissions: ["content.download"] }, stale)).rejects.toMatchObject({ status: 403 });
  });

  it("another workspace's role id is 404", async () => {
    const other = await settingsWorkspace("w-roles-404");
    await expect(updateRole(other.ws, other.owner.id, w.roles.member!, { permissions: [] }, new Date().toISOString())).rejects.toMatchObject({ status: 404 });
  });

  it("the route answers 409 with the code and the role in the problem body", async () => {
    const role = await customRole("Route stale");
    await updateRole(w.ws, w.owner.id, role.id, { description: "changed" });
    who.userId = w.owner.id;
    const res = await patchRole(
      new Request("http://localhost/x", { method: "PATCH", headers: { "X-Workspace-Id": w.ws, "content-type": "application/json" }, body: JSON.stringify({ permissions: ["content.download"], expectedUpdatedAt: role.updatedAt.toISOString() }) }),
      { params: Promise.resolve({ workspaceId: w.ws, roleId: role.id }) },
    );
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ code: "role.stale", role: { id: role.id, description: "changed" } });
    expect(body.status).toBe(409);
  });
});

describe("deleteRole and invitations (Q1)", () => {
  it("refuses while a pending invitation uses the role", async () => {
    const role = await customRole("Pending one");
    await invitationRow(w.ws, role.id, "p@roles.test", w.owner.id);
    await expect(deleteRole(w.ws, w.owner.id, role.id)).rejects.toMatchObject({ status: 409, extra: { code: "role.pendingInvitations" } });
    expect(await prisma.role.findUnique({ where: { id: role.id } })).not.toBeNull();
  });

  it("deletes the role with its accepted, revoked, expired and replaced rows", async () => {
    const role = await customRole("Dead rows");
    const keep = await customRole("Other role");
    await invitationRow(w.ws, role.id, "a@roles.test", w.owner.id, { acceptedAt: new Date() });
    await invitationRow(w.ws, role.id, "r@roles.test", w.owner.id, { revokedAt: new Date() });
    await invitationRow(w.ws, role.id, "e@roles.test", w.owner.id, { expiresAt: new Date(Date.now() - 1000) });
    await invitationRow(w.ws, role.id, "x@roles.test", w.owner.id, { revokedAt: new Date(), replacedById: "newer" });
    const { row: other } = await invitationRow(w.ws, keep.id, "o@roles.test", w.owner.id, { revokedAt: new Date() });
    await deleteRole(w.ws, w.owner.id, role.id);
    expect(await prisma.role.findUnique({ where: { id: role.id } })).toBeNull();
    expect(await prisma.invitation.count({ where: { roleId: role.id } })).toBe(0);
    expect(await prisma.invitation.findUnique({ where: { id: other.id } })).not.toBeNull();
  });

  it("still refuses while people hold the role", async () => {
    const role = await customRole("Held by one", "PROJECT");
    const { user } = await addMember(w.ws, w.roles, "held@roles.test", "member");
    await prisma.brandMember.create({ data: { workspaceId: w.ws, brandId: w.brandId, userId: user.id, roleId: role.id } });
    await expect(deleteRole(w.ws, w.owner.id, role.id)).rejects.toMatchObject({ status: 409, message: "Move members off this role first" });
  });
});
