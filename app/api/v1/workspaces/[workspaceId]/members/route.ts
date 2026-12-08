import { workspaceHandler } from "@/server/api/workspace-route";
import { lastActiveSince, listMembers } from "@/server/services/workspace-admin";

export const GET = workspaceHandler("members.read", async (_req, { workspaceId, userId }) => {
  const [members, since] = await Promise.all([listMembers(workspaceId), lastActiveSince()]);
  return Response.json({ members, me: userId, lastActiveSince: since });
});
