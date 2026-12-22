import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { problemResponse } from "@/server/api/http-error";
import { toCustomersProblem } from "@/server/customers/problem";
import { MAX_PAGE_TOKEN, PAGE_TOKEN } from "@/server/data/google-business";
import { businessReviews } from "@/server/google/business";
import { businessSyncEnabled } from "@/server/integrations/google-business-api";

type Params = { params: Promise<BrandRouteParams> };

/**
 * M04 Reviews: the profile's Google reviews, newest first, read live. `?cursor=` (the answer's `nextCursor`, only while
 * GOOGLE_BUSINESS_SYNC_ENABLED is on) reads the next page; a cursor over 1,000 printable characters is a 400.
 */
export async function GET(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "inbox.read");
    if (scope instanceof Response) return scope;
    const cursor = businessSyncEnabled() ? new URL(request.url).searchParams.get("cursor") : null;
    if (cursor !== null && (cursor.length > MAX_PAGE_TOKEN || !PAGE_TOKEN.test(cursor))) {
      return problemResponse({ type: "https://api.brandpilot/errors/invalid-query", title: "Invalid cursor", status: 400, detail: "cursor is not a page of this list." });
    }
    return Response.json(await businessReviews(scope, cursor), { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return toCustomersProblem(error);
  }
}
