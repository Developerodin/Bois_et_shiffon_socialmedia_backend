import { beforeAll, describe, expect, it } from "vitest";
import { SYSTEM_ROLES } from "@/server/auth/permissions.catalog";
import { prisma } from "@/server/db/prisma";
import { addToProject, changeProjectRole, removeFromProject } from "@/server/services/project-members";
import { addMember, settingsWorkspace } from "./settings-helpers";

let w: Awaited<ReturnType<typeof settingsWorkspace>>;
let lead = ""; // workspace Member with a "Lead" project grant: manager's keys + project.members.manage
let admin = "";
let leadRole = "";
let lead2Role = "";

const manager = SYSTEM_ROLES.find((r) => r.slug === "manager")!.permissions;

beforeAll(async () => {
  w = await settingsWorkspace("w-peer");
  leadRole = (await prisma.role.create({ data: { workspaceId: w.ws, slug: "lead", name: "Lead", scope: "PROJECT", permissions: [...manager, "project.members.manage"] } })).id;
  lead2Role = (await prisma.role.create({ data: { workspaceId: w.ws, slug: "lead-2", name: "Lead 2", scope: "PROJECT", permissions: [...manager, "project.members.manage"] } })).id;
  lead = (await addMember(w.ws, w.roles, "lead@x.test", "member", "Lee Lead")).user.id;
  await prisma.brandMember.create({ data: { workspaceId: w.ws, brandId: w.brandId, userId: lead, roleId: leadRole } });
  admin = (await addMember(w.ws, w.roles, "admin@x.test", "admin")).user.id;
});

let n = 0;
/** Someone on the project with project role `slug` (or role id); returns the grant id. */
async function grantFor(role: string) {
  const user = (await addMember(w.ws, w.roles, `p${++n}@x.test`, "member")).user.id;
  const roleId = w.roles[role] ?? role;
  return (await prisma.brandMember.create({ data: { workspaceId: w.ws, brandId: w.brandId, userId: user, roleId } })).id;
}
const change = (actorUserId: string, grantId: string, role = "viewer") =>
  changeProjectRole({ workspaceId: w.ws, brandId: w.brandId, actorUserId, grantId, roleId: w.roles[role]! });
const remove = (actorUserId: string, grantId: string) => removeFromProject({ workspaceId: w.ws, brandId: w.brandId, actorUserId, grantId });
const peer = { status: 403, extra: { code: "project.peerRole" } };

describe("project peer rule: change and remove", () => {
  it("a workspace Owner changes and removes anyone's grant", async () => {
    await change(w.owner.id, await grantFor("project-admin"));
    await remove(w.owner.id, await grantFor(leadRole));
  });

  it("a workspace role with project.members.manage (Admin) changes and removes anyone's grant", async () => {
    await change(admin, await grantFor("project-admin"));
    await remove(admin, await grantFor(leadRole));
  });

  it("a custom workspace role is exempt by what it holds: workspace.manage or project.members.manage, not its name", async () => {
    const actor = async (slug: string, permissions: string[]) => {
      const role = await prisma.role.create({ data: { workspaceId: w.ws, slug, name: slug, scope: "WORKSPACE", permissions } });
      return (await addMember(w.ws, { [slug]: role.id }, `${slug}@x.test`, slug)).user.id;
    };
    const manages = await actor("ws-manager", ["workspace.manage"]);
    await change(manages, await grantFor("project-admin"));
    await remove(manages, await grantFor(leadRole));
    const people = await actor("ws-people", ["project.members.manage"]);
    await remove(people, await grantFor("project-admin"));
    // Neither key: the peer rule holds, whatever the role is called.
    const neither = await actor("owner-2", ["members.manage", "roles.manage"]);
    await expect(change(neither, await grantFor("project-admin"))).rejects.toMatchObject(peer);
    await expect(remove(neither, await grantFor("project-admin"))).rejects.toMatchObject(peer);
  });

  it("a weaker role (strict subset of the actor's) can be changed and removed", async () => {
    await change(lead, await grantFor("creator"));
    await remove(lead, await grantFor("creator"));
  });

  it("an equal role (same keys) is refused", async () => {
    await expect(change(lead, await grantFor(lead2Role))).rejects.toMatchObject(peer);
    await expect(remove(lead, await grantFor(lead2Role))).rejects.toMatchObject(peer);
  });

  it("a stronger role (a key the actor lacks) is refused", async () => {
    await expect(change(lead, await grantFor("project-admin"))).rejects.toMatchObject(peer);
    await expect(remove(lead, await grantFor("project-admin"))).rejects.toMatchObject(peer);
  });

  it("an incomparable role (neither holds the other) is refused", async () => {
    await expect(change(lead, await grantFor("approver"))).rejects.toMatchObject(peer);
    await expect(remove(lead, await grantFor("approver"))).rejects.toMatchObject(peer);
  });

  it("your own grant: the role can't be changed (project.selfRole); leaving the project stays possible", async () => {
    const own = (await prisma.brandMember.findFirstOrThrow({ where: { brandId: w.brandId, userId: lead } })).id;
    await expect(change(lead, own)).rejects.toMatchObject({ status: 403, extra: { code: "project.selfRole" } });
    await remove(lead, own);
    expect(await prisma.brandMember.count({ where: { id: own } })).toBe(0);
  });

  it("another project's grant is 404, as before", async () => {
    const b2 = await prisma.brand.create({ data: { workspaceId: w.ws, slug: "w-peer-b2", displayName: "B2" } });
    const user = (await addMember(w.ws, w.roles, "other-project@x.test", "member")).user.id;
    const g = await prisma.brandMember.create({ data: { workspaceId: w.ws, brandId: b2.id, userId: user, roleId: w.roles.viewer! } });
    await expect(change(w.owner.id, g.id)).rejects.toMatchObject({ status: 404 });
    await expect(remove(w.owner.id, g.id)).rejects.toMatchObject({ status: 404 });
  });
});

describe("listProjectPeople", () => {
  it("through the workspace: Owner, Admin and a custom workspace role holding brand.read; not plain Members", async () => {
    const { listProjectPeople } = await import("@/server/services/project-members");
    const reader = await prisma.role.create({ data: { workspaceId: w.ws, slug: "reader", name: "Reader", scope: "WORKSPACE", permissions: ["brand.read"] } });
    const u = await prisma.user.create({ data: { email: "reader@x.test", status: "ACTIVE" } });
    await prisma.workspaceMember.create({ data: { workspaceId: w.ws, userId: u.id, roleId: reader.id } });
    const { viaWorkspace, people } = await listProjectPeople(w.ws, w.brandId);
    expect(viaWorkspace.map((m) => m.email).sort()).toEqual(["admin@x.test", "owner@w-peer.test", "reader@x.test"]);
    expect(viaWorkspace.find((m) => m.email === "reader@x.test")).toMatchObject({ role: "Reader", active: true });
    expect(people.every((p) => typeof p.grantedAt === "string")).toBe(true);
  });
});

describe("Add to project never changes an existing grant", () => {
  const already = { status: 409, extra: { code: "project.alreadyMember" } };

  it("a project admin can't demote a peer project admin, or change their own role, by adding their email", async () => {
    const s = await settingsWorkspace("w-add-peer");
    const pa = (await addMember(s.ws, s.roles, "pa@add.test", "member")).user;
    await prisma.brandMember.create({ data: { workspaceId: s.ws, brandId: s.brandId, userId: pa.id, roleId: s.roles["project-admin"]! } });
    const peerAdmin = (await addMember(s.ws, s.roles, "pa2@add.test", "member")).user;
    const peerGrant = await prisma.brandMember.create({ data: { workspaceId: s.ws, brandId: s.brandId, userId: peerAdmin.id, roleId: s.roles["project-admin"]! } });
    const add = (email: string, role: string) => addToProject({ workspaceId: s.ws, brandId: s.brandId, actorUserId: pa.id, email, roleId: s.roles[role]! });

    await expect(add("PA2@add.test", "viewer")).rejects.toMatchObject(already);
    await expect(add("pa@add.test", "viewer")).rejects.toMatchObject(already);
    expect((await prisma.brandMember.findUniqueOrThrow({ where: { id: peerGrant.id } })).roleId).toBe(s.roles["project-admin"]);
    expect((await prisma.brandMember.findFirstOrThrow({ where: { brandId: s.brandId, userId: pa.id } })).roleId).toBe(s.roles["project-admin"]);
  });

  it("an Owner gets the same answer: roles change only from the list; a member without a grant is still added", async () => {
    const s = await settingsWorkspace("w-add-owner");
    const m = (await addMember(s.ws, s.roles, "m@add.test", "member")).user;
    const add = () => addToProject({ workspaceId: s.ws, brandId: s.brandId, actorUserId: s.owner.id, email: "m@add.test", roleId: s.roles.viewer! });
    expect(await add()).toEqual({ invited: false });
    await expect(add()).rejects.toMatchObject(already);
    expect(await prisma.brandMember.count({ where: { brandId: s.brandId, userId: m.id } })).toBe(1);
  });
});
