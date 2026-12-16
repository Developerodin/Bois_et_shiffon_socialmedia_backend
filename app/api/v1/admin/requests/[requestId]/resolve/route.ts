import { actionResult } from "@/server/api/admin-action";
import { adminOnly } from "@/server/api/admin-route";
import { resolveSupportRequest } from "@/server/services/support-requests";

/** Platform admin → mark a reported problem as resolved. Not adminAction: its 30 an hour are for account changes, and clearing a queue would use them up. */
export async function POST(request: Request, context: { params: Promise<{ requestId: string }> }) {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  const { requestId } = await context.params;
  return actionResult(() => resolveSupportRequest(admin, requestId));
}
