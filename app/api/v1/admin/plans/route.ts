import type { AdminPlans } from "@/shared";
import { adminOnly, nextPage, queryOf, wire } from "@/server/api/admin-route";
import { listPlans, pageCount, pageNumber } from "@/server/services/platform-admin";

/** Platform admin → how many workspaces are on each plan, and every workspace that has or had one (page). Names and sums only, so it opens no workspace. */
export async function GET(request: Request) {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  const page = pageNumber(queryOf(request).page);
  const { hasMore, ...p } = await listPlans(page);
  return Response.json(wire({ page, pages: pageCount(p.total), next: nextPage(hasMore, page), ...p }) satisfies AdminPlans);
}
