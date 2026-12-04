import { fromAccessError } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { putBrandZone } from "@/server/brand-zone";

/**
 * Set the brand timezone from the Campaigns section (commercial.manage): the same write as the brand's own
 * .../time-zone route (putBrandZone: an IANA name or null, audited, no stored instant moves).
 */
export async function PUT(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "commercial.manage");
    if (scope instanceof Response) return scope;
    return await putBrandZone(scope, request);
  } catch (error) {
    return fromAccessError(error);
  }
}
