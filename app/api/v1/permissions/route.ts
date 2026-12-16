import { requestUserId } from "@/server/auth/request-user";
import { problemResponse } from "@/server/api/http-error";
import { CLIENT_KEY, PERMISSIONS, permissionScope } from "@/server/auth/permissions.catalog";
import { CLIENT_ROLES_OFF, clientRolesEnabled } from "@/server/services/workspace-admin";

export async function GET(request: Request) {
  if (!(await requestUserId(request))) {
    return problemResponse({ type: "https://api.brandpilot/errors/unauthorized", title: "Unauthorized", status: 401 });
  }
  // `off`: why nobody can add this key to a role now (the rollout switch), so the editor greys it out with the reason.
  const off = clientRolesEnabled() ? {} : { off: CLIENT_ROLES_OFF };
  return Response.json({
    permissions: PERMISSIONS.map(([key, category, description]) => ({ key, category, description, scope: permissionScope(key), ...(key === CLIENT_KEY && off) })),
  });
}
