import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));

import { CLIENT_KEY } from "@/server/auth/permissions.catalog";
import { prisma } from "@/server/db/prisma";
import { acceptInvitation, createInvitation, resendInvitation } from "@/server/services/accounts";
import { addMember, invitationRow, settingsWorkspace } from "./settings-helpers";

/** Who may invite someone into a role that owns the workspace: holders of workspace.manage, whatever their role's name. */
let w: Awaited<ReturnType<typeof settingsWorkspace>>;
const actors: Record<string, string> = {};
let coOwnerRole = ""; // a custom workspace role holding workspace.manage
const refused = { status: 409, message: "Only someone who manages the workspace can invite people into this role" };

beforeAll(async () => {
  process.env.SMTP_HOST = "";
  w = await settingsWorkspace("w-invite-owner");
  const custom = (slug: string, permissions: string[]) => prisma.role.create({ data: { workspaceId: w.ws, slug, name: slug, scope: "WORKSPACE", permissions } });
  coOwnerRole = (await custom("co-owner", ["workspace.manage", "invitations.manage"])).id;
  const inviterRole = (await custom("inviter", ["invitations.manage", "members.read", "members.manage", "roles.manage", "brand.read"])).id;
  const roles = { ...w.roles, "co-owner": coOwnerRole, inviter: inviterRole };
  actors.owner = w.owner.id;
  for (const slug of ["admin", "co-owner", "inviter", "member"]) actors[slug] = (await addMember(w.ws, roles, `${slug}@invite-owner.test`, slug)).user.id;
});

let n = 0;
const invite = (by: string, roleId: string, brandId?: string) =>
  createInvitation({ workspaceId: w.ws, brandId, email: `new${++n}@x.test`, roleId, invitedByUserId: actors[by]! });

describe("inviting an owner", () => {
  it.each(["owner", "co-owner"])("%s (holds workspace.manage) invites into Owner and into a custom role that holds the key", async (by) => {
    expect((await invite(by, w.roles.owner!)).invitation.roleId).toBe(w.roles.owner);
    expect((await invite(by, coOwnerRole)).invitation.roleId).toBe(coOwnerRole);
  });

  it.each(["admin", "inviter", "member"])("%s (doesn't hold it) is refused for both, and no invitation is written", async (by) => {
    const before = await prisma.invitation.count({ where: { workspaceId: w.ws } });
    await expect(invite(by, w.roles.owner!)).rejects.toMatchObject(refused);
    await expect(invite(by, coOwnerRole)).rejects.toMatchObject(refused);
    expect(await prisma.invitation.count({ where: { workspaceId: w.ws } })).toBe(before);
  });

  it("someone who isn't in the workspace is refused, even an owner of another one", async () => {
    const other = await settingsWorkspace("w-invite-owner-other");
    await expect(createInvitation({ workspaceId: w.ws, email: "out@x.test", roleId: w.roles.owner!, invitedByUserId: other.owner.id })).rejects.toMatchObject(refused);
  });

  it("sending one again is judged by who sends it, and a refusal leaves the invitation open", async () => {
    const { row } = await invitationRow(w.ws, w.roles.owner!, "again@x.test", w.owner.id);
    const resend = (by: string, invitationId: string) => resendInvitation({ workspaceId: w.ws, invitationId, actorUserId: actors[by]! });
    await expect(resend("admin", row.id)).rejects.toMatchObject(refused);
    await expect(resend("inviter", row.id)).rejects.toMatchObject(refused);
    expect((await prisma.invitation.findUniqueOrThrow({ where: { id: row.id } })).revokedAt).toBeNull();
    expect((await resend("co-owner", row.id)).invitation.invitedByUserId).toBe(actors["co-owner"]);
  });

  it("accepting agrees: it works while the inviter holds the key, and stops when they lose it", async () => {
    const accept = async (email: string) => {
      const user = await prisma.user.create({ data: { email, status: "ACTIVE" } });
      const res = await createInvitation({ workspaceId: w.ws, email, roleId: w.roles.owner!, invitedByUserId: actors["co-owner"]! });
      return { user, run: () => acceptInvitation({ token: res.inviteUrl.split("/invite/")[1]!, signedInUserId: user.id }) };
    };
    const first = await accept("second-owner@x.test");
    const second = await accept("too-late@x.test");
    await first.run();
    expect((await prisma.workspaceMember.findFirstOrThrow({ where: { workspaceId: w.ws, userId: first.user.id } })).roleId).toBe(w.roles.owner);

    await prisma.role.update({ where: { id: coOwnerRole }, data: { permissions: ["invitations.manage"] } });
    try {
      await expect(second.run()).rejects.toMatchObject({ status: 409 });
      expect(await prisma.workspaceMember.count({ where: { workspaceId: w.ws, userId: second.user.id } })).toBe(0);
    } finally {
      await prisma.role.update({ where: { id: coOwnerRole }, data: { permissions: ["workspace.manage", "invitations.manage"] } });
    }
  });

  it("other roles are judged as before: an Admin invites an Admin and a client; a weaker inviter can't give what they lack", async () => {
    await invite("admin", w.roles.admin!);
    const client = await prisma.role.findUniqueOrThrow({ where: { id: w.roles["client-reviewer"]! } });
    expect(client.permissions).toContain(CLIENT_KEY);
    await invite("admin", client.id, w.brandId);
    await invite("inviter", w.roles.member!);
    await expect(invite("inviter", w.roles.admin!)).rejects.toMatchObject({ status: 403 });
  });
});
