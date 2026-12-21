import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { adsCampaigns } from "@/server/data/ads-read";
import { adsAdSets, withAdSets } from "@/server/data/ads-adsets";
import { askedAds, badRange, liveAds, parseDayRange } from "@/server/data/sources";
import { AD_CAMPAIGN_FILTERS, REPORT_MAX_DAYS, type AdCampaignFilter } from "@/shared";

/**
 * Each campaign's numbers over `?from&to`, highest spend first, one row per currency; connected ad accounts only;
 * `platform` for one platform's. `?status=active|all` adds campaigns that didn't spend (with zeros) and, for "active",
 * keeps only the ongoing ones; without it, only campaigns that spent (as before). `?adsets=1`: each Meta campaign row
 * carries its ad sets (AdSetDay, same accounts and days); ignored for Google, with no AdSetDay read.
 */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "ads.read");
    if (scope instanceof Response) return scope;
    const q = new URL(request.url).searchParams;
    const range = parseDayRange(q, REPORT_MAX_DAYS);
    if (!range) return badRange(REPORT_MAX_DAYS);
    const status = q.get("status");
    if (status !== null && !(AD_CAMPAIGN_FILTERS as readonly string[]).includes(status)) {
      return problemResponse({ type: "https://api.brandpilot/errors/invalid-query", title: "Invalid query", status: 422, detail: "status must be active or all." });
    }
    const live = askedAds(await liveAds(scope), q);
    const [rows, sets] = await Promise.all([
      adsCampaigns(scope, range, live, (status ?? undefined) as AdCampaignFilter | undefined, new Date(), { report: true }),
      q.get("adsets") === "1" ? adsAdSets(scope, range, live, { report: true }) : null,
    ]);
    return Response.json({ campaigns: sets ? withAdSets(rows, sets) : rows }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return fromAccessError(error);
  }
}
