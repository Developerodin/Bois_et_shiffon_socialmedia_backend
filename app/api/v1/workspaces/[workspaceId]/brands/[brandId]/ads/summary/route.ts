import { fromAccessError } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { ADS_MAX_DAYS, adsSummary } from "@/server/data/ads-read";
import { badRange, liveAds, parseDayRange } from "@/server/data/sources";

/**
 * Ad spend, purchases, purchase value, ROAS and cost per purchase per currency for `?from&to`, and the period before;
 * shop revenue ÷ ad spend only for people who may also see sales (crm.read). Connected ad accounts only (ads-read header).
 */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "ads.read");
    if (scope instanceof Response) return scope;
    const q = new URL(request.url).searchParams;
    const range = parseDayRange(q, ADS_MAX_DAYS);
    if (!range) return badRange(ADS_MAX_DAYS);
    return Response.json(await adsSummary(scope, range, { crmRead: scope.perms.has("crm.read"), live: await liveAds(scope) }), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return fromAccessError(error);
  }
}
