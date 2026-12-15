import type { AdminPlanResult } from "@/shared";
import { adminAction } from "@/server/api/admin-action";
import { notFoundResponse, wire } from "@/server/api/admin-route";
import { problemResponse } from "@/server/api/http-error";
import { creditBalance } from "@/server/services/credits";
import { isPlanId, PlanBusyError, PLANS, planUse, setPlan, UnknownWorkspaceError } from "@/server/services/subscriptions";

/** Platform admin → give a workspace a plan (`planId`, with this period's credits) or cancel it (null). Sends nothing to the customer. */
export async function POST(request: Request, context: { params: Promise<{ workspaceId: string }> }) {
  const admin = await adminAction(request);
  if (admin instanceof Response) return admin;
  const { workspaceId } = await context.params;
  const body = (await request.json().catch(() => null)) as { planId?: unknown } | null;
  const planId = body?.planId;
  if (planId !== null && !(typeof planId === "string" && isPlanId(planId))) {
    return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Bad Request", status: 400, detail: `planId must be ${Object.keys(PLANS).join(", ")} or null.` });
  }
  try {
    await setPlan(workspaceId, planId, admin);
  } catch (error) {
    if (error instanceof UnknownWorkspaceError) return notFoundResponse();
    if (error instanceof PlanBusyError) return problemResponse({ type: "https://api.brandpilot/errors/conflict", title: "Conflict", status: 409, detail: "Someone else is changing this plan right now. Try again in a moment.", code: "plan.busy" });
    throw error;
  }
  const [use, credits] = await Promise.all([planUse([workspaceId]), creditBalance(workspaceId)]);
  return Response.json(wire({ subscription: use.get(workspaceId) ?? null, credits }) satisfies AdminPlanResult);
}
