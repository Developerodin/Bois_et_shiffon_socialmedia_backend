import { Prisma } from "@prisma/client";
import { effectivePermissions, isClientGrant, memberRole } from "@/server/auth/permissions";
import { CLIENT_KEY, permissionScope, rolePermissions } from "@/server/auth/permissions.catalog";
import { findUserByEmail } from "@/server/auth/user-by-email";
import { prisma } from "@/server/db/prisma";
import { AccountFlowError, assertCanGive, createInvitation } from "@/server/services/accounts";

const isActive = (u: { status: string; deletedAt: Date | null }) => u.status === "ACTIVE" && !u.deletedAt;

/**
 * People on one project (brand): workspace Owners/Admins reach it through their workspace role;
 * everyone else through a project grant (BrandMember) with a PROJECT role.
 */
export async function listProjectPeople(workspaceId: string, brandId: string) {
  // Workspace roles that reach every project (brand.read; Owner and Admin from code, never their stored copy), so only
  // their holders are read, not every member of the workspace.
  const wsRoles = await prisma.role.findMany({ where: { workspaceId, scope: "WORKSPACE" }, select: { id: true, isSystem: true, slug: true, permissions: true } });
  const reachIds = wsRoles.filter((r) => rolePermissions(r).includes("brand.read")).map((r) => r.id);
  const [members, grants, invites] = await Promise.all([
    prisma.workspaceMember.findMany({
      where: { workspaceId, roleId: { in: reachIds } },
      select: { userId: true, user: { select: { name: true, email: true, status: true, deletedAt: true } }, roleRef: { select: { name: true } } },
      orderBy: { createdAt: "asc" },
    }),
    prisma.brandMember.findMany({
      where: { workspaceId, brandId },
      select: {
        id: true,
        userId: true,
        createdAt: true,
        user: { select: { name: true, email: true, status: true, deletedAt: true } },
        role: { select: { id: true, name: true, isSystem: true, slug: true, permissions: true } },
      },
      orderBy: { createdAt: "asc" },
    }),
    prisma.invitation.findMany({
      where: { workspaceId, brandId, acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
      include: { role: true },
      orderBy: { createdAt: "desc" },
    }),
  ]);
  return {
    // ponytail: legacy members with roleId null are left out here; none exist since the role migration.
    viaWorkspace: members.map((m) => ({ userId: m.userId, name: m.user.name, email: m.user.email, role: m.roleRef!.name, active: isActive(m.user) })),
    // client: the grant is a client grant (brandOwners leaves those out).
    people: grants.map((g) => ({
      id: g.id,
      userId: g.userId,
      name: g.user.name,
      email: g.user.email,
      role: { id: g.role.id, name: g.role.name, permissions: rolePermissions(g.role) },
      active: isActive(g.user),
      client: isClientGrant(g.role),
      grantedAt: g.createdAt.toISOString(),
    })),
    invitations: invites.map((i) => ({ id: i.id, email: i.email, role: { id: i.role.id, name: i.role.name }, expiresAt: i.expiresAt.toISOString() })),
  };
}

async function projectRole(workspaceId: string, roleId: string) {
  const role = await prisma.role.findFirst({ where: { id: roleId, workspaceId, scope: "PROJECT" } });
  if (!role) throw new AccountFlowError("Pick a project role", 404);
  return role;
}

/** Add someone to the project: a grant if they're already in the workspace, else a project invitation. */
export async function addToProject(input: { workspaceId: string; brandId: string; actorUserId: string; email: string; roleId: string }) {
  const role = await projectRole(input.workspaceId, input.roleId);
  await assertCanGive(input.workspaceId, input.actorUserId, role, input.brandId);
  const email = input.email.trim().toLowerCase();
  // Found whatever case the account's email is stored in.
  const user = await findUserByEmail(email);
  const member = user && (await prisma.workspaceMember.findFirst({ where: { workspaceId: input.workspaceId, userId: user.id } }));
  if (!member) {
    const { invitation, inviteUrl, emailDelivery } = await createInvitation({
      workspaceId: input.workspaceId,
      brandId: input.brandId,
      email,
      roleId: role.id,
      invitedByUserId: input.actorUserId,
    });
    return { invited: true as const, invitationId: invitation.id, inviteUrl, emailDelivery };
  }
  const wsRole = (await memberRole(input.workspaceId, member.userId))?.role;
  if (wsRole && rolePermissions(wsRole).includes("brand.read")) {
    throw new AccountFlowError("This person already reaches every project through their workspace role", 409);
  }
  // Add never changes an existing grant (owner's answer, B1): roles change only from the list, which runs the self and
  // peer rules. Two adds at once: the unique (brandId, userId) refuses the second.
  const alreadyMember = () =>
    new AccountFlowError("Already on this project. Change their role in the list.", 409, { code: "project.alreadyMember" });
  if (await prisma.brandMember.findUnique({ where: { brandId_userId: { brandId: input.brandId, userId: member.userId } } })) {
    throw alreadyMember();
  }
  const grant = await prisma.brandMember
    .create({ data: { workspaceId: input.workspaceId, brandId: input.brandId, userId: member.userId, roleId: role.id } })
    .catch((error: unknown) => {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw alreadyMember();
      throw error;
    });
  await audit(input, "project.member_added", grant.id, { userId: member.userId, roleId: role.id });
  return { invited: false as const };
}

/** The grant on this project, with its role: 404 when it is another project's or gone. */
async function projectGrant(input: { workspaceId: string; brandId: string; grantId: string }) {
  const grant = await prisma.brandMember.findFirst({
    where: { id: input.grantId, workspaceId: input.workspaceId, brandId: input.brandId },
    include: { role: true },
  });
  if (!grant) throw new AccountFlowError("This person isn't on the project", 404);
  return grant;
}

/**
 * Someone who manages the project only through a project grant may change or remove only people whose project role
 * is a strict subset of their own project permissions (owner's answer, Q3): not an equal role, not a stronger one,
 * and not one that holds a key they lack. A workspace role holding workspace.manage (Owners) or project.members.manage
 * (Admins) manages every project through the workspace and is never blocked here. CLIENT_KEY counts on neither side
 * (as assertCanGive): a Project admin, who never holds it, still outranks a Client reviewer.
 */
async function assertOutranks(scope: { workspaceId: string; brandId: string }, actorUserId: string, targetRole: { isSystem: boolean; slug: string; permissions: string[] }) {
  const wsRole = (await memberRole(scope.workspaceId, actorUserId))?.role;
  if (wsRole && rolePermissions(wsRole).some((k) => k === "workspace.manage" || k === "project.members.manage")) return;
  const held = [...(await effectivePermissions(scope.workspaceId, actorUserId, scope.brandId))].filter((k) => permissionScope(k) === "PROJECT" && k !== CLIENT_KEY);
  const target = new Set(rolePermissions(targetRole).filter((k) => k !== CLIENT_KEY));
  if ([...target].every((k) => held.includes(k as never)) && held.some((k) => !target.has(k))) return;
  throw new AccountFlowError("You can't change or remove someone whose project role is equal to or stronger than yours.", 403, { code: "project.peerRole" });
}

export async function changeProjectRole(input: { workspaceId: string; brandId: string; actorUserId: string; grantId: string; roleId: string }) {
  const grant = await projectGrant(input);
  // No one changes their own project role (owner's answer, Q4).
  if (grant.userId === input.actorUserId) {
    throw new AccountFlowError("You can't change your own project role. Ask someone else who manages this project's people.", 403, { code: "project.selfRole" });
  }
  await assertOutranks(input, input.actorUserId, grant.role);
  const role = await projectRole(input.workspaceId, input.roleId);
  await assertCanGive(input.workspaceId, input.actorUserId, role, input.brandId);
  const res = await prisma.brandMember.updateMany({
    where: { id: input.grantId, workspaceId: input.workspaceId, brandId: input.brandId },
    data: { roleId: role.id },
  });
  if (res.count === 0) throw new AccountFlowError("This person isn't on the project", 404);
  await audit(input, "project.role_changed", input.grantId, { roleId: role.id });
}

export async function removeFromProject(input: { workspaceId: string; brandId: string; actorUserId: string; grantId: string }) {
  const grant = await projectGrant(input);
  // Leaving a project yourself stays possible, as leaving the workspace does (Q4).
  if (grant.userId !== input.actorUserId) await assertOutranks(input, input.actorUserId, grant.role);
  const res = await prisma.brandMember.deleteMany({ where: { id: input.grantId, workspaceId: input.workspaceId, brandId: input.brandId } });
  if (res.count === 0) throw new AccountFlowError("This person isn't on the project", 404);
  await audit(input, "project.member_removed", input.grantId, {});
}

export async function revokeProjectInvitation(input: { workspaceId: string; brandId: string; actorUserId: string; invitationId: string }) {
  const res = await prisma.invitation.updateMany({
    where: { id: input.invitationId, workspaceId: input.workspaceId, brandId: input.brandId, acceptedAt: null, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (res.count === 0) throw new AccountFlowError("Invitation not found or no longer pending", 404);
  await audit(input, "invitation.revoked", input.invitationId, {});
}

async function audit(scope: { workspaceId: string; brandId: string; actorUserId: string }, action: string, entityId: string, metadata: object) {
  await prisma.auditEvent.create({
    data: {
      workspaceId: scope.workspaceId,
      brandId: scope.brandId,
      actorUserId: scope.actorUserId,
      action,
      entityType: action.startsWith("invitation") ? "Invitation" : "BrandMember",
      entityId,
      metadata: metadata as Prisma.InputJsonValue,
    },
  });
}
