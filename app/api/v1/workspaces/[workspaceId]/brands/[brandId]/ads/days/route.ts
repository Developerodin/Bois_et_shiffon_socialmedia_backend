import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { adsDaysView, type AdsCampaignRef } from "@/server/data/ads-read";
import { askedAds, badRange, campaignRefOf, liveAds, parseDayRange } from "@/server/data/sources";
import { REPORT_MAX_DAYS } from "@/shared";

/**
 * GET ads/days?from&to[&platform&accountId&campaignId]: the range's day grid per currency, Meta and Google added, with
 * each connected platform's synced window (AdsDaysDto). `platform` alone narrows it to that platform. The campaign filter takes all three ids (else 400), each in
 * the AD_ID shape and a shown platform; a campaign whose account isn't connected now gives nothing. ads.read.
 */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "ads.read");
    if (scope instanceof Response) return scope;
    const q = new URL(request.url).searchParams;
    const range = parseDayRange(q, REPORT_MAX_DAYS);
    if (!range) return badRange(REPORT_MAX_DAYS);
    let campaign: AdsCampaignRef | undefined;
    if (q.get("accountId") !== null || q.get("campaignId") !== null) {
      const ref = campaignRefOf(q);
      if (!ref) {
        return problemResponse({
          type: "https://api.brandpilot/errors/validation", title: "Bad Request", status: 400,
          detail: "platform, accountId and campaignId go together: META or GOOGLE and two ids of letters, digits, _ or -",
        });
      }
      campaign = ref;
    }
    return Response.json(await adsDaysView(scope, range, askedAds(await liveAds(scope), q), campaign, { report: true }), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return fromAccessError(error);
  }
}
