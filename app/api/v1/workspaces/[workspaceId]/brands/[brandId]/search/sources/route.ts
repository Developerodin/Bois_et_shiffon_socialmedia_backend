import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { ADS_MAX_DAYS } from "@/server/data/ads-read";
import { badRange, parseDayRange } from "@/server/data/sources";
import { adsProblem } from "@/server/integrations/ads-picker";
import { SEARCH_SOURCES, searchSources } from "@/server/services/search-sources";

/** Clicks from branded searches and from image, Lens, video, news and Discover results (SearchSourcesDto), live from Search Console. analytics.read. The Website tab's ranges, so its longest. */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "analytics.read");
    if (scope instanceof Response) return scope;
    const range = parseDayRange(new URL(request.url).searchParams, ADS_MAX_DAYS);
    if (!range) return badRange(ADS_MAX_DAYS);
    return Response.json(await searchSources(scope, range), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return adsProblem(error, SEARCH_SOURCES);
  }
}
