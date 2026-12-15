import { problemResponse } from "@/server/api/http-error";
import { requestUserId } from "@/server/auth/request-user";
import { prisma } from "@/server/db/prisma";

/**
 * The one platform admin check: User.isPlatformAdmin (set by scripts/platform-admin.ts) on an account that is active and
 * not deleted. No workspace role grants it, since every workspace has its own owner.
 */
export async function isPlatformAdmin(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { isPlatformAdmin: true, status: true, deletedAt: true } });
  return !!user?.isPlatformAdmin && user.status === "ACTIVE" && user.deletedAt === null;
}

/** The platform admin's user id, or the 401/403 response. Routes use adminOnly (server/api/admin-route.ts), which hides the 403. */
export async function platformAdmin(request: Request): Promise<string | Response> {
  const userId = await requestUserId(request);
  if (!userId) return problemResponse({ type: "https://api.brandpilot/errors/unauthorized", title: "Unauthorized", status: 401, detail: "Sign in required" });
  if (!(await isPlatformAdmin(userId))) {
    return problemResponse({ type: "https://api.brandpilot/errors/access-denied", title: "Access denied", status: 403, detail: "Platform admins only." });
  }
  return userId;
}
