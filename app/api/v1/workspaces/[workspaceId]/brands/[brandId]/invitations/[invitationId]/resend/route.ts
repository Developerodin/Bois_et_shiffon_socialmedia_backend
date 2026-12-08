import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { fromAccessError } from "@/server/api/http-error";
import { accountErrorResponse } from "@/server/api/workspace-route";
import { kickRunner } from "@/server/jobs/runner";
import { resendInvitation } from "@/server/services/accounts";
import { invitationById } from "@/server/services/workspace-admin";

// Queued work runs after the response (kickRunner); give it room to finish.
export const maxDuration = 300;

/** Resend one of this project's invitations. */
export async function POST(request: Request, context: { params: Promise<BrandRouteParams & { invitationId: string }> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "project.members.manage");
    if (scope instanceof Response) return scope;
    const { invitationId } = await context.params;
    const { invitation, inviteUrl, emailDelivery } = await resendInvitation({ workspaceId: scope.workspaceId, brandId: scope.brandId, invitationId, actorUserId: scope.userId });
    kickRunner(); // sends the email
    return Response.json({ invitation: await invitationById(scope.workspaceId, invitation.id), inviteUrl, emailDelivery }, { status: 201 });
  } catch (error) {
    return accountErrorResponse(error) ?? fromAccessError(error);
  }
}
