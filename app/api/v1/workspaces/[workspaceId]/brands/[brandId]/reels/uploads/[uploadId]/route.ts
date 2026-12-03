import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { PublishingError } from "@/server/services/publishing";
import { REEL_UPLOAD_KIND, verifyYouTubeUpload } from "@/server/youtube/uploads";

/** The browser has finished its PUT: measure the reel video against Instagram's Reel limits. A refused one comes back as { status: "REJECTED", reason, code }. */
export async function POST(request: Request, context: { params: Promise<BrandRouteParams & { uploadId: string }> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "content.create");
    if (scope instanceof Response) return scope;
    const { uploadId } = await context.params;
    return Response.json(await verifyYouTubeUpload(scope, uploadId, REEL_UPLOAD_KIND));
  } catch (error) {
    if (error instanceof PublishingError) return problemResponse({ type: "https://api.brandpilot/errors/publishing", title: error.message, status: error.status, detail: error.message, code: error.code });
    return fromAccessError(error);
  }
}
