import { fromAccessError } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { ADS_MAX_DAYS, adsCampaigns } from "@/server/data/ads-read";
import { askedAds, badRange, liveAds, parseDayRange } from "@/server/data/sources";

/** Each campaign's numbers over `?from&to`, highest spend first, one row per currency; connected ad accounts only; `platform` for one platform's. */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "ads.read");
    if (scope instanceof Response) return scope;
    const q = new URL(request.url).searchParams;
    const range = parseDayRange(q, ADS_MAX_DAYS);
    if (!range) return badRange(ADS_MAX_DAYS);
    return Response.json({ campaigns: await adsCampaigns(scope, range, askedAds(await liveAds(scope), q)) }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return fromAccessError(error);
  }
}
