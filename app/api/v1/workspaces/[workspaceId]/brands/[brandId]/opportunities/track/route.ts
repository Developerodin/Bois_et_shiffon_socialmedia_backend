import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { hitRateLimit, limitKey } from "@/server/auth/rate-limit";
import { parseTrackQuery, trackIdeas } from "@/server/content/idea-track";
import { IDEAS_READS_PER_MINUTE } from "@/server/content/opportunity-list";

/**
 * Each idea with its posts and where each post is (the contract: shared/idea-track.ts). brand.read, as the ideas and the
 * posts lists; account names as the post view shows them (people who plan, approve or publish), and "writing" only with
 * agents.read, as the agent log. Reads count with the paged ideas list's, per person.
 */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    const { allowed } = await hitRateLimit(limitKey("ideas-read", scope.userId), IDEAS_READS_PER_MINUTE, 60_000);
    if (!allowed) return problemResponse({ type: "https://api.brandpilot/errors/rate-limited", title: "Too many requests", status: 429, detail: "Too many reads of the ideas: wait a minute" });
    const query = parseTrackQuery(new URL(request.url).searchParams);
    if (typeof query === "string") return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 400, detail: query });
    const { perms } = scope;
    return Response.json(await trackIdeas({ workspaceId: scope.workspaceId, brandId: scope.brandId }, query, {
      decide: perms.has("content.create"),
      accounts: perms.has("content.create") || perms.has("content.approve") || perms.has("publish.execute"),
      runs: perms.has("agents.read"),
    }));
  } catch (error) {
    return fromAccessError(error);
  }
}
