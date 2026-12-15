import { OVERVIEW_MAX_DAYS, type AdminSpend } from "@/shared";
import { adminOnly, queryOf, usdInr, wire } from "@/server/api/admin-route";
import { badRange, previousRange } from "@/server/data/sources";
import { recordWorkspaceView, spendBreakdown, spendTotals } from "@/server/services/platform-admin";
import { figure, OVERVIEW_RANGE_DETAIL, spendRange } from "@/server/services/platform-overview";

/** Platform admin → spend and usage over a period (`from`..`to`, or `days`) against the one before, for the platform or one workspace (`workspaceId`); `tests=1` adds the test runs. For one workspace, it records that the admin opened it. */
export async function GET(request: Request) {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  const asked = spendRange(new URL(request.url).searchParams);
  if (!asked) return badRange(OVERVIEW_MAX_DAYS, OVERVIEW_RANGE_DETAIL);
  const range = asked === "all" ? null : asked;
  const q = queryOf(request);
  const workspaceId = q.workspaceId || undefined;
  const scope = { workspaceId, includeTests: !workspaceId && q.tests === "1" };
  const [s, before, rate] = await Promise.all([
    spendBreakdown({ ...scope, range }),
    range && spendTotals({ ...scope, range: previousRange(range) }),
    usdInr(),
    workspaceId && recordWorkspaceView(workspaceId, admin),
  ]);
  const change = before && { usd: figure(s.aiUsd + s.apiUsd, before.usd, before.unpriced), calls: figure(s.calls, before.calls), apiCalls: figure(s.apiCalls, before.apiCalls) };
  return Response.json(wire({ ...s, range, change, usdInr: rate }) satisfies AdminSpend);
}
