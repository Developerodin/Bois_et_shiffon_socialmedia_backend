import { problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { ADS_MAX_DAYS } from "@/server/data/ads-read";
import { badRange, campaignRefOf, parseDayRange } from "@/server/data/sources";
import { adsProblem } from "@/server/integrations/ads-picker";
import { adsCreatives } from "@/server/services/ads-creatives";
import { AD_PLATFORMS } from "@/shared";

/** GET ads/creatives?platform=META&accountId&campaignId&from&to: a Meta campaign's ads and what each did (AdsCreativesDto). ads.read. */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "ads.read");
    if (scope instanceof Response) return scope;
    const params = new URL(request.url).searchParams;
    const ref = campaignRefOf(params);
    if (ref?.platform !== "META" || !/^\d{1,30}$/.test(ref.campaignId)) {
      return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Bad Request", status: 400, detail: "platform=META, accountId and campaignId (digits) are required" });
    }
    const range = parseDayRange(params, ADS_MAX_DAYS);
    if (!range) return badRange(ADS_MAX_DAYS);
    return Response.json(await adsCreatives(scope, ref, range), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return adsProblem(error, AD_PLATFORMS.META);
  }
}
