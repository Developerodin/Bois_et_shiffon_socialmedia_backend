import { problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { campaignRefOf } from "@/server/data/sources";
import { adsProblem } from "@/server/integrations/ads-picker";
import { adsTargeting } from "@/server/services/ads-targeting";
import { AD_PLATFORMS } from "@/shared";

/**
 * GET ads/targeting?platform&accountId&campaignId: who one stored campaign is shown to, read live (AdsTargetingDto).
 * All three ids are required (else 400); a campaign the brand doesn't have is a 404 before any platform call. ads.read.
 */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  const ref = campaignRefOf(new URL(request.url).searchParams);
  try {
    const scope = await authorizeBrandRoute(request, context.params, "ads.read");
    if (scope instanceof Response) return scope;
    if (!ref) {
      return problemResponse({
        type: "https://api.brandpilot/errors/validation", title: "Bad Request", status: 400,
        detail: "platform, accountId and campaignId are required: META or GOOGLE and two ids of letters, digits, _ or -",
      });
    }
    return Response.json(await adsTargeting(scope, ref), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return adsProblem(error, AD_PLATFORMS[ref?.platform ?? "META"]);
  }
}
