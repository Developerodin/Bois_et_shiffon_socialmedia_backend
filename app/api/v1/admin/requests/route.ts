import type { AdminRequests } from "@/shared";
import { adminOnly, nextPage, queryOf, wire } from "@/server/api/admin-route";
import { pageCount, pageNumber, recordRequestsView } from "@/server/services/platform-admin";
import { listSupportRequests } from "@/server/services/support-requests";

/** Platform admin → the problems customers reported (status, page). Reading them is recorded, without any of their text. */
export async function GET(request: Request) {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  const q = queryOf(request);
  const page = pageNumber(q.page);
  const status = q.status === "resolved" ? "resolved" : "open";
  const [{ total, hasMore, rows }] = await Promise.all([listSupportRequests(status, page), recordRequestsView(admin)]);
  return Response.json(wire({ page, status, total, pages: pageCount(total), next: nextPage(hasMore, page), rows }) satisfies AdminRequests);
}
