import { OVERVIEW_MAX_DAYS, type AdminOverview } from "@/shared";
import { adminOnly, usdInr, wire } from "@/server/api/admin-route";
import { badRange } from "@/server/data/sources";
import { recentAudit } from "@/server/services/platform-admin";
import { OVERVIEW_RANGE_DETAIL, overviewRange, platformOverview } from "@/server/services/platform-overview";

/** Platform admin → the console's front page: figures for `from`..`to` (default the last 30 days) against the period before, the five costliest workspaces and the newest audit entries. */
export async function GET(request: Request) {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  const range = overviewRange(new URL(request.url).searchParams);
  if (!range) return badRange(OVERVIEW_MAX_DAYS, OVERVIEW_RANGE_DETAIL);
  const [o, recent, rate] = await Promise.all([platformOverview(range), recentAudit(8), usdInr()]);
  return Response.json(wire({ ...o, recent, usdInr: rate }) satisfies AdminOverview);
}
