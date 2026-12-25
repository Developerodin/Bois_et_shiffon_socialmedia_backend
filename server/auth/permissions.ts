import type { Prisma } from "@prisma/client";
import { AccessDeniedError } from "@/server/auth/errors";
import {
  CLIENT_KEY,
  CLIENT_REVIEWER,
  LEGACY_ROLE_SLUG,
  rolePermissions,
  SYSTEM_ROLES,
  type PermissionKey,
} from "@/server/auth/permissions.catalog";
import { prisma } from "@/server/db/prisma";
import { memoRead } from "@/server/auth/read-memo";
import { READ_KEY, type DataSourceKind } from "@/shared";

/**
 * Authorization engine: effective permissions on a project (brand) = workspace role ∪ that
 * project's role. Owner/Admin carry every project permission in their workspace role, so they
 * reach every project; a Member reaches only projects with a BrandMember grant.
 * ponytail: computed per request (2 small indexed queries); cache by role
 * updatedAt if it shows up in traces.
 */
export type Db = Prisma.TransactionClient | typeof prisma;

export async function ensureSystemRoles(workspaceId: string, db: Db = prisma) {
  for (const r of SYSTEM_ROLES) {
    await db.role.upsert({
      where: { workspaceId_slug: { workspaceId, slug: r.slug } },
      // Owners may have edited a built-in role's permissions: keep them (Owner and Admin read theirs from code anyway).
      update: { name: r.name, description: r.description, scope: r.scope, isSystem: true },
      create: { workspaceId, slug: r.slug, name: r.name, description: r.description, scope: r.scope, permissions: r.permissions, isSystem: true },
    });
  }
}

/**
 * The member's workspace role (DB role, or legacy enum mapped to a system role).
 * `db`, here and below: inside a transaction pass its client. Reading through the pool instead takes a second
 * connection, and enough transactions at once then wait for each other.
 */
export async function memberRole(workspaceId: string, userId: string, db: Db = prisma) {
  // Inside withReadMemo (/me/shell) one read per workspace and user serves every helper; a transaction's db never shares.
  return db === prisma ? memoRead(`memberRole:${workspaceId}:${userId}`, () => readMemberRole(workspaceId, userId, db)) : readMemberRole(workspaceId, userId, db);
}

async function readMemberRole(workspaceId: string, userId: string, db: Db) {
  const member = await db.workspaceMember.findUnique({
    where: { workspaceId_userId: { workspaceId, userId } },
    include: { roleRef: true },
  });
  if (!member) return null;
  if (member.roleRef) return { member, role: member.roleRef };
  const role = await db.role.findUnique({
    where: { workspaceId_slug: { workspaceId, slug: LEGACY_ROLE_SLUG[member.role] } },
  });
  return { member, role };
}

export async function effectivePermissions(
  workspaceId: string,
  userId: string,
  brandId?: string,
  db: Db = prisma,
): Promise<Set<PermissionKey>> {
  return permissionsOf(await memberRole(workspaceId, userId, db), workspaceId, userId, brandId, undefined, db);
}

/** effectivePermissions from a memberRole already read (one query less for a caller that needed the member anyway). */
export async function permissionsOf(
  found: Awaited<ReturnType<typeof memberRole>>,
  workspaceId: string,
  userId: string,
  brandId?: string,
  /** brandGrant already read (in parallel with the member, by brandAccess), or just its role; undefined reads it here. */
  preread?: { role: Parameters<typeof rolePermissions>[0] } | null,
  db: Db = prisma,
): Promise<Set<PermissionKey>> {
  if (!found?.role) return new Set();
  const perms = new Set(rolePermissions(found.role) as PermissionKey[]);
  if (!brandId) return perms;

  const grant = preread === undefined ? await brandGrant(workspaceId, brandId, userId, db) : preread;
  for (const p of grant ? rolePermissions(grant.role) : []) perms.add(p as PermissionKey);
  return perms;
}

/** The user's project grant on a brand (BrandMember + its role), or null. */
export function brandGrant(workspaceId: string, brandId: string, userId: string, db: Db = prisma) {
  const read = () => db.brandMember.findFirst({ where: { brandId, workspaceId, userId }, include: { role: true } });
  return db === prisma ? memoRead(`brandGrant:${workspaceId}:${brandId}:${userId}`, read) : read();
}

/** The built-in Client reviewer role (a custom role that happens to use the slug isn't one). */
export const isBuiltInClientRole = (role: { isSystem: boolean; slug: string }) => role.isSystem && role.slug === CLIENT_REVIEWER;
/** A client grant: a project grant whose role holds CLIENT_KEY (the built-in Client reviewer does). clientRoleSql (server/tasks/access.ts) is the same rule in SQL. */
export const isClientGrant = (role: { permissions: string[] }) => role.permissions.includes(CLIENT_KEY);
/** The same rule as a Prisma filter on Role (`NOT: CLIENT_GRANT_WHERE` leaves client grants out). It and isClientGrant must change together. */
export const CLIENT_GRANT_WHERE = { permissions: { has: CLIENT_KEY } } satisfies Prisma.RoleWhereInput;
/**
 * THE client rule: someone is a client on a brand when their grant there is a client grant and their workspace role
 * doesn't approve content (else they approve as staff). brandAccess, the task reads and the people lists all use it;
 * isClientOn (server/tasks/access.ts) and clientMemberSql are the same rule as a query.
 */
export const isClientMember = (clientGrant: boolean, workspacePerms: readonly string[]) => clientGrant && !workspacePerms.includes("content.approve");

/** The keys an AD_ALERT notice needs on its brand, now: who is notified (keyHolders) and who sees it (visibleNotificationsSql). */
export const AD_ALERT_KEYS = ["brand.read", "ads.read"] as const satisfies readonly PermissionKey[];
/** The keys a SEO_ALERT notice needs on its brand, now (as AD_ALERT_KEYS): the Search tab's read key. */
export const SEO_ALERT_KEYS = ["brand.read", "analytics.read"] as const satisfies readonly PermissionKey[];
/** The keys a WORKFLOW notice needs on its brand, now (as AD_ALERT_KEYS): what opening the workflow needs (GET content-workflows/[id]). */
export const WORKFLOW_NOTICE_KEYS = ["brand.read", "agents.read"] as const satisfies readonly PermissionKey[];
/** The keys an ACCOUNT_PROBLEM notice needs on its brand, now (as AD_ALERT_KEYS): reconnecting an account. */
export const PROBLEM_NOTICE_KEYS = ["brand.read", "integrations.manage"] as const satisfies readonly PermissionKey[];
/**
 * The keys a REVIEW_ALERT notice (a 1–2 star Google review) needs on its brand, now (as AD_ALERT_KEYS): the workspace's
 * owners (workspace.manage, which no client grant carries) who may read reviews (/reviews needs inbox.read).
 */
export const REVIEW_ALERT_KEYS = ["brand.read", "inbox.read", "workspace.manage"] as const satisfies readonly PermissionKey[];
/** The keys a REVIEW_REPLY notice (drafts waiting, drafts not written) needs on its brand, now: who may read and send replies. */
export const REVIEW_REPLY_KEYS = ["brand.read", "inbox.read", "publish.execute"] as const satisfies readonly PermissionKey[];
/** The same for one shown on a sync's own page: that page's key too. `place`: a ProblemPlace. */
export const problemNoticeKeys = (place: string): readonly PermissionKey[] => (place in READ_KEY ? [...PROBLEM_NOTICE_KEYS, READ_KEY[place as DataSourceKind]] : PROBLEM_NOTICE_KEYS);

/**
 * Does someone hold every one of `keys` on a brand? Their workspace role's keys ∪ their project grant's (as
 * effectivePermissions); without a workspace role (null), never: a grant counts only for someone with one.
 */
export function holdsAll(rolePerms: readonly string[] | null | undefined, grantPerms: readonly string[], keys: readonly PermissionKey[]) {
  if (!rolePerms) return false;
  return keys.every((k) => rolePerms.includes(k) || grantPerms.includes(k));
}

/**
 * Who holds every one of `keys` on this brand: workspace members (their DB role, or the legacy enum's role) with
 * role ∪ grant holding them all (holdsAll). `brandId` null: by their workspace role alone. `clients`: count a client reviewer's grant (permissionsOf does; the
 * "other staff member" rules don't). `activeOnly`: only active, not deleted people. Three queries, computed in memory;
 * never `Role.permissions { has }`, a possibly stale stored copy (Owner and Admin are read from code).
 * ponytail: reads every member of the workspace; a joined query if workspaces get large.
 */
export async function keyHolders(db: Db, workspaceId: string, brandId: string | null, keys: readonly PermissionKey[], opts: { clients: boolean; activeOnly: boolean }) {
  const role = { select: { isSystem: true, slug: true, permissions: true } } as const;
  const [members, legacy, grants] = await Promise.all([
    db.workspaceMember.findMany({
      where: { workspaceId, ...(opts.activeOnly ? { user: { status: "ACTIVE", deletedAt: null } } : {}) },
      select: { userId: true, role: true, roleRef: role },
    }),
    db.role.findMany({ where: { workspaceId, slug: { in: Object.values(LEGACY_ROLE_SLUG) } }, select: { isSystem: true, slug: true, permissions: true } }),
    brandId === null ? [] : db.brandMember.findMany({ where: { workspaceId, brandId }, select: { userId: true, role } }),
  ]);
  const legacyPerms = new Map(legacy.map((r) => [r.slug, rolePermissions(r)]));
  const grantOf = new Map(grants.filter((g) => opts.clients || !isClientGrant(g.role)).map((g) => [g.userId, rolePermissions(g.role)]));
  return members
    .filter((m) => holdsAll(m.roleRef ? rolePermissions(m.roleRef) : legacyPerms.get(LEGACY_ROLE_SLUG[m.role]), grantOf.get(m.userId) ?? [], keys))
    .map((m) => m.userId);
}

/**
 * Does someone other than `userId` hold `key` on this brand? A client reviewer's grant doesn't count: clients are never
 * the "other" staff member. Nobody is filtered out for being inactive (as before keyHolders).
 */
export async function hasOtherHolder(workspaceId: string, brandId: string, userId: string, key: PermissionKey) {
  return (await keyHolders(prisma, workspaceId, brandId, [key], { clients: false, activeOnly: false })).some((id) => id !== userId);
}

/** Whoever holds this on a brand runs the project, so they may approve what they wrote themselves. */
export const OWN_WORK_KEY = "project.members.manage" satisfies PermissionKey;

/**
 * Can someone other than `userId` approve this brand's content? A one-person business can't follow a four-eyes rule.
 * A client reviewer's approval doesn't count here: staff can still approve their own post when only the client could.
 */
export const hasOtherApprover = (workspaceId: string, brandId: string, userId: string) =>
  hasOtherHolder(workspaceId, brandId, userId, "content.approve");

/**
 * Does an active `userId` hold `key` on the brand as staff: through their workspace role or a project grant that is not
 * the client-reviewer role? Two indexed lookups (the same rule as brandOwners, for one person). Unlike
 * effectivePermissions it reads only DB roles (roleRef), not the legacy enum, as the owner pickers do.
 */
export async function brandMemberPerms(db: Db, scope: { workspaceId: string; brandId: string }, userId: string, key: PermissionKey) {
  const user = { status: "ACTIVE" as const, deletedAt: null };
  const [viaWorkspace, viaGrant] = await Promise.all([
    db.workspaceMember.findFirst({ where: { workspaceId: scope.workspaceId, userId, roleRef: { permissions: { has: key } }, user }, select: { id: true } }),
    db.brandMember.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, userId, role: { permissions: { has: key }, NOT: CLIENT_GRANT_WHERE }, user }, select: { id: true } }),
  ]);
  return !!viaWorkspace || !!viaGrant;
}

export async function requirePermission(
  workspaceId: string,
  userId: string,
  permission: PermissionKey,
  brandId?: string,
) {
  const perms = await effectivePermissions(workspaceId, userId, brandId);
  if (!perms.has(permission)) {
    throw new AccessDeniedError(`Missing permission ${permission}`);
  }
}
