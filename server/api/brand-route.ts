import { requestUserId } from "@/server/auth/request-user";
import { problemResponse } from "@/server/api/http-error";
import { assertWorkspaceHeaderMatchesPath } from "@/server/api/workspace-headers";
import { brandAccess } from "@/server/auth/access";
import { touchLastActive } from "@/server/auth/last-active";
import { peekUserId } from "@/server/auth/session-peek";
import { AccessDeniedError } from "@/server/auth/errors";
import type { PermissionKey } from "@/server/auth/permissions.catalog";

export type BrandRouteParams = { workspaceId: string; brandId: string };

/**
 * Shared guard for /workspaces/:workspaceId/brands/:brandId/* routes:
 * session → header/path match (AT-017) → brand access (AT-001/019) → permission.
 * Returns the scope, or a Response to return as-is. Throws access errors for fromAccessError.
 */
export async function authorizeBrandRoute(
  request: Request,
  params: Promise<BrandRouteParams>,
  permission: PermissionKey,
) {
  // The brand reads start with the token's user id while the session check runs: one round trip less per brand route.
  // The check still decides. Its 401 or error wins over everything below, the early reads are dropped unless it names
  // the same user, and their one write (lastActiveAt) waits until it has passed.
  const peeked = await peekUserId(request);
  const early = peeked ? earlyBrandAccess(params, peeked) : null;
  early?.result.catch(() => {}); // left unawaited when the session check fails or names someone else
  const userId = await requestUserId(request);
  if (!userId) {
    return problemResponse({
      type: "https://api.brandpilot/errors/unauthorized",
      title: "Unauthorized",
      status: 401,
    });
  }
  const { workspaceId, brandId } = await params;
  assertWorkspaceHeaderMatchesPath(workspaceId, request.headers.get("X-Workspace-Id"));
  const { perms, clientReviewer } = early && userId === peeked ? await early.touchAfter() : await brandAccess(workspaceId, brandId, userId);
  if (!perms.has(permission)) throw new AccessDeniedError(`Missing permission ${permission}`);
  return { userId: userId, workspaceId, brandId, perms, clientReviewer };
}

/** brandAccess for a peeked user id with its lastActiveAt write held back: touchAfter, once the session has passed. */
function earlyBrandAccess(params: Promise<BrandRouteParams>, userId: string) {
  let member: Parameters<typeof touchLastActive>[0] | undefined;
  const result = params.then(({ workspaceId, brandId }) => brandAccess(workspaceId, brandId, userId, { touch: (m) => (member = m) }));
  const touchAfter = () =>
    result.finally(() => {
      if (member) touchLastActive(member);
    });
  return { result, touchAfter };
}
