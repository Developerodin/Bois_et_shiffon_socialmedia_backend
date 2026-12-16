import { type EmailStatus, Prisma } from "@prisma/client";
import { archiveMemberClones } from "@/server/reels/clones";
import { z } from "zod";
import { CLIENT_KEY, isPermissionKey, LEGACY_ROLE_SLUG, permissionScope, rolePermissions } from "@/server/auth/permissions.catalog";
import { isBuiltInClientRole, isClientGrant, memberRole } from "@/server/auth/permissions";
import { prisma } from "@/server/db/prisma";
import { AccountFlowError, assertCanGive, inviteEmailStatuses, lockWorkspace, normEmail } from "@/server/services/accounts";
import { OPEN_TASK_STATUSES } from "@/shared";

/** Members + roles administration (Cad roles/members services, simplified). */

const slugify = (s: string) =>
  s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "role";

export const RoleInput = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(240).optional(),
  /** WORKSPACE roles may hold any permission (project ones then apply to every project); PROJECT roles only project ones. */
  scope: z.enum(["WORKSPACE", "PROJECT"]).default("WORKSPACE"),
  permissions: z.array(z.string()).refine((ps) => ps.every(isPermissionKey), "Unknown permission"),
});

function assertFitsScope(scope: "WORKSPACE" | "PROJECT", permissions: string[] | undefined) {
  if (scope === "PROJECT" && permissions?.some((p) => isPermissionKey(p) && permissionScope(p) === "WORKSPACE")) {
    throw new AccountFlowError("A project role can only hold project permissions", 409);
  }
}

/** A client sees only what they review or what is shared with them, never every task: no role holds both keys. */
function assertClientSeesNotAll(role: { isSystem: boolean; slug: string }, permissions: string[]) {
  if (permissions.includes("tasks.all") && isClientGrant({ ...role, permissions })) {
    throw new AccountFlowError("A role that approves as the client can't see every task", 409);
  }
}

/**
 * Rollout switch for client roles: "true" lets a save ADD the client key to a role. Off (the default), adding is
 * refused and everything else works: keeping the key, removing it, the built-in Client reviewer (a client by its slug).
 * Keep it off on every stack whose database a server on older code also uses: there, Admins and Project admins can't
 * give a role that holds the key, and people on a custom role holding it are plain staff. Turn it on when production
 * is deployed with this code.
 * ponytail: remove the switch together with the slug fallback of isClientGrant (server/auth/permissions.ts).
 */
export const clientRolesEnabled = () => process.env.CLIENT_ROLES_ENABLED === "true";

/** The role's open tasks: it can't be deleted, or made a client role (clients own no tasks), while it owns one. */
const ownsOpenTasks = (workspaceId: string, roleId: string) =>
  prisma.task.findFirst({ where: { workspaceId, ownerRoleId: roleId, status: { in: [...OPEN_TASK_STATUSES] } }, select: { id: true } });

/**
 * A save that ADDS the client key (`added`: the keys the role doesn't hold yet). Anyone who may shape the role may add
 * it (assertCanGive leaves it out: nobody holds it); this only holds it back while the rollout switch is off, and
 * while the role (`roleId`, none for a new one) owns open tasks, which its people would stop seeing as clients.
 */
async function assertCanAddClientKey(workspaceId: string, roleId: string | null, added: string[] | undefined) {
  if (!added?.includes(CLIENT_KEY)) return;
  if (!clientRolesEnabled()) {
    throw new AccountFlowError("Client roles can't be set up yet.", 409, { code: "role.clientRolesOff" });
  }
  if (roleId && (await ownsOpenTasks(workspaceId, roleId))) {
    throw new AccountFlowError("This role owns open tasks. Give them to someone else before making it a client role.", 409, { code: "role.ownsOpenTasks" });
  }
}

/**
 * Keys a save never takes off a role, and the editor shows no checkbox for: the built-in Client reviewer's client key
 * (owner's answer, 12-08: until the slug fallback of isClientGrant goes, unticking it would change nothing). Named for
 * that role also while its row doesn't hold the key yet (before its migration): then the checkbox stays hidden and a
 * save adds nothing.
 */
const fixedPermissions = (role: { isSystem: boolean; slug: string }) => (isBuiltInClientRole(role) ? [CLIENT_KEY] : []);

/**
 * The workspace's roles (or one, `id`), each with `peopleCount`: distinct people holding it (workspace roles on
 * workspace members, project roles on project grants). With `viewerUserId`, `heldByMe` says whether the viewer holds it
 * (their workspace role or any of their project grants). `memberCount` stays for older clients.
 */
export async function listRoles(workspaceId: string, viewerUserId?: string, opts?: { id?: string }) {
  const [roles, projectCounts, held] = await Promise.all([
    prisma.role.findMany({
      where: { workspaceId, ...(opts?.id && { id: opts.id }) },
      include: { _count: { select: { members: true, brandMembers: true } } },
      orderBy: [{ isSystem: "desc" }, { createdAt: "asc" }],
    }),
    prisma.$queryRaw<{ roleId: string; n: number }[]>`SELECT "roleId", COUNT(DISTINCT "userId")::int AS n FROM "BrandMember" WHERE "workspaceId" = ${workspaceId} GROUP BY "roleId"`,
    viewerUserId ? heldRoleIds(workspaceId, viewerUserId) : Promise.resolve(new Set<string>()),
  ]);
  const projectPeople = new Map(projectCounts.map((c) => [c.roleId, c.n]));
  return roles.map((r) => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    description: r.description,
    isSystem: r.isSystem,
    scope: r.scope,
    permissions: rolePermissions(r).filter(isPermissionKey),
    memberCount: r._count.members + r._count.brandMembers,
    updatedAt: r.updatedAt.toISOString(),
    peopleCount: r.scope === "PROJECT" ? (projectPeople.get(r.id) ?? 0) : r._count.members,
    heldByMe: held.has(r.id),
    fixedPermissions: fixedPermissions(r),
  }));
}

/** The role ids a person holds in a workspace: their workspace role and their project grants' roles. */
async function heldRoleIds(workspaceId: string, userId: string) {
  const [member, grants] = await Promise.all([
    prisma.workspaceMember.findUnique({ where: { workspaceId_userId: { workspaceId, userId } }, select: { roleId: true } }),
    prisma.brandMember.findMany({ where: { workspaceId, userId }, select: { roleId: true } }),
  ]);
  return new Set([member?.roleId, ...grants.map((g) => g.roleId)].filter((id): id is string => !!id));
}

/** Does this role manage the workspace (the built-in Owner, or any role given workspace.manage)? */
const managesWorkspace = (role: { isSystem: boolean; slug: string; permissions: string[] } | null | undefined) => !!role && rolePermissions(role).includes("workspace.manage");

/**
 * Ownership-level powers stay with those who hold them: only a workspace.manage holder can put workspace.manage in a
 * role. `permissions`: the keys being added (keys a role already has are kept without a check).
 */
async function assertCanGrant(workspaceId: string, actorUserId: string, permissions: string[] | undefined) {
  if (!permissions?.includes("workspace.manage")) return;
  if (!managesWorkspace((await memberRole(workspaceId, actorUserId))?.role)) {
    throw new AccountFlowError("Only owners can give a role workspace ownership powers", 409);
  }
}

/**
 * No making a role stronger than yourself (assertCanGive on the keys being added: keys it already has are kept without a
 * check, and you never add one you don't hold), and no editing a role you hold (else you could raise yourself).
 * workspace.manage holders are never blocked.
 */
async function assertCanShapeRole(workspaceId: string, actorUserId: string, permissions: string[] | undefined, heldRoleId?: string) {
  const actor = await memberRole(workspaceId, actorUserId);
  if (actor?.role && rolePermissions(actor.role).includes("workspace.manage")) return;
  if (heldRoleId && (actor?.role?.id === heldRoleId || (await prisma.brandMember.findFirst({ where: { workspaceId, userId: actorUserId, roleId: heldRoleId }, select: { id: true } })))) {
    throw new AccountFlowError("You can't change a role you hold", 403);
  }
  if (permissions) await assertCanGive(workspaceId, actorUserId, { isSystem: false, slug: "", permissions });
}

export async function createRole(workspaceId: string, actorUserId: string, input: z.infer<typeof RoleInput>) {
  await assertCanGrant(workspaceId, actorUserId, input.permissions);
  await assertCanShapeRole(workspaceId, actorUserId, input.permissions);
  assertFitsScope(input.scope, input.permissions);
  assertClientSeesNotAll({ isSystem: false, slug: "" }, input.permissions);
  await assertCanAddClientKey(workspaceId, null, input.permissions);
  const base = slugify(input.name);
  const taken = await prisma.role.count({ where: { workspaceId, slug: { startsWith: base } } });
  const role = await prisma.role.create({
    data: {
      workspaceId,
      slug: taken ? `${base}-${taken + 1}` : base,
      name: input.name,
      description: input.description,
      scope: input.scope,
      permissions: input.permissions,
    },
  });
  await audit(workspaceId, actorUserId, "role.created", role.id, { permissions: input.permissions });
  return role;
}

export async function updateRole(
  workspaceId: string,
  actorUserId: string,
  roleId: string,
  input: Partial<z.infer<typeof RoleInput>>,
  /** The `updatedAt` the editor opened; a different one now means someone else changed the role (409 role.stale). */
  expectedUpdatedAt?: string,
) {
  const role = await prisma.role.findFirst({ where: { id: roleId, workspaceId } });
  if (!role) throw new AccountFlowError("Role not found", 404);
  // Built-in roles: owners may change their permissions (not their name). Owner and Admin always hold what the catalog
  // gives them (rolePermissions), so they can't be edited.
  if (role.isSystem) {
    if (role.slug === "owner") throw new AccountFlowError("The Owner role always has every permission", 409);
    if (role.slug === "admin") throw new AccountFlowError("The Admin role always has every permission but ownership", 409);
    const actor = (await memberRole(workspaceId, actorUserId))?.role;
    if (!actor || !rolePermissions(actor).includes("workspace.manage")) {
      throw new AccountFlowError("Only owners can change a built-in role", 409);
    }
  }
  // Only the keys being added need giving: keeping or removing a key gives nothing to anyone. The exception:
  // taking workspace.manage off would demote the co-owners who hold the role.
  const current = rolePermissions(role);
  const added = input.permissions?.filter((k) => !current.includes(k));
  if (input.permissions && managesWorkspace(role) && !input.permissions.includes("workspace.manage") && !managesWorkspace((await memberRole(workspaceId, actorUserId))?.role)) {
    throw new AccountFlowError("Only someone who manages the workspace can take that permission off a role", 409);
  }
  await assertCanGrant(workspaceId, actorUserId, added);
  await assertCanShapeRole(workspaceId, actorUserId, added, role.id);
  assertFitsScope(role.scope, input.permissions);
  // What the save writes: what was sent, plus the fixed keys the row holds (a row that lacks one isn't given it here).
  const permissions = input.permissions && [...input.permissions, ...fixedPermissions(role).filter((k) => current.includes(k) && !input.permissions!.includes(k))];
  if (permissions) assertClientSeesNotAll(role, permissions);
  await assertCanAddClientKey(workspaceId, role.id, added);
  // Stale check after every existing check, so their refusals still win. Always tied to the row read above, whatever the
  // editor sent: `added` and the checks were worked out from it, so a key removed meanwhile is never put back.
  // Prisma sets @updatedAt on updateMany too.
  const { count } = await prisma.role.updateMany({
    where: { id: role.id, workspaceId, updatedAt: role.updatedAt, AND: expectedUpdatedAt ? { updatedAt: new Date(expectedUpdatedAt) } : [] },
    data: role.isSystem
      ? { permissions }
      : // "" clears the description (stored as null); undefined leaves it.
        { name: input.name, description: input.description === undefined ? undefined : input.description || null, permissions },
  });
  if (count === 0) {
    const [current] = await listRoles(workspaceId, actorUserId, { id: role.id });
    if (!current) throw new AccountFlowError("This role was deleted", 404);
    throw new AccountFlowError("Someone changed this role while you were editing.", 409, { code: "role.stale", body: { role: current } });
  }
  const updated = await prisma.role.findFirst({ where: { id: role.id, workspaceId } });
  if (!updated) throw new AccountFlowError("This role was deleted", 404);
  await audit(workspaceId, actorUserId, "role.updated", role.id, { before: role.permissions, after: updated.permissions });
  return updated;
}

const PENDING_INVITES_ON_ROLE = "Pending invitations use this role: revoke them first";

export async function deleteRole(workspaceId: string, actorUserId: string, roleId: string) {
  const role = await prisma.role.findFirst({
    where: { id: roleId, workspaceId },
    include: { _count: { select: { members: true, brandMembers: true } } },
  });
  if (!role) throw new AccountFlowError("Role not found", 404);
  if (role.isSystem) throw new AccountFlowError("System roles can't be deleted", 409);
  if (role._count.members || role._count.brandMembers) {
    throw new AccountFlowError("Move members off this role first", 409);
  }
  // Only a pending invitation keeps the role (owner's answer, Q1); accepted, revoked, expired and replaced rows go with
  // it (the audit log keeps their invitation.created / accepted entries).
  const pending = { acceptedAt: null, revokedAt: null, expiresAt: { gte: new Date() } };
  if (await prisma.invitation.findFirst({ where: { workspaceId, roleId: role.id, ...pending }, select: { id: true } })) {
    throw new AccountFlowError(PENDING_INVITES_ON_ROLE, 409, { code: "role.pendingInvitations" });
  }
  // Deleting it would leave its open tasks with no owner (the column is SET NULL).
  if (await ownsOpenTasks(workspaceId, role.id)) {
    throw new AccountFlowError("Give this role's open tasks to someone else first", 409);
  }
  try {
    await prisma.$transaction([
      prisma.invitation.deleteMany({ where: { workspaceId, roleId: role.id, NOT: pending } }),
      prisma.role.delete({ where: { id: role.id } }),
    ]);
  } catch (e) {
    // A member or invitation that arrived after the checks: its FK (Restrict) refuses the delete and nothing is removed.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2003") {
      throw new AccountFlowError("Someone was given this role meanwhile: try again", 409);
    }
    throw e;
  }
  await audit(workspaceId, actorUserId, "role.deleted", role.id, { name: role.name });
}

const ROLE_RANK: Record<string, number> = { owner: 1, admin: 2 };

/**
 * The workspace's members, or one (`id`): primary owner first, then Owners, Admins and everyone else, by name (or
 * email) within each, so every client gets the same order.
 * Ceiling: unpaged, fine to ~500 members (the web filters the loaded list); past that, server ?q=&page= and pages.
 */
export async function listMembers(workspaceId: string, opts?: { id?: string }) {
  const [members, workspace] = await Promise.all([
    prisma.workspaceMember.findMany({
      where: { workspaceId, ...(opts?.id && { id: opts.id }) },
      select: {
        id: true,
        userId: true,
        role: true,
        createdAt: true,
        lastActiveAt: true,
        user: { select: { name: true, email: true, status: true } },
        roleRef: { select: { id: true, name: true, slug: true } },
      },
    }),
    prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { ownerUserId: true } }),
  ]);
  // Legacy rows (no roleId) take their system role from the old tier: read only when there is one.
  const legacy = members.some((m) => !m.roleRef)
    ? await prisma.role.findMany({ where: { workspaceId, isSystem: true }, select: { id: true, name: true, slug: true } })
    : [];
  const rows = members.map((m) => {
    const role = m.roleRef ?? legacy.find((r) => r.slug === LEGACY_ROLE_SLUG[m.role]);
    return {
      id: m.id,
      userId: m.userId,
      name: m.user.name,
      email: m.user.email,
      status: m.user.status,
      role: role ? { id: role.id, name: role.name, slug: role.slug } : null,
      isPrimaryOwner: m.userId === workspace.ownerUserId,
      joinedAt: m.createdAt.toISOString(),
      lastActiveAt: m.lastActiveAt?.toISOString() ?? null,
    };
  });
  const rank = (m: (typeof rows)[number]) => (m.isPrimaryOwner ? 0 : (ROLE_RANK[m.role?.slug ?? ""] ?? 3));
  return rows.sort((a, b) => rank(a) - rank(b) || (a.name ?? a.email).localeCompare(b.name ?? b.email, "en", { sensitivity: "base" }));
}

let trackedSince: Promise<string | null> | undefined;
/**
 * When Last active started being recorded: the time its migration was applied here. Members who joined before it and
 * have no record show "Not recorded yet"; those who joined after show "Never" (owner's answer, Q5). Read once per
 * server process.
 */
export function lastActiveSince() {
  // Don't rename or squash this migration folder: its name is read here, and a mismatch makes every member without a
  // record show "Not recorded yet".
  trackedSince ??= prisma
    .$queryRaw<{ finished_at: Date | null }[]>`SELECT "finished_at" FROM "_prisma_migrations" WHERE "migration_name" = '20261208100100_member_last_active' AND "rolled_back_at" IS NULL ORDER BY "finished_at" DESC LIMIT 1`
    .then(([row]) => row?.finished_at?.toISOString() ?? null)
    .catch(() => {
      trackedSince = undefined; // try again next time
      return null;
    });
  return trackedSince;
}

/** Owners, counting legacy OWNER rows (no roleId) too. */
export const OWNER_MEMBER = { OR: [{ roleRef: { isSystem: true, slug: "owner" } }, { roleId: null, role: "OWNER" }] } satisfies Prisma.WorkspaceMemberWhereInput;
async function ownerCount(workspaceId: string, db: Prisma.TransactionClient = prisma) {
  return db.workspaceMember.count({ where: { workspaceId, ...OWNER_MEMBER } });
}

async function assertNotPrimaryOwner(workspaceId: string, userId: string, db: Prisma.TransactionClient = prisma) {
  const ws = await db.workspace.findUnique({ where: { id: workspaceId }, select: { ownerUserId: true } });
  if (ws?.ownerUserId === userId) {
    throw new AccountFlowError("The primary owner can't be changed or removed. They can hand primary ownership to another member first.", 409);
  }
}

/**
 * The actor's workspace role, read under the lock. The route checked members.manage before it: someone removed or
 * demoted while their request waited can't finish it.
 */
async function actingManager(workspaceId: string, actorUserId: string) {
  const role = (await memberRole(workspaceId, actorUserId))?.role;
  if (!role || !rolePermissions(role).includes("members.manage")) throw new AccountFlowError("You can't manage members in this workspace.", 403);
  return role;
}

/**
 * Closes a person's open invitations in the workspace when they are removed or given another role: an old link must not
 * bring them back, or hand them more than they were left with. Expired ones keep their status.
 */
async function closeOpenInvitations(tx: Prisma.TransactionClient, workspaceId: string, userId: string) {
  const { email } = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
  const now = new Date();
  const { count } = await tx.invitation.updateMany({ where: { workspaceId, email: normEmail(email), ...invitationStatusWhere(now).PENDING }, data: { revokedAt: now } });
  return count;
}

export async function changeMemberRole(workspaceId: string, actorUserId: string, memberId: string, roleId: string) {
  const { updated, member, current, role, invitationsClosed } = await prisma.$transaction(async (tx) => {
    await lockWorkspace(tx, workspaceId);
    const member = await tx.workspaceMember.findFirst({ where: { id: memberId, workspaceId } });
    if (!member) throw new AccountFlowError("Member not found", 404);
    await assertNotPrimaryOwner(workspaceId, member.userId, tx);
    const role = await prisma.role.findFirst({ where: { id: roleId, workspaceId, scope: "WORKSPACE" } });
    if (!role) throw new AccountFlowError("Pick a workspace role", 404);
    const current = await memberRole(workspaceId, member.userId);
    // Your own role (owner's answers): the one change allowed is an Owner stepping down to a lower role; the last-owner
    // guard below still applies. Every other change is made by another owner or admin.
    if (member.userId === actorUserId && !(current?.role?.slug === "owner" && role.slug !== "owner")) {
      throw new AccountFlowError("You can't change your own role. Ask another owner or admin.", 403, { code: "member.selfRole" });
    }
    const actor = await actingManager(workspaceId, actorUserId);
    // Only someone who manages the workspace gives or takes away a role that does (Owner, or one holding the key).
    if ((managesWorkspace(role) || managesWorkspace(current?.role)) && !managesWorkspace(actor)) {
      throw new AccountFlowError("Only owners can change ownership", 409);
    }
    await assertCanGive(workspaceId, actorUserId, role);
    // Built-in Owners only: a custom role can lose the key, which would leave a workspace nobody manages.
    if (current?.role?.slug === "owner" && role.slug !== "owner" && (await ownerCount(workspaceId, tx)) <= 1) {
      throw new AccountFlowError("A workspace needs at least one owner", 409);
    }
    const updated = await tx.workspaceMember.update({ where: { id: member.id }, data: { roleId: role.id } });
    const invitationsClosed = member.roleId === role.id ? 0 : await closeOpenInvitations(tx, workspaceId, member.userId);
    return { updated, member, current, role, invitationsClosed };
  });
  // Role change takes effect immediately: permissions are read per request.
  await audit(workspaceId, actorUserId, "member.role_changed", member.id, {
    userId: member.userId,
    from: current?.role?.slug ?? null,
    to: role.slug,
    invitationsClosed,
  });
  return updated;
}

export async function removeMember(workspaceId: string, actorUserId: string, memberId: string) {
  const { member, invitationsClosed } = await prisma.$transaction(async (tx) => {
    await lockWorkspace(tx, workspaceId);
    const member = await tx.workspaceMember.findFirst({ where: { id: memberId, workspaceId } });
    if (!member) throw new AccountFlowError("Member not found", 404);
    await assertNotPrimaryOwner(workspaceId, member.userId, tx);
    const current = await memberRole(workspaceId, member.userId);
    const actor = await actingManager(workspaceId, actorUserId);
    if (managesWorkspace(current?.role) && !managesWorkspace(actor)) throw new AccountFlowError("Only owners can remove an owner", 409);
    if (current?.role?.slug === "owner" && (await ownerCount(workspaceId, tx)) <= 1) throw new AccountFlowError("A workspace needs at least one owner", 409);
    await tx.brandMember.deleteMany({ where: { workspaceId, userId: member.userId } });
    await tx.workspaceMember.delete({ where: { id: member.id } });
    // Their weekly digests hold this workspace's figures: gone with them (a queued email is skipped at send).
    await tx.digest.deleteMany({ where: { workspaceId, userId: member.userId } });
    // Their cloned voices leave with them: archived, and deleted at ElevenLabs by a job queued in this transaction.
    await archiveMemberClones(tx, workspaceId, member.userId, actorUserId);
    return { member, invitationsClosed: await closeOpenInvitations(tx, workspaceId, member.userId) };
  });
  await audit(workspaceId, actorUserId, "member.removed", member.id, { userId: member.userId, invitationsClosed });
}

/** Only the primary owner can hand primary ownership over; the new primary owner becomes an Owner. The old one stays Owner. */
export async function transferPrimaryOwnership(workspaceId: string, actorUserId: string, memberId: string) {
  return prisma.$transaction(async (tx) => {
    // Row lock: two hand-overs at once can't both pass the check.
    const [ws] = await tx.$queryRaw<{ ownerUserId: string | null }[]>`SELECT "ownerUserId" FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE`;
    if (ws?.ownerUserId !== actorUserId) throw new AccountFlowError("Only the primary owner can hand primary ownership over", 409);
    const member = await tx.workspaceMember.findFirst({ where: { id: memberId, workspaceId } });
    if (!member) throw new AccountFlowError("Member not found", 404);
    if (member.userId === actorUserId) throw new AccountFlowError("You're already the primary owner", 409);
    const owner = await tx.role.findUniqueOrThrow({ where: { workspaceId_slug: { workspaceId, slug: "owner" } } });
    await tx.workspaceMember.update({ where: { id: member.id }, data: { role: "OWNER", roleId: owner.id } });
    await tx.workspace.update({ where: { id: workspaceId }, data: { ownerUserId: member.userId } });
    await tx.auditEvent.create({
      data: { workspaceId, actorUserId, action: "workspace.primary_owner_transferred", entityType: "Workspace", entityId: workspaceId, metadata: { from: actorUserId, to: member.userId } },
    });
  });
}

export const INVITATION_STATUSES = ["PENDING", "ACCEPTED", "EXPIRED", "REVOKED", "REPLACED"] as const;
export type InvitationStatus = (typeof INVITATION_STATUSES)[number];
export const INVITATION_PAGE_SIZE = 50;

type StatusFields = { acceptedAt: Date | null; revokedAt: Date | null; replacedById: string | null; expiresAt: Date };

/** The one status rule. Accept and revoke exclude each other through their own claims (acceptedAt/revokedAt null). */
export function invitationStatus(r: StatusFields, now: Date): InvitationStatus {
  if (r.acceptedAt) return "ACCEPTED";
  if (r.replacedById) return "REPLACED";
  if (r.revokedAt) return "REVOKED";
  if (r.expiresAt < now) return "EXPIRED";
  return "PENDING";
}

/** invitationStatus as Prisma filters: each row matches exactly one (tests/db/invitations-pages.db.test.ts). */
export function invitationStatusWhere(now: Date): Record<InvitationStatus, Prisma.InvitationWhereInput> {
  return {
    PENDING: { acceptedAt: null, revokedAt: null, expiresAt: { gte: now } },
    EXPIRED: { acceptedAt: null, revokedAt: null, expiresAt: { lt: now } },
    ACCEPTED: { acceptedAt: { not: null } },
    REVOKED: { acceptedAt: null, revokedAt: { not: null }, replacedById: null },
    REPLACED: { acceptedAt: null, replacedById: { not: null } },
  };
}

/** A LIKE pattern that matches `q` literally (Prisma's `contains` doesn't escape % and _). */
const likeEscape = (q: string) => q.replace(/[\\%_]/g, (c) => `\\${c}`);

const invitationInclude = { role: { select: { id: true, name: true } }, brand: { select: { displayName: true } } } as const;
type InvitationRow = Prisma.InvitationGetPayload<{ include: typeof invitationInclude }>;

async function inviterNames(rows: { invitedByUserId: string | null }[]) {
  const ids = [...new Set(rows.map((r) => r.invitedByUserId).filter(Boolean))] as string[];
  const users = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } }) : [];
  return new Map(users.map((u) => [u.id, u.name ?? u.email]));
}

/** The invitation as the API gives it: an explicit field map, never the row (it holds tokenHash). */
function invitationDto(r: InvitationRow, now: Date, inviters: Map<string, string>, emailStatus: EmailStatus | null) {
  return {
    id: r.id,
    email: r.email,
    role: { id: r.role.id, name: r.role.name },
    project: r.brand?.displayName ?? null,
    status: invitationStatus(r, now),
    createdAt: r.createdAt.toISOString(),
    expiresAt: r.expiresAt.toISOString(),
    acceptedAt: r.acceptedAt?.toISOString() ?? null,
    revokedAt: r.revokedAt?.toISOString() ?? null,
    invitedBy: (r.invitedByUserId && inviters.get(r.invitedByUserId)) || null,
    emailStatus,
  };
}
export type InvitationDto = ReturnType<typeof invitationDto>;

/** One invitation of the workspace as the API gives it, with its email's status. */
export async function invitationById(workspaceId: string, id: string) {
  const row = await prisma.invitation.findFirstOrThrow({ where: { id, workspaceId }, include: invitationInclude });
  const now = new Date();
  const emails = await inviteEmailStatuses([{ id: row.id, email: row.email, createdAt: row.createdAt.toISOString() }]);
  return invitationDto(row, now, await inviterNames([row]), emails.get(row.id) ?? null);
}

/**
 * Without `opts` (EC2's web and the mobile app): today's list, newest first, up to 200, Replaced shown as Revoked.
 * With `opts`: one page of 50 for a status (or all) and an email search, plus every status's count for the same search.
 * Ceiling: offset pages are fine to ~10,000 invitations per workspace; past that, keyset on (createdAt, id) (the
 * [workspaceId, createdAt] index serves both).
 */
export function listInvitations(workspaceId: string): Promise<LegacyInvitation[]>;
export function listInvitations(workspaceId: string, opts: { page: number; status?: InvitationStatus; q?: string }): Promise<InvitationPage>;
export async function listInvitations(workspaceId: string, opts?: { page: number; status?: InvitationStatus; q?: string }) {
  const now = new Date();
  if (!opts) {
    const rows = await prisma.invitation.findMany({ where: { workspaceId }, include: invitationInclude, orderBy: { createdAt: "desc" }, take: 200 });
    const inviters = await inviterNames(rows);
    return rows.map((r) => {
      const status = invitationStatus(r, now);
      return {
        id: r.id,
        email: r.email,
        role: { id: r.role.id, name: r.role.name },
        project: r.brand?.displayName ?? null,
        // Older clients know no Replaced: to them it is the revocation it also is.
        status: status === "REPLACED" ? "REVOKED" : status,
        expiresAt: r.expiresAt.toISOString(),
        createdAt: r.createdAt.toISOString(),
        invitedBy: (r.invitedByUserId && inviters.get(r.invitedByUserId)) || null,
      };
    }) satisfies LegacyInvitation[];
  }

  const q = opts.q?.trim().toLowerCase() || null;
  const like = q && `%${likeEscape(q)}%`;
  const where: Prisma.InvitationWhereInput = {
    workspaceId,
    ...(opts.status && invitationStatusWhere(now)[opts.status]),
    // Emails are stored lower-case (normEmail); the pattern is escaped, so ILIKE's wildcards are only ours.
    ...(q && { email: { contains: likeEscape(q), mode: "insensitive" } }),
  };
  const [rows, [c]] = await Promise.all([
    prisma.invitation.findMany({
      where,
      include: invitationInclude,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (opts.page - 1) * INVITATION_PAGE_SIZE,
      take: INVITATION_PAGE_SIZE,
    }),
    // One query for every count, with the same `now` as the list: a row can't be counted Pending and listed Expired.
    prisma.$queryRaw<Record<"ALL" | InvitationStatus, number>[]>`
      SELECT
        COUNT(*)::int AS "ALL",
        COUNT(*) FILTER (WHERE "acceptedAt" IS NULL AND "revokedAt" IS NULL AND "expiresAt" >= ${now})::int AS "PENDING",
        COUNT(*) FILTER (WHERE "acceptedAt" IS NULL AND "revokedAt" IS NULL AND "expiresAt" < ${now})::int AS "EXPIRED",
        COUNT(*) FILTER (WHERE "acceptedAt" IS NOT NULL)::int AS "ACCEPTED",
        COUNT(*) FILTER (WHERE "acceptedAt" IS NULL AND "revokedAt" IS NOT NULL AND "replacedById" IS NULL)::int AS "REVOKED",
        COUNT(*) FILTER (WHERE "acceptedAt" IS NULL AND "replacedById" IS NOT NULL)::int AS "REPLACED"
      FROM "Invitation"
      WHERE "workspaceId" = ${workspaceId} AND (${like}::text IS NULL OR "email" ILIKE ${like})`,
  ]);
  const counts = { ALL: c!.ALL, PENDING: c!.PENDING, ACCEPTED: c!.ACCEPTED, EXPIRED: c!.EXPIRED, REVOKED: c!.REVOKED, REPLACED: c!.REPLACED };
  const [inviters, emails] = await Promise.all([
    inviterNames(rows),
    // Only the page's Pending rows show a delivery line.
    inviteEmailStatuses(rows.filter((r) => invitationStatus(r, now) === "PENDING").map((r) => ({ id: r.id, email: r.email, createdAt: r.createdAt.toISOString() }))),
  ]);
  return {
    invitations: rows.map((r) => invitationDto(r, now, inviters, emails.get(r.id) ?? null)),
    page: opts.page,
    pageSize: INVITATION_PAGE_SIZE,
    total: counts[opts.status ?? "ALL"],
    counts,
  } satisfies InvitationPage;
}

export type LegacyInvitation = {
  id: string;
  email: string;
  role: { id: string; name: string };
  project: string | null;
  status: Exclude<InvitationStatus, "REPLACED">;
  expiresAt: string;
  createdAt: string;
  invitedBy: string | null;
};
export type InvitationPage = {
  invitations: InvitationDto[];
  page: number;
  pageSize: number;
  total: number;
  counts: Record<"ALL" | InvitationStatus, number>;
};

export async function revokeInvitation(workspaceId: string, actorUserId: string, id: string) {
  const res = await prisma.invitation.updateMany({
    where: { id, workspaceId, acceptedAt: null, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (res.count === 0) throw new AccountFlowError("Invitation not found or no longer pending", 404);
  await audit(workspaceId, actorUserId, "invitation.revoked", id, {});
}

async function audit(workspaceId: string, actorUserId: string, action: string, entityId: string, metadata: object) {
  await prisma.auditEvent.create({
    data: {
      workspaceId,
      actorUserId,
      action,
      entityType: action.split(".")[0],
      entityId,
      metadata: metadata as Prisma.InputJsonValue,
    },
  });
}

