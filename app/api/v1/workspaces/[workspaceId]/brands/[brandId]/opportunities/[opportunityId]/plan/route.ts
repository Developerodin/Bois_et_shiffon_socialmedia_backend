import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { hitRateLimit, limitKey } from "@/server/auth/rate-limit";
import { IdeaPlanError, ideaPlanStart, planIdea } from "@/server/services/idea-plan";
import type { IdeaPlanned, IdeaPlanStart } from "@/shared";

type Params = { params: Promise<BrandRouteParams & { opportunityId: string }> };

/** "Plan post" on an idea: GET what its window starts with, POST the posts a person chose (shared/idea-plan.ts). */
export async function GET(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "content.create");
    if (scope instanceof Response) return scope;
    return Response.json((await ideaPlanStart(scope, (await context.params).opportunityId)) satisfies IdeaPlanStart);
  } catch (error) {
    return toProblem(error);
  }
}

/** The ideas' own limit (PATCH opportunities/:id): 120 requests a minute a person. */
export async function POST(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "content.create");
    if (scope instanceof Response) return scope;
    const { allowed } = await hitRateLimit(limitKey("ideas-action", scope.userId), 120, 60_000);
    if (!allowed) return problemResponse({ type: "https://api.brandpilot/errors/rate-limited", title: "Too many requests", status: 429, detail: "Too many requests: try again in a minute" });
    const { posts, repeated } = await planIdea(scope, (await context.params).opportunityId, await request.json().catch(() => null));
    return Response.json({ posts } satisfies IdeaPlanned, { status: repeated ? 200 : 201 });
  } catch (error) {
    return toProblem(error);
  }
}

function toProblem(error: unknown) {
  if (!(error instanceof IdeaPlanError)) return fromAccessError(error);
  const type = error.status === 404 ? "not-found" : error.status === 409 ? "conflict" : "validation";
  return problemResponse({
    type: `https://api.brandpilot/errors/${type}`, title: error.message, status: error.status, detail: error.message,
    ...(error.code ? { code: error.code } : {}), ...(error.posts ? { posts: error.posts } : {}),
  });
}
