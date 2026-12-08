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
  it("no one changes their own role, owners included, with a code", async () => {
    const carl = (await listMembers(w.ws)).find((m) => m.name === "Carl")!;
    await expect(changeMemberRole(w.ws, carl.userId, carl.id, w.roles.admin!)).rejects.toMatchObject({ status: 403, extra: { code: "member.selfRole" } });
    const bob = (await listMembers(w.ws)).find((m) => m.name === "Bob")!;
    await expect(changeMemberRole(w.ws, bob.userId, bob.id, w.roles.member!)).rejects.toMatchObject({ status: 403, extra: { code: "member.selfRole" } });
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
