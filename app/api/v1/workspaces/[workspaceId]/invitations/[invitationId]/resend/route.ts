import { workspaceHandler } from "@/server/api/workspace-route";
import { kickRunner } from "@/server/jobs/runner";
import { resendInvitation } from "@/server/services/accounts";
import { invitationById } from "@/server/services/workspace-admin";

// Queued work runs after the response (kickRunner); give it room to finish.
export const maxDuration = 300;

type P = { workspaceId: string; invitationId: string };

/** Resend any invitation of the workspace, project ones included (the same reach as revoking it). */
export const POST = workspaceHandler<P>("invitations.manage", async (_req, { workspaceId, userId }, { invitationId }) => {
  const { invitation, inviteUrl, emailDelivery } = await resendInvitation({ workspaceId, invitationId, actorUserId: userId });
  kickRunner(); // sends the email
  return Response.json({ invitation: await invitationById(workspaceId, invitation.id), inviteUrl, emailDelivery }, { status: 201 });
});
