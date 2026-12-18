import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { prisma } from "@/server/db/prisma";
import { disconnect, revokeX } from "@/server/services/connections";
import { notifyDisconnected } from "@/server/content/disconnected";
import { isAskCart } from "@/server/shopify/askcart";
import { revokeAskCart } from "@/server/shopify/askcart-token";

export async function DELETE(
  request: Request,
  context: { params: Promise<BrandRouteParams & { connectionId: string }> },
) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "integrations.manage");
    if (scope instanceof Response) return scope;
    const { connectionId } = await context.params;
    // An AskCart store (and an X account): ours is dropped first, then AskCart is told to forget the token read before (best effort,
    // 5 s, a failure logged only), so a slow or refusing AskCart never keeps the store connected here.
    const conn = await prisma.integrationConnection.findFirst({
      where: { id: connectionId, workspaceId: scope.workspaceId, brandId: scope.brandId, provider: { in: ["SHOPIFY", "X"] }, status: { not: "REVOKED" } },
    });
    const result = await disconnect({ ...scope, connectionId });
    if (!result) return problemResponse({ type: "https://api.brandpilot/errors/not-found", title: "Not found", status: 404 });
    if (conn?.provider === "X") await revokeX(conn);
    else if (conn && isAskCart(conn)) await revokeAskCart(conn);
    // Future posts planned for this channel now can't go out: whoever can reconnect it hears (once a week at most).
    await notifyDisconnected(new Date(), scope).catch(() => 0);
    return Response.json(result);
  } catch (error) {
    return fromAccessError(error);
  }
}
