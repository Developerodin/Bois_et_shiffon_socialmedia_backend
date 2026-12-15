import type { AdminWorkspaceDetail } from "@/shared";
import { adminOnly, notFoundResponse, wire } from "@/server/api/admin-route";
import { recordWorkspaceView, workspaceDetail } from "@/server/services/platform-admin";

/** Platform admin → one workspace's people, projects, roles and invitations. Reading it records that the admin opened the workspace. */
export async function GET(request: Request, context: { params: Promise<{ workspaceId: string }> }) {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  const { workspaceId } = await context.params;
  const [d] = await Promise.all([workspaceDetail(workspaceId), recordWorkspaceView(workspaceId, admin)]);
  if (!d) return notFoundResponse();
  return Response.json(wire(d) satisfies AdminWorkspaceDetail);
}
