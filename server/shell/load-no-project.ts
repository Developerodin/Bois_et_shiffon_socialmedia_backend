import type { ShellResponse } from "@/shared";
import { keyHolders } from "@/server/auth/permissions";
import { isHiddenName } from "@/server/content/person-name";
import { prisma } from "@/server/db/prisma";

/** The most names a person without a project reads. */
const MAX_HELPERS = 5;

/**
 * Who someone without a project can ask, for /me/shell: the people of this workspace who can add them to one, or who
 * can add the first brand while there is none. Names only, never an address or part of one: whoever has no name, or an
 * address for one, is left out. A former client reads the same names: nothing tells them from a new member.
 */
export async function loadNoProject(workspaceId: string, userId: string): Promise<NonNullable<ShellResponse["noProject"]>> {
  const exists = (await prisma.brand.count({ where: { workspaceId, status: "ACTIVE" } })) > 0;
  const ids = await keyHolders(prisma, workspaceId, null, exists ? ["brand.read", "project.members.manage"] : ["brand.create"], { clients: false, activeOnly: true });
  const people = await prisma.user.findMany({ where: { id: { in: ids, not: userId } }, select: { name: true }, orderBy: { createdAt: "asc" } });
  const names = people.map((p) => p.name?.trim()).filter((name): name is string => !isHiddenName(name));
  return { exists, helpers: names.slice(0, MAX_HELPERS) };
}
