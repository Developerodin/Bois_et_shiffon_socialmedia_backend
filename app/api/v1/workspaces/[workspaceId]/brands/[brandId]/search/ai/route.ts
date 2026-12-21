import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { ADS_MAX_DAYS } from "@/server/data/ads-read";
import { badRange, parseDayRange } from "@/server/data/sources";
import { adsProblem } from "@/server/integrations/ads-picker";
import { SEARCH_SOURCES, searchAi } from "@/server/services/search-sources";

/** The site in Google's AI Overviews and AI Mode (SearchAiDto), live from Search Console; `saved=1`: our saved days when Google can't be read (only a page that says so asks for them). analytics.read. */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "analytics.read");
    if (scope instanceof Response) return scope;
    const params = new URL(request.url).searchParams;
    const range = parseDayRange(params, ADS_MAX_DAYS);
    if (!range) return badRange(ADS_MAX_DAYS);
    return Response.json(await searchAi(scope, range, { saved: params.get("saved") === "1" }), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return adsProblem(error, SEARCH_SOURCES);
  }
}
