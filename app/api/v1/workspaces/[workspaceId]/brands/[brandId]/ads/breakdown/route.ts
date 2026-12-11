import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { ADS_MAX_DAYS } from "@/server/data/ads-read";
import { badRange, parseDayRange } from "@/server/data/sources";
import { adsProblem } from "@/server/integrations/ads-picker";
import { adsBreakdown } from "@/server/services/ads-breakdown";
import { AD_PLATFORMS } from "@/shared";

/** GET ads/breakdown?from&to: the Meta ad account's results by placement, age and gender, and country (AdsBreakdownDto). ads.read. */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "ads.read");
    if (scope instanceof Response) return scope;
    const range = parseDayRange(new URL(request.url).searchParams, ADS_MAX_DAYS);
    if (!range) return badRange(ADS_MAX_DAYS);
    return Response.json(await adsBreakdown(scope, range), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return adsProblem(error, AD_PLATFORMS.META);
  }
}
