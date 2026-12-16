import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { postTimeline } from "@/server/content/timeline";
import { PublishingError } from "@/server/services/publishing";

type Params = { params: Promise<BrandRouteParams & { contentId: string }> };

/** A post's timeline (server/content/timeline.ts): its steps from idea to published, and the agents' runs on it for people who read the agent log. */
export async function GET(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    const { contentId } = await context.params;
    return Response.json(await postTimeline(scope, contentId, scope.perms.has("agents.read"), scope.perms.has("project.members.manage")));
  } catch (error) {
    if (error instanceof PublishingError) return problemResponse({ type: "https://api.brandpilot/errors/publishing", title: error.message, status: error.status, detail: error.message });
    return fromAccessError(error);
  }
}
