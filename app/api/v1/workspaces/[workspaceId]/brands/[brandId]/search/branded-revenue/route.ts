import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { AccessDeniedError } from "@/server/auth/errors";
import { ADS_MAX_DAYS } from "@/server/data/ads-read";
import { badRange, parseDayRange } from "@/server/data/sources";
import { adsProblem } from "@/server/integrations/ads-picker";
import { brandedRevenue } from "@/server/services/branded-revenue";

/** Revenue from Google's unpaid results by who finds the page (BrandedRevenueDto). analytics.read, and crm.read as it is sales. */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "analytics.read");
    if (scope instanceof Response) return scope;
    if (!scope.perms.has("crm.read")) throw new AccessDeniedError("Missing permission crm.read");
    const range = parseDayRange(new URL(request.url).searchParams, ADS_MAX_DAYS);
    if (!range) return badRange(ADS_MAX_DAYS);
    return Response.json(await brandedRevenue(scope, range), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return adsProblem(error, { label: "Google", slug: "google" });
  }
}
