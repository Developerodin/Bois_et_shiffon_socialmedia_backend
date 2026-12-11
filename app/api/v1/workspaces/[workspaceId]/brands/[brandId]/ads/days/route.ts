import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { ADS_MAX_DAYS, adsDaysView, type AdsCampaignRef } from "@/server/data/ads-read";
import { askedAds, badRange, liveAds, parseDayRange } from "@/server/data/sources";
import { AD_BUDGET_PLATFORMS, AD_ID, type AdBudgetPlatform } from "@/shared";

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
    const range = parseDayRange(q, ADS_MAX_DAYS);
    if (!range) return badRange(ADS_MAX_DAYS);
    const ids = [q.get("platform"), q.get("accountId"), q.get("campaignId")];
    let campaign: AdsCampaignRef | undefined;
    if (ids[1] !== null || ids[2] !== null) {
      const [platform, accountId, campaignId] = ids;
      if (!AD_BUDGET_PLATFORMS.includes(platform as AdBudgetPlatform) || !accountId || !AD_ID.test(accountId) || !campaignId || !AD_ID.test(campaignId)) {
        return problemResponse({
          type: "https://api.brandpilot/errors/validation", title: "Bad Request", status: 400,
          detail: "platform, accountId and campaignId go together: META or GOOGLE and two ids of letters, digits, _ or -",
        });
      }
      campaign = { platform: platform as AdBudgetPlatform, accountId, campaignId };
    }
    return Response.json(await adsDaysView(scope, range, askedAds(await liveAds(scope), q), campaign), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return fromAccessError(error);
  }
}
