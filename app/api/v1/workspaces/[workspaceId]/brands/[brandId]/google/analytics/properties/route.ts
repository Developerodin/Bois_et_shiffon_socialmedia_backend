import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { problemResponse } from "@/server/api/http-error";
import { adsProblem } from "@/server/integrations/ads-picker";
import { listSiteProperties, SITE_ANALYTICS } from "@/server/services/site-analytics";

/** GET google/analytics/properties?connectionId: the properties one of this brand's Google logins can read. integrations.manage. */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "integrations.manage");
    if (scope instanceof Response) return scope;
    const connectionId = new URL(request.url).searchParams.get("connectionId");
    if (!connectionId) {
      return problemResponse({ type: "https://api.brandpilot/errors/invalid-query", title: "connectionId is required", status: 400, detail: "connectionId is required" });
    }
    return Response.json(await listSiteProperties(scope, connectionId));
  } catch (error) {
    return adsProblem(error, SITE_ANALYTICS);
  }
}
