import { fromAccessError } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { adsSummary } from "@/server/data/ads-read";
import { askedAds, badRange, liveAds, parseDayRange } from "@/server/data/sources";
import { REPORT_MAX_DAYS } from "@/shared";

/**
 * Ad spend, purchases, purchase value, ROAS and cost per purchase per currency for `?from&to`, and the period before;
 * `platform=META|GOOGLE` for one platform's figures (shop revenue ÷ ad spend stays over every platform).
 * Shop revenue ÷ ad spend only for people who may also see sales (crm.read), and not with `ratio=0` (the Overview, which
 * doesn't show it: three steps of reads less). Connected ad accounts only (ads-read header).
 */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "ads.read");
    if (scope instanceof Response) return scope;
    const q = new URL(request.url).searchParams;
    const range = parseDayRange(q, REPORT_MAX_DAYS);
    if (!range) return badRange(REPORT_MAX_DAYS);
    const all = await liveAds(scope);
    return Response.json(await adsSummary(scope, range, { crmRead: scope.perms.has("crm.read") && q.get("ratio") !== "0", live: askedAds(all, q), ratioLive: all, report: true }), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return fromAccessError(error);
  }
}
