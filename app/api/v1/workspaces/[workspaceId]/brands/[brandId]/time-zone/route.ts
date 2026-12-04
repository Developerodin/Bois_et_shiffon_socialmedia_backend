import { fromAccessError } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { AccessDeniedError } from "@/server/auth/errors";
import { brandZone, putBrandZone } from "@/server/brand-zone";
import type { BrandZoneDto } from "@/shared";

/** Who may set it here (Settings): brand settings editors (context.edit, as the brand's name and website) and campaign owners. */
const SETTERS = ["context.edit", "commercial.manage"] as const;

/** The brand's zone (brand.read): `{ timeZone, timeZoneSet }`, UTC and false when it never set one (shared/brand-zone.ts). */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    return Response.json((await brandZone(scope)) satisfies BrandZoneDto);
  } catch (error) {
    return fromAccessError(error);
  }
}

/**
 * Set the brand's zone, `{ timeZone: "Europe/Paris" }`, or clear it, `{ timeZone: null }` (context.edit or
 * commercial.manage): putBrandZone. Every brand time then reads in it: posts, the Planner's slots, campaign times;
 * no stored instant moves. A cleared zone makes the next campaign save ask for one again.
 * Ceiling: one zone per brand; a zone per campaign is the upgrade for per-market offers.
 */
export async function PUT(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    if (!SETTERS.some((p) => scope.perms.has(p))) throw new AccessDeniedError(`Missing permission ${SETTERS.join(" or ")}`);
    return await putBrandZone(scope, request);
  } catch (error) {
    return fromAccessError(error);
  }
}
