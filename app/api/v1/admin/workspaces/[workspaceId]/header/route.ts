import type { AdminWorkspaceHeader } from "@/shared";
import { adminOnly, notFoundResponse, wire } from "@/server/api/admin-route";
import { prisma } from "@/server/db/prisma";
import { recordWorkspaceView } from "@/server/services/platform-admin";

/** Platform admin → what the workspace pages' shared header and tab row show. Reading it records that the admin opened the workspace. */
export async function GET(request: Request, context: { params: Promise<{ workspaceId: string }> }) {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  const { workspaceId } = await context.params;
  const [ws] = await Promise.all([
    prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { name: true, createdAt: true, owner: { select: { email: true } }, _count: { select: { members: true, brands: true, roles: true } } },
    }),
    recordWorkspaceView(workspaceId, admin),
  ]);
  if (!ws) return notFoundResponse();
  return Response.json(wire(ws) satisfies AdminWorkspaceHeader);
}
