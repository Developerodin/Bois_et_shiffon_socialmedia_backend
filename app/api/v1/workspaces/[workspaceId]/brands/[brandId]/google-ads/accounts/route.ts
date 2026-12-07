import { z } from "zod";
import { problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { adsProblem } from "@/server/integrations/ads-picker";
import { GOOGLE_ADS_PICKER, listGoogleAdAccountsFor } from "@/server/integrations/google-ads";

type Params = { params: Promise<BrandRouteParams> };

const ConnectionId = z.string().min(1).max(100);

/**
 * The Google Ads accounts a connected Google login can read (`?connectionId=`, cached 10 minutes; `&refresh=1` reads
 * them again). integrations.manage. 404 while GOOGLE_ADS_ENABLED is off. Choosing one is PUT data-sources/google-ads.
 */
export async function GET(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "integrations.manage");
    if (scope instanceof Response) return scope;
    const q = new URL(request.url).searchParams;
    const id = ConnectionId.safeParse(q.get("connectionId"));
    if (!id.success) return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 422 });
    return Response.json(await listGoogleAdAccountsFor(scope, id.data, { refresh: q.get("refresh") === "1" }));
  } catch (error) {
    return adsProblem(error, GOOGLE_ADS_PICKER);
  }
}
