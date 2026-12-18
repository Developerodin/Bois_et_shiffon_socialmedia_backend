import type { AdminXResult } from "@/shared";
import { adminAction } from "@/server/api/admin-action";
import { notFoundResponse } from "@/server/api/admin-route";
import { problemResponse } from "@/server/api/http-error";
import { UnknownWorkspaceError } from "@/server/services/subscriptions";
import { setXAllowed } from "@/server/services/x-allowed";

/** Platform admin → allow a workspace to connect X and post there on our bill, or take it away. Sends nothing to the customer. */
export async function PUT(request: Request, context: { params: Promise<{ workspaceId: string }> }) {
  const admin = await adminAction(request);
  if (admin instanceof Response) return admin;
  const { workspaceId } = await context.params;
  const allowed = ((await request.json().catch(() => null)) as { allowed?: unknown } | null)?.allowed;
  if (typeof allowed !== "boolean") return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Bad Request", status: 400, detail: "allowed must be true or false." });
  try {
    await setXAllowed(workspaceId, allowed, admin);
  } catch (error) {
    if (error instanceof UnknownWorkspaceError) return notFoundResponse();
    throw error;
  }
  return Response.json({ allowed } satisfies AdminXResult);
}
