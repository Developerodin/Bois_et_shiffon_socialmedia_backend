import { OVERVIEW_MAX_DAYS, TREND_METRICS, type AdminTrend } from "@/shared";
import { adminOnly } from "@/server/api/admin-route";
import { badRange } from "@/server/data/sources";
import { OVERVIEW_RANGE_DETAIL, overviewRange, platformTrend } from "@/server/services/platform-overview";

/** Platform admin → one line of the Overview's chart, a value per day: `metric` is ai (the default), active or workspaces. */
export async function GET(request: Request) {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  const params = new URL(request.url).searchParams;
  const range = overviewRange(params);
  if (!range) return badRange(OVERVIEW_MAX_DAYS, OVERVIEW_RANGE_DETAIL);
  const metric = TREND_METRICS.find((m) => m === params.get("metric")) ?? "ai";
  return Response.json((await platformTrend(metric, range)) satisfies AdminTrend);
}
