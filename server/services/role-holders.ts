import { AccessDeniedError } from "@/server/auth/errors";
import { effectivePermissions } from "@/server/auth/permissions";
import { prisma } from "@/server/db/prisma";
import { listAccessibleBrands } from "@/server/services/brands";
import { AccountFlowError } from "@/server/services/accounts";

/** Names listed at most, over all projects; `total` and the per-project counts still count everyone. */
const PEOPLE_CAP = 50;

/**
 * Who holds a role (A17, S4). Names and emails need `members.read`; `roles.manage` without it gets counts only (no
 * `people` key at all); anyone else 403. A project role lists only the projects the caller can open; holders only on
 * other projects are a number (`otherPeople`), never named. Every query is scoped by `workspaceId`.
 */
export async function roleHolders(workspaceId: string, callerUserId: string, roleId: string) {
  const perms = await effectivePermissions(workspaceId, callerUserId);
  const names = perms.has("members.read");
  if (!names && !perms.has("roles.manage")) throw new AccessDeniedError("Missing permission members.read or roles.manage");
  const role = await prisma.role.findFirst({ where: { id: roleId, workspaceId }, select: { id: true, scope: true } });
  if (!role) throw new AccountFlowError("Role not found", 404);

  if (role.scope === "WORKSPACE") {
    const where = { workspaceId, roleId: role.id };
    if (!names) return { total: await prisma.workspaceMember.count({ where }) };
    const [total, rows] = await Promise.all([
      prisma.workspaceMember.count({ where }),
      prisma.workspaceMember.findMany({
        where,
        select: { id: true, user: { select: { name: true, email: true } } },
        orderBy: [{ user: { name: "asc" } }, { user: { email: "asc" } }],
        take: PEOPLE_CAP,
      }),
    ]);
    return { total, people: rows.map((m) => ({ memberId: m.id, ...m.user })) };
  }

  const brands = await listAccessibleBrands(workspaceId, callerUserId);
  const visibleIds = brands.map((b) => b.id);
  const [[counts], perBrand, rows] = await Promise.all([
    prisma.$queryRaw<{ overall: number; visible: number }[]>`
      SELECT COUNT(DISTINCT "userId")::int AS overall,
             COUNT(DISTINCT "userId") FILTER (WHERE "brandId" = ANY(${visibleIds}::text[]))::int AS visible
      FROM "BrandMember" WHERE "workspaceId" = ${workspaceId} AND "roleId" = ${role.id}`,
    prisma.brandMember.groupBy({
      by: ["brandId"],
      where: { workspaceId, roleId: role.id, brandId: { in: visibleIds } },
      _count: { _all: true },
    }),
    names
      ? prisma.brandMember.findMany({
          where: { workspaceId, roleId: role.id, brandId: { in: visibleIds } },
          select: { id: true, brandId: true, user: { select: { name: true, email: true } } },
          orderBy: [{ brand: { displayName: "asc" } }, { user: { name: "asc" } }, { user: { email: "asc" } }],
          take: PEOPLE_CAP,
        })
      : Promise.resolve([]),
  ]);
  // One grant per person per project (@@unique([brandId, userId])), so a project's grant count is its people count.
  const count = new Map(perBrand.map((g) => [g.brandId, g._count._all]));
  const projects = brands
    .filter((b) => count.has(b.id))
    .map((b) => ({
      brandId: b.id,
      brandName: b.displayName,
      count: count.get(b.id)!,
      ...(names && {
        people: rows.filter((r) => r.brandId === b.id).map((r) => ({ grantId: r.id, ...r.user })),
      }),
    }));
  return { total: counts?.overall ?? 0, projects, otherPeople: (counts?.overall ?? 0) - (counts?.visible ?? 0) };
}
