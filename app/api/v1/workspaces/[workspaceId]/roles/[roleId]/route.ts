import { z } from "zod";
import { invalid, workspaceHandler } from "@/server/api/workspace-route";
import { deleteRole, RoleInput, updateRole } from "@/server/services/workspace-admin";

type P = { workspaceId: string; roleId: string };

/** `expectedUpdatedAt`: the role's `updatedAt` when the editor opened it; a newer one answers 409 role.stale. */
const RolePatch = RoleInput.partial().extend({ expectedUpdatedAt: z.string().datetime().optional() });

export const PATCH = workspaceHandler<P>("roles.manage", async (req, { workspaceId, userId }, { roleId }) => {
  const body = RolePatch.safeParse(await req.json().catch(() => null));
  if (!body.success) return invalid(body.error.issues.map((i) => i.message).join("; "));
  const { expectedUpdatedAt, ...input } = body.data;
  const role = await updateRole(workspaceId, userId, roleId, input, expectedUpdatedAt);
  return Response.json({ role });
});

export const DELETE = workspaceHandler<P>("roles.manage", async (_req, { workspaceId, userId }, { roleId }) => {
  await deleteRole(workspaceId, userId, roleId);
  return new Response(null, { status: 204 });
});
