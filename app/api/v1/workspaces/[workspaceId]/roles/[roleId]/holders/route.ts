import { workspaceHandler } from "@/server/api/workspace-route";
import { roleHolders } from "@/server/services/role-holders";

type P = { workspaceId: string; roleId: string };

/** Who holds a role: names with members.read, counts only with roles.manage alone (roleHolders' second gate). */
export const GET = workspaceHandler<P>("roles.read", async (_req, { workspaceId, userId }, { roleId }) =>
  Response.json(await roleHolders(workspaceId, userId, roleId)),
);
