import { z } from "zod";
import { invalidBody } from "@/server/api/ai-model-route";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { ADS_MAX_DAYS } from "@/server/data/ads-read";
import { PROPERTY_ID } from "@/server/data/google-analytics";
import { badRange, parseDayRange } from "@/server/data/sources";
import { adsProblem } from "@/server/integrations/ads-picker";
import { chooseSiteProperty, SITE_ANALYTICS, siteAnalytics } from "@/server/services/site-analytics";

/** GET google/analytics?from&to: the website's numbers (SiteAnalyticsDto). analytics.read; sales figures need crm.read too, the property's name integrations.manage. */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "analytics.read");
    if (scope instanceof Response) return scope;
    const range = parseDayRange(new URL(request.url).searchParams, ADS_MAX_DAYS);
    if (!range) return badRange(ADS_MAX_DAYS);
    return Response.json(await siteAnalytics(scope, range, { crmRead: scope.perms.has("crm.read"), manage: scope.perms.has("integrations.manage") }), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return adsProblem(error, SITE_ANALYTICS);
  }
}

const Body = z.object({ connectionId: z.string().min(1).max(100), propertyId: z.string().regex(PROPERTY_ID) });

/** Choose the brand's Google Analytics property: integrations.manage; it must be in the login's live list. */
export async function PUT(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "integrations.manage");
    if (scope instanceof Response) return scope;
    const body = Body.safeParse(await request.json().catch(() => null));
    if (!body.success) return invalidBody(body.error);
    return Response.json({ property: await chooseSiteProperty(scope, body.data) });
  } catch (error) {
    return adsProblem(error, SITE_ANALYTICS);
  }
}
