import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { prisma } from "@/server/db/prisma";
import { manualPackage } from "@/server/content/manual-package";
import { zipStream } from "@/server/content/zip-stream";
import { PublishingError } from "@/server/services/publishing";

type Params = { params: Promise<BrandRouteParams & { contentId: string }> };

const HEADERS = { "Cache-Control": "no-store" };

/**
 * An approved LinkedIn or X post's text and pictures, for posting it by hand: JSON (the text to copy, the pictures'
 * links), or `?format=zip` (text.txt and the pictures in order). The same gates as a story's package: content.download,
 * 20 per person per hour, an approval that still holds and no product issue, and an audit row per download.
 */
export async function GET(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "content.download");
    if (scope instanceof Response) return scope;
    const { contentId: itemId } = await context.params;
    if (!(await hitRateLimit(`content-package:${scope.userId}`, 20, 3600_000)).allowed) {
      throw new PublishingError("Too many downloads. Try again later.", 429, "package.rateLimited");
    }
    const pack = await manualPackage(scope, itemId);
    const zip = new URL(request.url).searchParams.get("format") === "zip";
    await prisma.auditEvent.create({
      data: { workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action: "content.package.download", entityType: "ContentItem", entityId: itemId, metadata: { format: zip ? "zip" : "json", version: pack.version } },
    });
    if (!zip) return Response.json(pack, { headers: HEADERS });
    const entries = [
      { name: "text.txt", text: pack.text },
      ...pack.pictures.map((p) => ({ name: `picture-${p.n}.${p.ext}`, url: p.url, label: `picture ${p.n}` })),
    ];
    return new Response(zipStream(entries), { headers: { ...HEADERS, "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="post-${itemId}.zip"` } });
  } catch (error) {
    if (error instanceof PublishingError) return problemResponse({ type: "https://api.brandpilot/errors/publishing", title: error.message, status: error.status, detail: error.message, code: error.code });
    return fromAccessError(error);
  }
}
