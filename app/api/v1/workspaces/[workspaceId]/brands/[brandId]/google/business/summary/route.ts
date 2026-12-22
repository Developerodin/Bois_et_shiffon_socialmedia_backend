import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { problemResponse } from "@/server/api/http-error";
import { toCustomersProblem } from "@/server/customers/problem";
import { businessSummary } from "@/server/data/google-business-read";
import { badRange, parseDayRange } from "@/server/data/sources";
import { businessSyncEnabled } from "@/server/integrations/google-business-api";
import { REPORT_MAX_DAYS } from "@/shared";

/**
 * GET google/business/summary?from&to: the Business Profile tab (BusinessSummaryDto). analytics.read; the location's
 * name only with integrations.manage. 404 while GOOGLE_BUSINESS_SYNC_ENABLED is off. A range past what Google keeps,
 * or past yesterday, is clamped, never refused; only a malformed one is a 422.
 */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "analytics.read");
    if (scope instanceof Response) return scope;
    if (!businessSyncEnabled()) return problemResponse({ type: "https://api.brandpilot/errors/not-found", title: "Not found", status: 404, detail: "Not found" });
    const range = parseDayRange(new URL(request.url).searchParams, REPORT_MAX_DAYS);
    if (!range) return badRange(REPORT_MAX_DAYS);
    return Response.json(await businessSummary(scope, range, { manage: scope.perms.has("integrations.manage") }), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return toCustomersProblem(error);
  }
}
