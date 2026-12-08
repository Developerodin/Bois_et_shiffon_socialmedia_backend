import { beforeAll, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import { PATCH as patchMember } from "@/app/api/v1/workspaces/[workspaceId]/members/[memberId]/route";
import { prisma } from "@/server/db/prisma";
import { changeMemberRole, listMembers, removeMember } from "@/server/services/workspace-admin";
import { addMember, settingsWorkspace } from "./settings-helpers";

let w: Awaited<ReturnType<typeof settingsWorkspace>>;

beforeAll(async () => {
  w = await settingsWorkspace("w-members");
  await addMember(w.ws, w.roles, "zed@x.test", "member", "Zed");
  await addMember(w.ws, w.roles, "amy@x.test", "member", "amy");
  await addMember(w.ws, w.roles, "bob@x.test", "admin", "Bob");
  await addMember(w.ws, w.roles, "carl@x.test", "owner", "Carl");
  await addMember(w.ws, w.roles, "noname@x.test", "member");
});

describe("listMembers", () => {
  it("primary owner, then owners, admins, everyone else; by name or email within each", async () => {
    const rows = await listMembers(w.ws);
    expect(rows.map((m) => m.name ?? m.email)).toEqual(["Olive Owner", "Carl", "Bob", "amy", "noname@x.test", "Zed"]);
  });

  it("gives exactly the DTO fields, never the user row", async () => {
    const [row] = await listMembers(w.ws);
    expect(Object.keys(row!).sort()).toEqual(["email", "id", "isPrimaryOwner", "joinedAt", "lastActiveAt", "name", "role", "status", "userId"].sort());
    expect(row!.lastActiveAt).toBeNull();
  });

  it("one row by id", async () => {
    const bob = (await listMembers(w.ws)).find((m) => m.name === "Bob")!;
    expect(await listMembers(w.ws, { id: bob.id })).toEqual([bob]);
  });

  it("a legacy row (no roleId) gets its role from the legacy tier", async () => {
    const u = await prisma.user.create({ data: { email: "legacy@x.test", name: "Leg", status: "ACTIVE" } });
    const m = await prisma.workspaceMember.create({ data: { workspaceId: w.ws, userId: u.id, role: "ADMIN" } });
    expect((await listMembers(w.ws, { id: m.id }))[0]!.role?.slug).toBe("admin");
    await prisma.workspaceMember.delete({ where: { id: m.id } });
  });
});

describe("own role", () => {
  it("a non-owner can't change their own role, with a code", async () => {
    const bob = (await listMembers(w.ws)).find((m) => m.name === "Bob")!;
    await expect(changeMemberRole(w.ws, bob.userId, bob.id, w.roles.member!)).rejects.toMatchObject({ status: 403, extra: { code: "member.selfRole" } });
    await expect(changeMemberRole(w.ws, bob.userId, bob.id, w.roles.owner!)).rejects.toMatchObject({ status: 403, extra: { code: "member.selfRole" } });
  });

  it("an owner may step down to a lower role, and only that", async () => {
    const s = await settingsWorkspace("w-step-down");
    const { member: dee } = await addMember(s.ws, s.roles, "dee@step.test", "owner", "Dee");
    await expect(changeMemberRole(s.ws, dee.userId, dee.id, s.roles.owner!)).rejects.toMatchObject({ status: 403, extra: { code: "member.selfRole" } });
    await changeMemberRole(s.ws, dee.userId, dee.id, s.roles.admin!);
    expect((await listMembers(s.ws, { id: dee.id }))[0]!.role?.slug).toBe("admin");
    // Now an Admin: no further change to their own role.
    await expect(changeMemberRole(s.ws, dee.userId, dee.id, s.roles.member!)).rejects.toMatchObject({ status: 403, extra: { code: "member.selfRole" } });
  });

  it("the last owner can't step down", async () => {
    const s = await settingsWorkspace("w-last-owner");
    const { member: eve } = await addMember(s.ws, s.roles, "eve@last.test", "owner", "Eve");
    // Eve is the only Owner and not the primary owner (the primary-owner guard would answer first otherwise).
    await prisma.workspace.update({ where: { id: s.ws }, data: { ownerUserId: null } });
    await prisma.workspaceMember.updateMany({ where: { workspaceId: s.ws, userId: s.owner.id }, data: { roleId: s.roles.admin! } });
    await expect(changeMemberRole(s.ws, eve.userId, eve.id, s.roles.admin!)).rejects.toMatchObject({ status: 409, message: "A workspace needs at least one owner" });
    expect((await listMembers(s.ws, { id: eve.id }))[0]!.role?.slug).toBe("owner");
  });

  it("someone else's change still works", async () => {
    const amy = (await listMembers(w.ws)).find((m) => m.name === "amy")!;
    const bob = (await listMembers(w.ws)).find((m) => m.name === "Bob")!;
    await changeMemberRole(w.ws, bob.userId, amy.id, w.roles.admin!);
    expect((await listMembers(w.ws, { id: amy.id }))[0]!.role?.slug).toBe("admin");
  });

  it("leaving is unchanged: an owner can still remove another owner, a legacy OWNER row counts as an owner", async () => {
    const u = await prisma.user.create({ data: { email: "legacy-owner@x.test", status: "ACTIVE" } });
    await prisma.workspaceMember.create({ data: { workspaceId: w.ws, userId: u.id, role: "OWNER" } });
    const carl = (await listMembers(w.ws)).find((m) => m.name === "Carl")!;
    await removeMember(w.ws, w.owner.id, carl.id);
    expect((await listMembers(w.ws)).some((m) => m.name === "Carl")).toBe(false);
  });
});

describe("PATCH member", () => {
  it("answers with the one changed row", async () => {
    const zed = (await listMembers(w.ws)).find((m) => m.name === "Zed")!;
    who.userId = w.owner.id;
    const res = await patchMember(
      new Request("http://localhost/x", { method: "PATCH", headers: { "X-Workspace-Id": w.ws, "content-type": "application/json" }, body: JSON.stringify({ roleId: w.roles.admin }) }),
      { params: Promise.resolve({ workspaceId: w.ws, memberId: zed.id }) },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.member).toMatchObject({ id: zed.id, role: { slug: "admin" } });
  });

  it("refusing your own change answers 403 with the code", async () => {
    const olive = (await listMembers(w.ws)).find((m) => m.isPrimaryOwner)!;
    const bob = (await listMembers(w.ws)).find((m) => m.name === "Bob")!;
    who.userId = bob.userId;
    const res = await patchMember(
      new Request("http://localhost/x", { method: "PATCH", headers: { "X-Workspace-Id": w.ws, "content-type": "application/json" }, body: JSON.stringify({ roleId: w.roles.member }) }),
      { params: Promise.resolve({ workspaceId: w.ws, memberId: bob.id }) },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "member.selfRole" });
    expect(olive).toBeTruthy();
  });
});

describe("last active", () => {
  it("a workspace request records it for that workspace only, and not again within the hour", async () => {
    const { GET: membersGet } = await import("@/app/api/v1/workspaces/[workspaceId]/members/route");
    const other = await settingsWorkspace("w-members-other");
    // The same person in a second workspace.
    const olive = await prisma.workspaceMember.findFirstOrThrow({ where: { workspaceId: w.ws, userId: w.owner.id } });
    await prisma.workspaceMember.create({ data: { workspaceId: other.ws, userId: w.owner.id, roleId: other.roles.member! } });
    who.userId = w.owner.id;
    const call = () => membersGet(new Request("http://localhost/x", { headers: { "X-Workspace-Id": w.ws } }), { params: Promise.resolve({ workspaceId: w.ws }) });
    expect((await call()).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    const first = (await prisma.workspaceMember.findUniqueOrThrow({ where: { id: olive.id } })).lastActiveAt;
    expect(first).not.toBeNull();
    expect((await prisma.workspaceMember.findFirstOrThrow({ where: { workspaceId: other.ws, userId: w.owner.id } })).lastActiveAt).toBeNull();
    await call();
    await new Promise((r) => setTimeout(r, 200));
    expect((await prisma.workspaceMember.findUniqueOrThrow({ where: { id: olive.id } })).lastActiveAt).toEqual(first);
    const [row] = await listMembers(w.ws, { id: olive.id });
    expect(row!.lastActiveAt).toBe(first!.toISOString());
  });
});

describe("lastActiveSince", () => {
  it("is when the Last active migration was applied", async () => {
    const { lastActiveSince } = await import("@/server/services/workspace-admin");
    const since = await lastActiveSince();
    expect(since).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(Date.parse(since!)).toBeLessThanOrEqual(Date.now());
  });
});
