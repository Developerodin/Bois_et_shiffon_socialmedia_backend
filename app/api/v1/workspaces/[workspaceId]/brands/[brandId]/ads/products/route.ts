import { problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { campaignRefOf } from "@/server/data/sources";
import { adsProblem } from "@/server/integrations/ads-picker";
import { adsCampaignProducts } from "@/server/services/ads-products";
import { AD_PLATFORMS } from "@/shared";

/**
 * GET ads/products?platform&accountId&campaignId: the products one stored Google campaign advertised
 * (AdsCampaignProductsDto), read from our database only. All three ids are required (else 400); a campaign the brand
 * doesn't have, or a Meta one, is a 404. ads.read (N5: names, pictures and stock with it alone, chosen).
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
    return Response.json(await adsCampaignProducts(scope, ref), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return adsProblem(error, AD_PLATFORMS[ref?.platform ?? "GOOGLE"]);
  }
}
