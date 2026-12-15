import type { AdminPeople } from "@/shared";
import { adminOnly, nextPage, queryOf, wire } from "@/server/api/admin-route";
import { listPeople, pageCount, pageNumber, pickerOptions, recordWorkspaceView } from "@/server/services/platform-admin";

/** Platform admin → accounts, newest first. Takes the People page's query (q, ws, page). With ws, it records that the admin opened that workspace. */
export async function GET(request: Request) {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  const q = queryOf(request);
  const page = pageNumber(q.page);
  const [p, options] = await Promise.all([listPeople({ q: q.q, workspaceId: q.ws || undefined, page }), pickerOptions(), q.ws && recordWorkspaceView(q.ws, admin)]);
  const body = wire({
    page,
    total: p.total,
    pages: pageCount(p.total),
    next: nextPage(p.hasMore, page),
    workspaces: options.workspaces,
    rows: p.rows.map(({ id, email, name, status, isPlatformAdmin, createdAt, workspaces, projectRoles, lastSignIn }) => ({ id, email, name, status, isPlatformAdmin, createdAt, workspaces, projectRoles, lastSignIn })),
  }) satisfies AdminPeople;
  return Response.json(body);
}
