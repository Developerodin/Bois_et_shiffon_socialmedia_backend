import { actionResult, adminAction } from "@/server/api/admin-action";
import { kickRunner } from "@/server/jobs/runner";
import { sendPersonPasswordReset } from "@/server/services/platform-people";

// Queued work runs after the response (kickRunner); give it room to finish.
export const maxDuration = 300;

/** Platform admin → e-mail a password reset link to the account's own address. The link is never shown to the admin. */
export async function POST(request: Request, context: { params: Promise<{ userId: string }> }) {
  const admin = await adminAction(request);
  if (admin instanceof Response) return admin;
  const { userId } = await context.params;
  return actionResult(async () => {
    await sendPersonPasswordReset(admin, userId);
    kickRunner();
  });
}
