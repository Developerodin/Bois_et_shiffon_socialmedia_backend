import { actionResult, adminAction } from "@/server/api/admin-action";
import { reactivatePerson } from "@/server/services/platform-people";

/** Platform admin → reactivate a suspended account. Sends nothing. */
export async function POST(request: Request, context: { params: Promise<{ userId: string }> }) {
  const admin = await adminAction(request);
  if (admin instanceof Response) return admin;
  const { userId } = await context.params;
  return actionResult(() => reactivatePerson(admin, userId));
}
