import type { ShellResponse } from "@/shared";
import { problemResponse } from "@/server/api/http-error";
import { requestUserId } from "@/server/auth/request-user";
import { effectivePermissions } from "@/server/auth/permissions";
import { isPlatformAdmin } from "@/server/auth/platform-admin";
import { prisma } from "@/server/db/prisma";
import { openRequestCount } from "@/server/services/support-requests";
import { loadNoProject } from "@/server/shell/load-no-project";
import { loadRoleLabel } from "@/server/shell/load-role-label";
import { loadShellContext } from "@/server/shell/load-shell-context";
import { withReadMemo } from "@/server/auth/read-memo";

/**
 * The shell's data in one call: who is signed in, their workspaces and brands, and which are active.
 * Every page's first byte waits on this, so the reads that need only the user id start together, and withReadMemo lets
 * the shell's helpers share one member read and one project-grant read (about 4 round trips instead of 12).
 */
export async function GET(request: Request) {
  const userId = await requestUserId(request);
  if (!userId) return unauthorized();
  return withReadMemo(async () => {
    // Started before the user row is known: both only read, and a user id without a row has no member rows to touch.
    const shellRead = loadShellContext(userId);
    const adminRead = isPlatformAdmin(userId).then(async (is) => ({ is, openRequests: is ? await openRequestCount() : undefined }));
    shellRead.catch(() => {}); // a 401 below leaves these unawaited
    adminRead.catch(() => {});
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true, image: true } });
    if (!user) return unauthorized();

    const shell = await shellRead;
    const { activeWorkspaceId, activeBrandId } = shell;
    const [workspacePermissions, brandPermissions, roleLabel, platformAdmin] = await Promise.all([
      activeWorkspaceId ? effectivePermissions(activeWorkspaceId, userId) : new Set<string>(),
      activeWorkspaceId && activeBrandId ? effectivePermissions(activeWorkspaceId, userId, activeBrandId) : new Set<string>(),
      activeWorkspaceId ? loadRoleLabel(activeWorkspaceId, userId) : null,
      adminRead,
    ]);

    const stuck = activeWorkspaceId && !shell.brands.length && !workspacePermissions.has("brand.create");

    const body = {
      user,
      workspaces: shell.workspaces.map(({ id, name, slug }) => ({ id, name, slug })),
      brands: shell.brands.map(({ id, slug, displayName, websiteUrl, status }) => ({ id, slug, displayName, websiteUrl, status })),
      activeWorkspaceId,
      activeBrandId,
      roleLabel,
      workspacePermissions: [...workspacePermissions],
      brandPermissions: [...brandPermissions],
      isPlatformAdmin: platformAdmin.is,
      openRequests: platformAdmin.openRequests,
      noProject: stuck ? await loadNoProject(activeWorkspaceId, userId) : undefined,
    } satisfies ShellResponse;
    return Response.json(body);
  });
}

function unauthorized() {
  return problemResponse({
    type: "https://api.brandpilot/errors/unauthorized",
    title: "Unauthorized",
    status: 401,
    detail: "Sign in required",
  });
}
