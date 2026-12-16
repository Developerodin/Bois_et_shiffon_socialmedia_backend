import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));

import type { PermissionKey } from "@/server/auth/permissions.catalog";
import { prisma } from "@/server/db/prisma";
import { acceptInvitation } from "@/server/services/accounts";
import { provisionGoogleUser } from "@/server/services/google-signup";
import { changeMemberRole, removeMember, transferPrimaryOwnership, updateRole } from "@/server/services/workspace-admin";
import { addMember, invitationRow, settingsWorkspace } from "./settings-helpers";

beforeAll(() => {
  process.env.SMTP_HOST = "";
});

/** A workspace with a custom "co-owner" role: it holds workspace.manage but isn't the built-in Owner. */
async function workspace(slug: string) {
  const w = await settingsWorkspace(slug);
  const co = await prisma.role.create({
    data: { workspaceId: w.ws, slug: "co-owner", name: "Co-owner", scope: "WORKSPACE", permissions: ["workspace.manage", "members.manage", "roles.read", "roles.manage", "invitations.manage"] },
  });
  const roles: Record<string, string> = { ...w.roles, "co-owner": co.id };
  let n = 0;
  const add = (role: string) => addMember(w.ws, roles, `${role}${++n}@${slug}.test`, role);
  const roleOf = async (userId: string) => (await prisma.workspaceMember.findFirst({ where: { workspaceId: w.ws, userId }, include: { roleRef: true } }))?.roleRef?.slug ?? null;
  return { ...w, roles, add, roleOf };
}
const refused = { status: 409 };
const open = (id: string) => prisma.invitation.findUniqueOrThrow({ where: { id } }).then((i) => !i.acceptedAt && !i.revokedAt);

describe("a co-owner and the Owner role", () => {
  it("makes a member Owner, makes an Owner something else and removes an Owner", async () => {
    const w = await workspace("w-co-can");
    const co = await w.add("co-owner");
    const m = await w.add("member");
    await changeMemberRole(w.ws, co.user.id, m.member.id, w.roles.owner!);
    expect(await w.roleOf(m.user.id)).toBe("owner");
    await changeMemberRole(w.ws, co.user.id, m.member.id, w.roles.member!);
    expect(await w.roleOf(m.user.id)).toBe("member");
    const o = await w.add("owner");
    await removeMember(w.ws, co.user.id, o.member.id);
    expect(await w.roleOf(o.user.id)).toBeNull();
  });

  it("can't touch the primary owner, and can't make themselves Owner", async () => {
    const w = await workspace("w-co-primary");
    const co = await w.add("co-owner");
    await w.add("owner");
    const primary = await prisma.workspaceMember.findFirstOrThrow({ where: { workspaceId: w.ws, userId: w.owner.id } });
    await expect(changeMemberRole(w.ws, co.user.id, primary.id, w.roles.member!)).rejects.toMatchObject(refused);
    await expect(removeMember(w.ws, co.user.id, primary.id)).rejects.toMatchObject(refused);
    await expect(changeMemberRole(w.ws, co.user.id, co.member.id, w.roles.owner!)).rejects.toMatchObject({ status: 403, extra: { code: "member.selfRole" } });
    expect(await w.roleOf(w.owner.id)).toBe("owner");
  });

  it("can't demote or remove the last Owner: only built-in Owners count", async () => {
    const w = await workspace("w-co-last");
    const co = await w.add("co-owner");
    // No primary owner on record, so the last-owner guard is the one that answers.
    await prisma.workspace.update({ where: { id: w.ws }, data: { ownerUserId: null } });
    const last = await prisma.workspaceMember.findFirstOrThrow({ where: { workspaceId: w.ws, userId: w.owner.id } });
    const sentence = { status: 409, message: "A workspace needs at least one owner" };
    await expect(changeMemberRole(w.ws, co.user.id, last.id, w.roles["co-owner"]!)).rejects.toMatchObject(sentence);
    await expect(removeMember(w.ws, co.user.id, last.id)).rejects.toMatchObject(sentence);
  });
});

describe("an Admin and a co-owner", () => {
  it("can't demote, remove or make one; a plain member stays theirs to manage", async () => {
    const w = await workspace("w-admin-co");
    const admin = await w.add("admin");
    const co = await w.add("co-owner");
    const m = await w.add("member");
    await expect(changeMemberRole(w.ws, admin.user.id, co.member.id, w.roles.member!)).rejects.toMatchObject(refused);
    await expect(removeMember(w.ws, admin.user.id, co.member.id)).rejects.toMatchObject(refused);
    await expect(changeMemberRole(w.ws, admin.user.id, m.member.id, w.roles["co-owner"]!)).rejects.toMatchObject(refused);
    expect(await w.roleOf(co.user.id)).toBe("co-owner");
    await changeMemberRole(w.ws, admin.user.id, m.member.id, w.roles.admin!);
    await removeMember(w.ws, admin.user.id, m.member.id);
    expect(await w.roleOf(m.user.id)).toBeNull();
  });

  it("can't take workspace.manage off a role, but edits the rest of it; a co-owner can take it off", async () => {
    const w = await workspace("w-admin-role");
    const admin = await w.add("admin");
    const role = w.roles["co-owner"]!;
    await expect(updateRole(w.ws, admin.user.id, role, { permissions: ["members.manage"] })).rejects.toMatchObject(refused);
    expect((await prisma.role.findUniqueOrThrow({ where: { id: role } })).permissions).toContain("workspace.manage");
    expect((await updateRole(w.ws, admin.user.id, role, { description: "Runs it with us", permissions: ["workspace.manage", "members.manage"] })).permissions).toEqual(["workspace.manage", "members.manage"]);
    const co = await w.add("co-owner");
    expect((await updateRole(w.ws, co.user.id, role, { permissions: ["members.manage"] })).permissions).toEqual(["members.manage"]);
  });
});

describe("two at once", () => {
  it("two Owners removing each other: one goes, one stays", async () => {
    const w = await workspace("w-two-owners");
    for (let round = 0; round < 4; round++) {
      const a = await w.add("owner");
      const b = await w.add("owner");
      const res = await Promise.allSettled([removeMember(w.ws, a.user.id, b.member.id), removeMember(w.ws, b.user.id, a.member.id)]);
      expect(res.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect([await w.roleOf(a.user.id), await w.roleOf(b.user.id)].filter(Boolean)).toEqual(["owner"]);
    }
  });

  it("the last two Owners removed at once by a co-owner: one stays", async () => {
    const w = await workspace("w-two-last");
    const co = await w.add("co-owner");
    const second = await w.add("owner");
    await prisma.workspace.update({ where: { id: w.ws }, data: { ownerUserId: null } });
    const first = await prisma.workspaceMember.findFirstOrThrow({ where: { workspaceId: w.ws, userId: w.owner.id } });
    const res = await Promise.allSettled([removeMember(w.ws, co.user.id, first.id), removeMember(w.ws, co.user.id, second.member.id)]);
    expect(res.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await prisma.workspaceMember.count({ where: { workspaceId: w.ws, roleId: w.roles.owner } })).toBe(1);
  });

  it("someone removed while their own request waited can't finish it", async () => {
    const w = await workspace("w-two-admins");
    for (let round = 0; round < 4; round++) {
      const a = await w.add("admin");
      const b = await w.add("admin");
      const res = await Promise.allSettled([removeMember(w.ws, a.user.id, b.member.id), removeMember(w.ws, b.user.id, a.member.id)]);
      expect(res.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    }
  });
});

describe("old invitations", () => {
  it("removing a member closes their open invitations here, whatever case their email is in, and no one else's", async () => {
    const w = await workspace("w-old-remove");
    const other = await workspace("w-old-remove-2");
    const user = await prisma.user.create({ data: { email: "Mixed.Case@old.test", status: "ACTIVE" } });
    const member = await prisma.workspaceMember.create({ data: { workspaceId: w.ws, userId: user.id, roleId: w.roles.member! } });
    const mail = "mixed.case@old.test";
    const asOwner = await invitationRow(w.ws, w.roles.owner!, mail, w.owner.id);
    const project = await invitationRow(w.ws, w.roles["project-admin"]!, mail, w.owner.id, { brandId: w.brandId });
    const expired = await invitationRow(w.ws, w.roles.member!, mail, w.owner.id, { expiresAt: new Date(Date.now() - 1000) });
    const someoneElse = await invitationRow(w.ws, w.roles.member!, "someone@old.test", w.owner.id);
    const elsewhere = await invitationRow(other.ws, other.roles.member!, mail, other.owner.id);
    await removeMember(w.ws, w.owner.id, member.id);
    expect(await open(asOwner.row.id)).toBe(false);
    expect(await open(project.row.id)).toBe(false);
    // An expired one stays listed as Expired.
    expect((await prisma.invitation.findUniqueOrThrow({ where: { id: expired.row.id } })).revokedAt).toBeNull();
    expect(await open(someoneElse.row.id)).toBe(true);
    expect(await open(elsewhere.row.id)).toBe(true);
    for (const { token } of [asOwner, project]) await expect(acceptInvitation({ token, signedInUserId: user.id })).rejects.toMatchObject({ status: 404 });
    expect(await w.roleOf(user.id)).toBeNull();
  });

  it("changing a member's role closes them too; saving the role they have doesn't", async () => {
    const w = await workspace("w-old-demote");
    const x = await w.add("admin");
    const { row, token } = await invitationRow(w.ws, w.roles.owner!, x.user.email, w.owner.id);
    await changeMemberRole(w.ws, w.owner.id, x.member.id, w.roles.admin!);
    expect(await open(row.id)).toBe(true);
    await changeMemberRole(w.ws, w.owner.id, x.member.id, w.roles.member!);
    expect(await open(row.id)).toBe(false);
    await expect(acceptInvitation({ token, signedInUserId: x.user.id })).rejects.toMatchObject({ status: 404 });
    expect(await w.roleOf(x.user.id)).toBe("member");
  });

  it("a workspace invitation never changes a member's role, up or down, and stays open", async () => {
    const w = await workspace("w-old-member");
    const x = await w.add("member");
    const up = await invitationRow(w.ws, w.roles.owner!, x.user.email, w.owner.id);
    await expect(acceptInvitation({ token: up.token, signedInUserId: x.user.id })).rejects.toMatchObject({ status: 409, extra: { code: "invitation.alreadyMember" } });
    expect(await w.roleOf(x.user.id)).toBe("member");
    expect(await open(up.row.id)).toBe(true);
    // The primary owner opening an old Member invitation stays Owner.
    await transferPrimaryOwnership(w.ws, w.owner.id, x.member.id);
    const down = await invitationRow(w.ws, w.roles.member!, x.user.email, w.owner.id);
    await expect(acceptInvitation({ token: down.token, signedInUserId: x.user.id })).rejects.toMatchObject({ status: 409 });
    expect(await w.roleOf(x.user.id)).toBe("owner");
  });

  it("a project invitation for a member still works, and never replaces the project role they have", async () => {
    const w = await workspace("w-old-project");
    const x = await w.add("member");
    const first = await invitationRow(w.ws, w.roles.viewer!, x.user.email, w.owner.id, { brandId: w.brandId });
    expect(await acceptInvitation({ token: first.token, signedInUserId: x.user.id })).toMatchObject({ brandId: w.brandId });
    const grant = () => prisma.brandMember.findFirstOrThrow({ where: { brandId: w.brandId, userId: x.user.id } });
    expect((await grant()).roleId).toBe(w.roles.viewer);
    const old = await invitationRow(w.ws, w.roles["project-admin"]!, x.user.email, w.owner.id, { brandId: w.brandId });
    await acceptInvitation({ token: old.token, signedInUserId: x.user.id });
    expect((await grant()).roleId).toBe(w.roles.viewer);
    expect(await w.roleOf(x.user.id)).toBe("member");
  });
});

describe("accepting while the inviter loses the right", () => {
  /** Holds the workspace lock, starts `run` (which then waits for it), changes the inviter, lets go. */
  async function during<T>(ws: string, change: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<unknown>, run: () => Promise<T>) {
    let waiting!: Promise<PromiseSettledResult<T>[]>;
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "Workspace" WHERE "id" = ${ws} FOR UPDATE`;
        waiting = Promise.allSettled([run()]);
        await new Promise((r) => setTimeout(r, 700));
        await change(tx);
      },
      { timeout: 10_000 },
    );
    return (await waiting)[0]!;
  }

  it("the link is refused, and Google sign-up leaves the invitation", async () => {
    const w = await workspace("w-gap");
    const inviter = await w.add("owner");
    const demote = (tx: { workspaceMember: typeof prisma.workspaceMember }) => tx.workspaceMember.update({ where: { id: inviter.member.id }, data: { roleId: w.roles.member! } });
    const user = await prisma.user.create({ data: { email: "gap@gap.test", status: "ACTIVE" } });
    const a = await invitationRow(w.ws, w.roles.owner!, "gap@gap.test", inviter.user.id);
    expect(await during(w.ws, demote as never, () => acceptInvitation({ token: a.token, signedInUserId: user.id }))).toMatchObject({ status: "rejected", reason: { status: 409 } });
    expect(await w.roleOf(user.id)).toBeNull();

    await prisma.workspaceMember.update({ where: { id: inviter.member.id }, data: { roleId: w.roles.owner! } });
    const g = await prisma.user.create({ data: { email: "gap-google@gap.test", status: "ACTIVE" } });
    const b = await invitationRow(w.ws, w.roles.owner!, g.email, inviter.user.id);
    expect(await during(w.ws, demote as never, () => provisionGoogleUser(g))).toMatchObject({ status: "fulfilled", value: { joined: 0 } });
    expect(await w.roleOf(g.id)).toBeNull();
    expect(await open(b.row.id)).toBe(true);
  });
});

describe("Google sign-up", () => {
  it("with a project and a workspace invitation, the workspace role is the invited one, whichever came first", async () => {
    const w = await workspace("w-google");
    const g = await prisma.user.create({ data: { email: "both@google.test", status: "ACTIVE" } });
    await invitationRow(w.ws, w.roles.creator!, g.email, w.owner.id, { brandId: w.brandId });
    await invitationRow(w.ws, w.roles.admin!, g.email, w.owner.id);
    expect((await provisionGoogleUser(g)).joined).toBe(2);
    expect(await w.roleOf(g.id)).toBe("admin");
    expect((await prisma.brandMember.findFirstOrThrow({ where: { brandId: w.brandId, userId: g.id } })).roleId).toBe(w.roles.creator);
  });

  it("never changes the role of someone who is already a member", async () => {
    const w = await workspace("w-google-member");
    const x = await w.add("member");
    const { row } = await invitationRow(w.ws, w.roles.owner!, x.user.email, w.owner.id);
    expect((await provisionGoogleUser(x.user)).joined).toBe(0);
    expect(await w.roleOf(x.user.id)).toBe("member");
    expect(await open(row.id)).toBe(true);
  });
});

describe("a role save and a key removed meanwhile", () => {
  it("is refused as stale without expectedUpdatedAt too, and the key stays off", async () => {
    const w = await workspace("w-role-race");
    const admin = await w.add("admin");
    const role = w.roles["co-owner"]!;
    const keys = (await prisma.role.findUniqueOrThrow({ where: { id: role } })).permissions as PermissionKey[];
    // The Owner's save lands between the Admin's read of the role and their write.
    const read = prisma.role.findFirst.bind(prisma.role);
    const spy = vi.spyOn(prisma.role, "findFirst").mockImplementationOnce((async (args: never) => {
      const found = await read(args);
      await prisma.role.update({ where: { id: role }, data: { permissions: ["members.manage"] } });
      return found;
    }) as never);
    try {
      await expect(updateRole(w.ws, admin.user.id, role, { permissions: keys })).rejects.toMatchObject({ status: 409, extra: { code: "role.stale" } });
    } finally {
      spy.mockRestore();
    }
    expect((await prisma.role.findUniqueOrThrow({ where: { id: role } })).permissions).toEqual(["members.manage"]);
  });
});
