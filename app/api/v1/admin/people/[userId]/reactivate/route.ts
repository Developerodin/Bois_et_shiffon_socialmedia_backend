import { actionResult, adminAction } from "@/server/api/admin-action";
import { kickRunner } from "@/server/jobs/runner";
import { reactivatePerson } from "@/server/services/platform-people";

// Queued work runs after the response (kickRunner); give it room to finish.
export const maxDuration = 300;

/** Platform admin → reactivate a suspended account, and e-mail the person that it works again. The answer says if that mail could be queued. */
export async function POST(request: Request, context: { params: Promise<{ userId: string }> }) {
  const admin = await adminAction(request);
  if (admin instanceof Response) return admin;
  const { userId } = await context.params;
  return actionResult(async () => {
    const email = await reactivatePerson(admin, userId);
    kickRunner();
    return { email };
  });
}
