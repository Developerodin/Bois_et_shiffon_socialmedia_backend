import { Prisma } from "@prisma/client";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => null), issueMobileToken: vi.fn(async () => "token") }));
vi.mock("next/headers", () => ({ cookies: async () => ({ set: vi.fn(), delete: vi.fn() }) }));

import { GET as permissionsRoute } from "@/app/api/v1/permissions/route";
import { brandAccess } from "@/server/auth/access";
import { requestUserId } from "@/server/auth/request-user";
import { CLIENT_KEY, SYSTEM_ROLES, type PermissionKey } from "@/server/auth/permissions.catalog";
import { hasOtherApprover } from "@/server/auth/permissions";
import { prisma } from "@/server/db/prisma";
import { acceptInvitation, previewInvitation } from "@/server/services/accounts";
import { addToProject, changeProjectRole, listProjectPeople, removeFromProject } from "@/server/services/project-members";
import { createRole, listRoles, updateRole } from "@/server/services/workspace-admin";
import { clientMemberSql, isClientOn } from "@/server/tasks/access";
import { addMember, settingsWorkspace } from "./settings-helpers";

/**
 * content.approveAsClient (plan F8): the key, not the role's name, makes a project grant a client grant; the built-in
 * Client reviewer still counts by its slug while a row may lack the key. Nobody holds the key themselves, so the
 * "do you hold what you give" rules leave it out.
 */
let w: Awaited<ReturnType<typeof settingsWorkspace>>;
let admin = "";
let projectAdmin = ""; // workspace Member with the built-in Project admin grant
let rolesEditor = ""; // a workspace role with roles.manage and every project key, not workspace.manage
let scope: { workspaceId: string; brandId: string };

const clientPerms = SYSTEM_ROLES.find((r) => r.slug === "client-reviewer")!.permissions;
const projectAdminPerms = SYSTEM_ROLES.find((r) => r.slug === "project-admin")!.permissions;

beforeAll(async () => {
  // The rollout switch is on for this file; "the rollout switch" below turns it off.
  process.env.CLIENT_ROLES_ENABLED = "true";
  w = await settingsWorkspace("w-clientkey");
  scope = { workspaceId: w.ws, brandId: w.brandId };
  admin = (await addMember(w.ws, w.roles, "admin@ck.test", "admin")).user.id;
  projectAdmin = (await addMember(w.ws, w.roles, "pa@ck.test", "member")).user.id;
  await prisma.brandMember.create({ data: { ...scope, userId: projectAdmin, roleId: w.roles["project-admin"]! } });
  const editorRole = await prisma.role.create({ data: { workspaceId: w.ws, slug: "roles-editor", name: "Roles editor", scope: "WORKSPACE", permissions: ["roles.read", "roles.manage", ...projectAdminPerms] } });
  rolesEditor = (await prisma.user.create({ data: { email: "editor@ck.test", status: "ACTIVE" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: w.ws, userId: rolesEditor, roleId: editorRole.id } });
});

let n = 0;
const member = async () => (await addMember(w.ws, w.roles, `m${++n}@ck.test`, "member")).user;
const grant = async (userId: string, roleId: string) => (await prisma.brandMember.create({ data: { ...scope, userId, roleId } })).id;
const customRole = (permissions: PermissionKey[], scope: "PROJECT" | "WORKSPACE" = "PROJECT") =>
  createRole(w.ws, w.owner.id, { name: `Role ${++n}`, scope, permissions });
const isClientSql = async (userId: string) =>
  (await prisma.$queryRaw<{ c: boolean }[]>(Prisma.sql`SELECT ${clientMemberSql(Prisma.sql`${userId}`, Prisma.sql`${w.brandId}`, Prisma.sql`${w.ws}`)} AS c`))[0]!.c;
/** Every reading of "is this person a client here": brandAccess, the task query, its SQL twin and the people list. */
async function clientEverywhere(userId: string) {
  const people = await listProjectPeople(w.ws, w.brandId);
  return [
    (await brandAccess(w.ws, w.brandId, userId)).clientReviewer,
    await isClientOn(prisma, scope, userId),
    await isClientSql(userId),
    people.people.find((p) => p.userId === userId)!.client,
  ];
}

describe("who is a client", () => {
  it("a custom project role holding the key makes its member a client, and their approval is not the team's", async () => {
    const role = await customRole(["brand.read", "content.approve", "tasks.read", CLIENT_KEY]);
    const user = await member();
    await grant(user.id, role.id);
    expect(await clientEverywhere(user.id)).toEqual([true, true, true, true]);
    // The only other holder of content.approve on the project is a client: nobody else approves as staff.
    const lone = await settingsWorkspace("w-clientkey-lone");
    const loneRole = await createRole(lone.ws, lone.owner.id, { name: "Their client", scope: "PROJECT", permissions: ["brand.read", "content.approve", CLIENT_KEY] });
    const loneClient = (await addMember(lone.ws, lone.roles, "c@lone.test", "member")).user.id;
    await prisma.brandMember.create({ data: { workspaceId: lone.ws, brandId: lone.brandId, userId: loneClient, roleId: loneRole.id } });
    expect(await hasOtherApprover(lone.ws, lone.brandId, lone.owner.id)).toBe(false);
  });

  it("the same role without the key is staff", async () => {
    const role = await customRole(["brand.read", "content.approve", "tasks.read"]);
    const user = await member();
    await grant(user.id, role.id);
    expect(await clientEverywhere(user.id)).toEqual([false, false, false, false]);
  });

  it("the built-in Client reviewer is a client with the key, and still without it (the slug fallback)", async () => {
    const withKey = await member();
    await grant(withKey.id, w.roles["client-reviewer"]!);
    expect(await clientEverywhere(withKey.id)).toEqual([true, true, true, true]);
    // A row the migration hasn't reached yet.
    const old = await settingsWorkspace("w-clientkey-old");
    await prisma.role.update({ where: { id: old.roles["client-reviewer"]! }, data: { permissions: clientPerms.filter((k) => k !== CLIENT_KEY) } });
    const user = (await addMember(old.ws, old.roles, "c@old.test", "member")).user.id;
    await prisma.brandMember.create({ data: { workspaceId: old.ws, brandId: old.brandId, userId: user, roleId: old.roles["client-reviewer"]! } });
    expect((await brandAccess(old.ws, old.brandId, user)).clientReviewer).toBe(true);
    expect(await isClientOn(prisma, { workspaceId: old.ws, brandId: old.brandId }, user)).toBe(true);
  });

  it("a custom role that only uses the built-in's slug is not a client role", async () => {
    const other = await settingsWorkspace("w-clientkey-slug");
    await prisma.role.delete({ where: { id: other.roles["client-reviewer"]! } });
    const fake = await prisma.role.create({ data: { workspaceId: other.ws, slug: "client-reviewer", name: "Client reviewer", scope: "PROJECT", permissions: ["brand.read", "content.approve"] } });
    const user = (await addMember(other.ws, other.roles, "c@slug.test", "member")).user.id;
    await prisma.brandMember.create({ data: { workspaceId: other.ws, brandId: other.brandId, userId: user, roleId: fake.id } });
    expect((await brandAccess(other.ws, other.brandId, user)).clientReviewer).toBe(false);
  });

  it("a Project admin, an Admin and an Owner are never clients: none of them holds the key", async () => {
    expect((await brandAccess(w.ws, w.brandId, projectAdmin)).clientReviewer).toBe(false);
    expect(await isClientOn(prisma, scope, projectAdmin)).toBe(false);
    expect(await isClientSql(projectAdmin)).toBe(false);
    for (const id of [projectAdmin, admin, w.owner.id]) expect((await brandAccess(w.ws, w.brandId, id)).perms.has(CLIENT_KEY)).toBe(false);
    // Someone whose workspace role approves content approves as staff, even with a client grant.
    const approverWs = await prisma.role.create({ data: { workspaceId: w.ws, slug: "ws-approver", name: "WS approver", scope: "WORKSPACE", permissions: ["brand.read", "content.approve"] } });
    const staff = (await prisma.user.create({ data: { email: "staff@ck.test", status: "ACTIVE" } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: w.ws, userId: staff, roleId: approverWs.id } });
    await grant(staff, w.roles["client-reviewer"]!);
    expect((await brandAccess(w.ws, w.brandId, staff)).clientReviewer).toBe(false);
    expect(await isClientSql(staff)).toBe(false);
  });
});

describe.each([
  ["an Admin", () => admin],
  ["a Project admin", () => projectAdmin],
])("%s manages Client reviewers without holding the key", (_name, actor) => {
  const client = () => w.roles["client-reviewer"]!;

  it("adds a workspace member as Client reviewer", async () => {
    const user = await member();
    expect(await addToProject({ ...scope, actorUserId: actor(), email: user.email, roleId: client() })).toEqual({ invited: false });
    expect((await brandAccess(w.ws, w.brandId, user.id)).clientReviewer).toBe(true);
  });

  it("invites a new person as Client reviewer, and the invitation is accepted", async () => {
    const email = `new${++n}@ck.test`;
    const res = await addToProject({ ...scope, actorUserId: actor(), email, roleId: client() });
    expect(res.invited).toBe(true);
    const token = (res as { inviteUrl: string }).inviteUrl.split("/invite/")[1]!;
    // The accept path asks again whether the inviter could still give the role (inviterCanStillGive).
    expect((await previewInvitation(token)).roleName).toBe("Client reviewer");
    // An existing account accepts while signed in as itself.
    const user = await prisma.user.create({ data: { email, status: "ACTIVE" } });
    await acceptInvitation({ token, signedInUserId: user.id });
    expect((await brandAccess(w.ws, w.brandId, user.id)).clientReviewer).toBe(true);
  });

  it("changes someone to Client reviewer and back, and removes a Client reviewer", async () => {
    const user = await member();
    const grantId = await grant(user.id, w.roles.viewer!);
    await changeProjectRole({ ...scope, actorUserId: actor(), grantId, roleId: client() });
    expect((await brandAccess(w.ws, w.brandId, user.id)).clientReviewer).toBe(true);
    await changeProjectRole({ ...scope, actorUserId: actor(), grantId, roleId: w.roles.viewer! });
    await changeProjectRole({ ...scope, actorUserId: actor(), grantId, roleId: client() });
    await removeFromProject({ ...scope, actorUserId: actor(), grantId });
    expect(await prisma.brandMember.findUnique({ where: { id: grantId } })).toBeNull();
  });

  it("the same with a custom role holding the key", async () => {
    const role = await customRole(["brand.read", "content.approve", CLIENT_KEY]);
    const user = await member();
    await addToProject({ ...scope, actorUserId: actor(), email: user.email, roleId: role.id });
    const grantId = (await prisma.brandMember.findFirstOrThrow({ where: { brandId: w.brandId, userId: user.id } })).id;
    await removeFromProject({ ...scope, actorUserId: actor(), grantId });
  });
});

describe("the other give rules still hold beside the key", () => {
  it("a project lead still can't give a client role holding a key they lack", async () => {
    const leadRole = await customRole(["brand.read", "project.members.manage", "tasks.read"]);
    const lead = await member();
    await grant(lead.id, leadRole.id);
    const user = await member();
    // content.approve, analytics.read and content.download are not the lead's.
    await expect(addToProject({ ...scope, actorUserId: lead.id, email: user.email, roleId: w.roles["client-reviewer"]! })).rejects.toMatchObject({ status: 403 });
    const thin = await customRole(["brand.read", CLIENT_KEY]);
    expect(await addToProject({ ...scope, actorUserId: lead.id, email: user.email, roleId: thin.id })).toEqual({ invited: false });
  });

  it("holding only the client key more than someone is not outranking them", async () => {
    const leadRole = await customRole(["brand.read", "project.members.manage"]);
    const clientLeadRole = await customRole(["brand.read", "project.members.manage", CLIENT_KEY]);
    const actor = await member();
    await grant(actor.id, clientLeadRole.id);
    const peer = await member();
    const peerGrant = await grant(peer.id, leadRole.id);
    await expect(removeFromProject({ ...scope, actorUserId: actor.id, grantId: peerGrant })).rejects.toMatchObject({ status: 403, extra: { code: "project.peerRole" } });
  });
});

describe("tasks.all beside the key is refused on any role", () => {
  const refused = { status: 409, message: "A role that approves as the client can't see every task" };

  it("createRole with both", async () => {
    await expect(customRole(["brand.read", "tasks.read", "tasks.all", CLIENT_KEY])).rejects.toMatchObject(refused);
  });

  it("updateRole: tasks.all added to a role holding the key", async () => {
    const role = await customRole(["brand.read", "tasks.read", CLIENT_KEY]);
    await expect(updateRole(w.ws, w.owner.id, role.id, { permissions: ["brand.read", "tasks.read", CLIENT_KEY, "tasks.all"] })).rejects.toMatchObject(refused);
  });

  it("updateRole: the key added to a role holding tasks.all", async () => {
    const role = await customRole(["brand.read", "tasks.read", "tasks.all"]);
    await expect(updateRole(w.ws, w.owner.id, role.id, { permissions: ["brand.read", "tasks.read", "tasks.all", CLIENT_KEY] })).rejects.toMatchObject(refused);
    expect((await prisma.role.findUniqueOrThrow({ where: { id: role.id } })).permissions).not.toContain(CLIENT_KEY);
  });

  it("updateRole: both added in one save", async () => {
    const role = await customRole(["brand.read"]);
    await expect(updateRole(w.ws, w.owner.id, role.id, { permissions: ["brand.read", "tasks.all", CLIENT_KEY] })).rejects.toMatchObject(refused);
  });

  it("updateRole: swapping the key for tasks.all in one save is allowed (the result holds one of them)", async () => {
    const role = await customRole(["brand.read", "tasks.read", CLIENT_KEY]);
    const saved = await updateRole(w.ws, w.owner.id, role.id, { permissions: ["brand.read", "tasks.read", "tasks.all"] });
    expect(saved.permissions).toEqual(["brand.read", "tasks.read", "tasks.all"]);
  });

  it("the built-in Client reviewer: with the key (which a save can't drop), and on a row that lacks it", async () => {
    const id = w.roles["client-reviewer"]!;
    // The key isn't sent (its checkbox is hidden), the row keeps it, so tasks.all is refused.
    await expect(updateRole(w.ws, w.owner.id, id, { permissions: ["brand.read", "tasks.read", "tasks.all"] })).rejects.toMatchObject(refused);
    const old = await settingsWorkspace("w-clientkey-old2");
    await prisma.role.update({ where: { id: old.roles["client-reviewer"]! }, data: { permissions: ["brand.read", "tasks.read"] } });
    await expect(updateRole(old.ws, old.owner.id, old.roles["client-reviewer"]!, { permissions: ["brand.read", "tasks.read", "tasks.all"] })).rejects.toMatchObject(refused);
  });
});

describe("who may put the key on a role, and take it off", () => {
  it("anyone who can edit roles adds it to a custom role, on create and on update, with or without people on it", async () => {
    expect((await createRole(w.ws, rolesEditor, { name: "Editor's client", scope: "PROJECT", permissions: ["brand.read", CLIENT_KEY] })).permissions).toContain(CLIENT_KEY);
    expect((await createRole(w.ws, admin, { name: "Admin's client", scope: "PROJECT", permissions: ["brand.read", CLIENT_KEY] })).permissions).toContain(CLIENT_KEY);
    const role = await customRole(["brand.read", "content.approve"]);
    const holder = await member();
    await grant(holder.id, role.id);
    expect((await updateRole(w.ws, rolesEditor, role.id, { permissions: ["brand.read", "content.approve", CLIENT_KEY] })).permissions).toContain(CLIENT_KEY);
    expect((await brandAccess(w.ws, w.brandId, holder.id)).clientReviewer).toBe(true);
    // The other keys of the save are still theirs to give or not: the key opens nothing else.
    await expect(createRole(w.ws, rolesEditor, { name: "Too much", scope: "PROJECT", permissions: ["brand.read", CLIENT_KEY, "workspace.manage"] })).rejects.toMatchObject({ status: 409 });
    await expect(createRole(w.ws, rolesEditor, { name: "Both", scope: "PROJECT", permissions: ["brand.read", CLIENT_KEY, "tasks.all"] })).rejects.toMatchObject({ status: 409, message: "A role that approves as the client can't see every task" });
  });

  it("on a built-in role only an owner adds it", async () => {
    const approver = w.roles.approver!;
    const keys = (await prisma.role.findUniqueOrThrow({ where: { id: approver } })).permissions as PermissionKey[];
    for (const actor of [admin, rolesEditor]) {
      await expect(updateRole(w.ws, actor, approver, { permissions: [...keys, CLIENT_KEY] })).rejects.toMatchObject({ status: 409, message: "Only someone who manages the workspace can change a built-in role" });
    }
    expect((await updateRole(w.ws, w.owner.id, approver, { permissions: [...keys, CLIENT_KEY] })).permissions).toContain(CLIENT_KEY);
    await updateRole(w.ws, w.owner.id, approver, { permissions: keys });
  });

  it("adding it is refused while the role itself owns open tasks; done or given away, it is allowed", async () => {
    const role = await customRole(["brand.read", "tasks.read"]);
    const task = await prisma.task.create({ data: { ...scope, title: "The role's", ownerRoleId: role.id } });
    const add = () => updateRole(w.ws, rolesEditor, role.id, { permissions: ["brand.read", "tasks.read", CLIENT_KEY] });
    await expect(add()).rejects.toMatchObject({ status: 409, message: "This role owns open tasks. Give them to someone else before making it a client role.", extra: { code: "role.ownsOpenTasks" } });
    // Other changes to the role are not held up by its tasks.
    await updateRole(w.ws, rolesEditor, role.id, { permissions: ["brand.read", "tasks.read", "content.download"] });
    await prisma.task.update({ where: { id: task.id }, data: { status: "DONE" } });
    expect((await add()).permissions).toContain(CLIENT_KEY);
    // A role that already holds the key keeps it while it owns tasks: nothing is being added.
    await prisma.task.create({ data: { ...scope, title: "Later", ownerRoleId: role.id } });
    await updateRole(w.ws, rolesEditor, role.id, { permissions: ["brand.read", CLIENT_KEY] });
  });

  it("anyone who can edit roles removes it from a custom role, and keeps it while changing other keys", async () => {
    const role = await customRole(["brand.read", CLIENT_KEY]);
    // Kept: not a key being added, so no giving check.
    expect((await updateRole(w.ws, admin, role.id, { permissions: ["brand.read", "tasks.read", CLIENT_KEY] })).permissions).toContain(CLIENT_KEY);
    expect((await updateRole(w.ws, rolesEditor, role.id, { permissions: ["brand.read", "tasks.read"] })).permissions).toEqual(["brand.read", "tasks.read"]);
  });

  it("the key may sit on a workspace role, where it makes nobody a client", async () => {
    const role = await customRole(["brand.read", "content.approve", CLIENT_KEY], "WORKSPACE");
    const user = (await prisma.user.create({ data: { email: "wsclient@ck.test", status: "ACTIVE" } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: w.ws, userId: user, roleId: role.id } });
    expect((await brandAccess(w.ws, w.brandId, user)).clientReviewer).toBe(false);
    expect(await isClientSql(user)).toBe(false);
  });

  it("the built-in Client reviewer keeps the key whatever a save sends, and says so in fixedPermissions", async () => {
    const id = w.roles["client-reviewer"]!;
    const saved = await updateRole(w.ws, w.owner.id, id, { permissions: ["brand.read", "content.approve", "tasks.read"] });
    expect([...saved.permissions].sort()).toEqual(["brand.read", CLIENT_KEY, "content.approve", "tasks.read"].sort());
    const roles = await listRoles(w.ws);
    expect(roles.find((r) => r.id === id)!.fixedPermissions).toEqual([CLIENT_KEY]);
    expect(roles.filter((r) => r.id !== id).every((r) => r.fixedPermissions.length === 0)).toBe(true);
    // A row that lacks the key isn't given it by a save (the migration does that, after the deploy).
    const old = await settingsWorkspace("w-clientkey-old3");
    await prisma.role.update({ where: { id: old.roles["client-reviewer"]! }, data: { permissions: ["brand.read"] } });
    expect((await updateRole(old.ws, old.owner.id, old.roles["client-reviewer"]!, { permissions: ["brand.read", "tasks.read"] })).permissions).toEqual(["brand.read", "tasks.read"]);
  });
});

describe("the rollout switch (CLIENT_ROLES_ENABLED)", () => {
  const refused = { status: 409, message: "Client roles can't be set up yet.", extra: { code: "role.clientRolesOff" } };
  const off = async <T>(run: () => Promise<T>) => {
    const was = process.env.CLIENT_ROLES_ENABLED;
    delete process.env.CLIENT_ROLES_ENABLED;
    try {
      return await run();
    } finally {
      process.env.CLIENT_ROLES_ENABLED = was;
    }
  };

  it("off (the default): adding the key is refused for everyone, on create and on update", async () => {
    const role = await customRole(["brand.read"]);
    await off(async () => {
      for (const actor of [w.owner.id, admin, rolesEditor]) {
        await expect(createRole(w.ws, actor, { name: "Client", scope: "PROJECT", permissions: ["brand.read", CLIENT_KEY] })).rejects.toMatchObject(refused);
        await expect(updateRole(w.ws, actor, role.id, { permissions: ["brand.read", CLIENT_KEY] })).rejects.toMatchObject(refused);
      }
      // Any other value than "true" is off too.
      process.env.CLIENT_ROLES_ENABLED = "1";
      await expect(updateRole(w.ws, w.owner.id, role.id, { permissions: ["brand.read", CLIENT_KEY] })).rejects.toMatchObject(refused);
    });
    expect((await prisma.role.findUniqueOrThrow({ where: { id: role.id } })).permissions).toEqual(["brand.read"]);
  });

  it("off: refused on a workspace role and on another built-in role too; the list of permissions says why", async () => {
    const role = await customRole(["brand.read"], "WORKSPACE");
    const list = async () => {
      vi.mocked(requestUserId).mockResolvedValueOnce(w.owner.id);
      const { permissions } = (await (await permissionsRoute(new Request("http://localhost/x"))).json()) as { permissions: { key: string; off?: string }[] };
      return permissions.filter((p) => p.off).map((p) => [p.key, p.off]);
    };
    await off(async () => {
      await expect(createRole(w.ws, w.owner.id, { name: "Client ws", scope: "WORKSPACE", permissions: ["brand.read", CLIENT_KEY] })).rejects.toMatchObject(refused);
      await expect(updateRole(w.ws, w.owner.id, role.id, { permissions: ["brand.read", CLIENT_KEY] })).rejects.toMatchObject(refused);
      const approver = SYSTEM_ROLES.find((r) => r.slug === "approver")!;
      await expect(updateRole(w.ws, w.owner.id, w.roles.approver!, { permissions: [...approver.permissions, CLIENT_KEY] })).rejects.toMatchObject(refused);
      expect(await list()).toEqual([[CLIENT_KEY, refused.message]]);
    });
    expect(await list()).toEqual([]);
  });

  it("a role editor can't add the key to a role they hold themselves", async () => {
    const { roleId } = await prisma.workspaceMember.findFirstOrThrow({ where: { workspaceId: w.ws, userId: rolesEditor } });
    const held = await prisma.role.findUniqueOrThrow({ where: { id: roleId! } });
    await expect(updateRole(w.ws, rolesEditor, held.id, { permissions: [...(held.permissions as PermissionKey[]), CLIENT_KEY] })).rejects.toMatchObject({ status: 403, message: "You can't change a role you hold" });
  });

  it("off: a built-in Client reviewer row that lacks the key isn't given it by a request that sends it", async () => {
    const old = await settingsWorkspace("w-clientkey-old4");
    const id = old.roles["client-reviewer"]!;
    await prisma.role.update({ where: { id }, data: { permissions: ["brand.read"] } });
    await off(() => expect(updateRole(old.ws, old.owner.id, id, { permissions: ["brand.read", CLIENT_KEY] })).rejects.toMatchObject(refused));
  });

  it("off: a role that holds the key keeps it through other changes, and anyone editing roles still removes it", async () => {
    const role = await customRole(["brand.read", CLIENT_KEY]);
    await off(async () => {
      expect((await updateRole(w.ws, admin, role.id, { permissions: ["brand.read", "tasks.read", CLIENT_KEY] })).permissions).toContain(CLIENT_KEY);
      expect((await updateRole(w.ws, rolesEditor, role.id, { permissions: ["brand.read"] })).permissions).toEqual(["brand.read"]);
      // The built-in Client reviewer keeps its key, and other roles are edited as ever.
      const saved = await updateRole(w.ws, w.owner.id, w.roles["client-reviewer"]!, { permissions: ["brand.read", "content.approve"] });
      expect(saved.permissions).toContain(CLIENT_KEY);
      await createRole(w.ws, admin, { name: "Plain", scope: "PROJECT", permissions: ["brand.read"] });
    });
  });

  it("on: adding works", async () => {
    expect((await customRole(["brand.read", CLIENT_KEY])).permissions).toContain(CLIENT_KEY);
  });
});
