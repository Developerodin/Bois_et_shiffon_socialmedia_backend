import { OVERVIEW_MAX_DAYS, type AdminCredits } from "@/shared";
import { adminOnly, queryOf } from "@/server/api/admin-route";
import { badRange, previousRange } from "@/server/data/sources";
import { recordWorkspaceView } from "@/server/services/platform-admin";
import { creditBreakdown, creditTotals } from "@/server/services/platform-credits";
import { figure, OVERVIEW_RANGE_DETAIL, spendRange } from "@/server/services/platform-overview";

/** Platform admin → credits added and used over a period (as /admin/spend takes it), for the platform or one workspace (`workspaceId`), which records that the admin opened it. */
export async function GET(request: Request) {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  const asked = spendRange(new URL(request.url).searchParams);
  if (!asked) return badRange(OVERVIEW_MAX_DAYS, OVERVIEW_RANGE_DETAIL);
  const range = asked === "all" ? null : asked;
  const workspaceId = queryOf(request).workspaceId || undefined;
  const [c, before] = await Promise.all([creditBreakdown({ range, workspaceId }), range && creditTotals({ range: previousRange(range), workspaceId }), workspaceId && recordWorkspaceView(workspaceId, admin)]);
  const change = before && { added: figure(c.added, before.added), used: figure(c.used, before.used) };
  return Response.json({ ...c, range, change } satisfies AdminCredits);
}
