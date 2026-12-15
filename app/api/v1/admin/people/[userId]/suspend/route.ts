import { actionResult, adminAction } from "@/server/api/admin-action";
import { suspendPerson } from "@/server/services/platform-people";

/** Platform admin → suspend an account: signed out everywhere at once, and can't sign in until reactivated. Sends nothing. */
export async function POST(request: Request, context: { params: Promise<{ userId: string }> }) {
  const admin = await adminAction(request);
  if (admin instanceof Response) return admin;
  const { userId } = await context.params;
  return actionResult(() => suspendPerson(admin, userId));
}
