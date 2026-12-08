import { SYSTEM_ROLES } from "@/server/auth/permissions.catalog";
import { hashToken } from "@/server/auth/tokens";
import { prisma } from "@/server/db/prisma";

/** A workspace with its system roles, an owner (also its primary owner) and one project. */
export async function settingsWorkspace(slug: string) {
  const owner = await prisma.user.create({ data: { email: `owner@${slug}.test`, name: "Olive Owner", status: "ACTIVE" } });
  const ws = (await prisma.workspace.create({ data: { name: "W", slug, ownerUserId: owner.id } })).id;
  await prisma.role.createMany({ data: SYSTEM_ROLES.map((r) => ({ ...r, workspaceId: ws, isSystem: true })) });
  const roles = Object.fromEntries((await prisma.role.findMany({ where: { workspaceId: ws } })).map((r) => [r.slug, r.id])) as Record<string, string>;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner.id, roleId: roles.owner! } });
  const brand = await prisma.brand.create({ data: { workspaceId: ws, slug: `${slug}-b`, displayName: "Project B" } });
  return { ws, roles, owner, brandId: brand.id };
}

/** A member of `ws` with a workspace role (slug). */
export async function addMember(ws: string, roles: Record<string, string>, email: string, slug: string, name?: string) {
  const user = await prisma.user.create({ data: { email, name: name ?? null, status: "ACTIVE" } });
  const member = await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: user.id, roleId: roles[slug]! } });
  return { user, member };
}

/** An invitation row written directly; `token` is its raw token. */
export async function invitationRow(
  ws: string,
  roleId: string,
  email: string,
  invitedByUserId: string,
  extra: { brandId?: string; expiresAt?: Date; acceptedAt?: Date; revokedAt?: Date; replacedById?: string; createdAt?: Date } = {},
) {
  const token = `tok-${email}-${Math.random()}`;
  const row = await prisma.invitation.create({
    data: { workspaceId: ws, email, roleId, tokenHash: hashToken(token), expiresAt: extra.expiresAt ?? new Date(Date.now() + 86_400_000), invitedByUserId, ...extra },
  });
  return { row, token };
}
