import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { prisma } from "@/server/db/prisma";
import { PublishingError } from "@/server/services/publishing";
import { storyPackage } from "@/server/stories/by-hand";
import { zipStream } from "@/server/content/zip-stream";
import { stepsText } from "@/shared";

type Params = { params: Promise<BrandRouteParams & { contentId: string }> };

const HEADERS = { "Cache-Control": "no-store" };

/**
 * An approved story's frames and link for posting it by hand (`?format=zip`: the frames and steps.txt, with the link, in one zip).
 * 20 per person per hour. The zip is stored without compression and streamed one frame at a time.
 */
export async function GET(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "content.download");
    if (scope instanceof Response) return scope;
    const { contentId: itemId } = await context.params;
    if (!(await hitRateLimit(`story-package:${scope.userId}`, 20, 3600_000)).allowed) {
      throw new PublishingError("Too many downloads. Try again later.", 429, "story.rateLimited");
    }
    const pack = await storyPackage(scope, itemId);
    const zip = new URL(request.url).searchParams.get("format") === "zip";
    await prisma.auditEvent.create({
      data: { workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action: "content.package.download", entityType: "ContentItem", entityId: itemId, metadata: { format: zip ? "zip" : "json" } },
    });
    if (!zip) return Response.json({ frames: pack.frames, link: pack.link }, { headers: HEADERS });
    return new Response(storyZip(pack), { headers: { ...HEADERS, "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="story-${itemId}.zip"` } });
  } catch (error) {
    if (error instanceof PublishingError) return problemResponse({ type: "https://api.brandpilot/errors/publishing", title: error.message, status: error.status, detail: error.message, code: error.code });
    return fromAccessError(error);
  }
}

/** The story's frames, then steps.txt with its link (zipStream, server/content/zip-stream.ts). */
const storyZip = (pack: Awaited<ReturnType<typeof storyPackage>>) =>
  zipStream([
    ...pack.frames.map((f) => ({ name: `frame-${f.n}.${f.kind === "video" ? "mp4" : "jpg"}`, url: f.url, label: `frame ${f.n}` })),
    { name: "steps.txt", text: stepsText(pack.link, pack.channel) },
  ]);
