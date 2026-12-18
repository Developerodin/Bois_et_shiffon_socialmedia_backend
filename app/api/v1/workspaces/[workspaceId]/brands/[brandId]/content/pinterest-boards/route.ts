import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { prisma } from "@/server/db/prisma";
import { boardsByAccount } from "@/server/services/pinterest-boards";

// Pinterest gets about 20 s to answer, and access may be renewed first.
export const maxDuration = 300;

/**
 * The boards New post and Add channel offer before a pin exists: every connected Pinterest account's, for anyone who
 * writes posts (the Connections routes are for people who manage those). `boards` null: they couldn't be loaded.
 */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "content.create");
    if (scope instanceof Response) return scope;
    const accounts = await prisma.integrationConnection.findMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "PINTEREST", status: "ACTIVE" }, orderBy: { createdAt: "asc" }, select: { id: true, displayName: true } });
    if (!accounts.length) return Response.json({ accounts: [] });
    if (!(await hitRateLimit(`pin-boards:${scope.brandId}:${scope.userId}`, 60, 3_600_000)).allowed) {
      const detail = "Too many board lists this hour. Try again later.";
      return problemResponse({ type: "https://api.brandpilot/errors/limit", title: detail, status: 429, detail });
    }
    const boards = await boardsByAccount(accounts.map((a) => a.id));
    return Response.json({ accounts: accounts.map((a) => ({ id: a.id, name: a.displayName, boards: boards[a.id] ?? null })) });
  } catch (error) {
    return fromAccessError(error);
  }
}
