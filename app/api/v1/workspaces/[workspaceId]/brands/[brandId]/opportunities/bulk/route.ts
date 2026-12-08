import { z } from "zod";
import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { hitRateLimit, limitKey } from "@/server/auth/rate-limit";
import { actionProblem, applyIdeaAction, IdeaAction } from "@/server/content/idea-lifecycle";
import { IDEA_BULK_MAX } from "@/shared";

const Body = z.intersection(IdeaAction, z.object({ ids: z.array(z.string().min(1).max(64)).min(1).max(IDEA_BULK_MAX) }));

/**
 * One action on up to IDEA_BULK_MAX of the brand's ideas, all or none (content.create): `{ ids, action, reason?, until?,
 * expect? }` → `{ ok, changed: { id, from }[] }` (shared IdeaBulkResult: each idea moved and its status before, for
 * Undo; [] on a retry), or a 404/409 naming the ids that stopped it, nothing changed. expect: the status the caller
 * last saw; an idea this would change that is in another status now is a 409. 30 requests a minute a person, and the
 * ideas changed count against the person's shared row budget (IDEA_ROW_BUDGET, with bulk-filter): a 429 past it. An
 * Undo (a request carrying expect) may use IDEA_UNDO_HEADROOM more.
 */
export async function POST(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "content.create");
    if (scope instanceof Response) return scope;
    const { allowed } = await hitRateLimit(limitKey("ideas-bulk", scope.userId), 30, 60_000);
    if (!allowed) return problemResponse({ type: "https://api.brandpilot/errors/rate-limited", title: "Too many requests", status: 429, detail: "Too many requests: try again in a minute" });
    const body = Body.safeParse(await request.json().catch(() => null));
    if (!body.success) return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 422, detail: `ids: 1 to ${IDEA_BULK_MAX}; action: shortlist, restore, archive, dismiss (reason?) or snooze (until); expect?: a status` });
    const { ids, ...act } = body.data;
    // The headroom goes to any request carrying expect, which is how Undo sends its steps; a client could add expect to
    // an ordinary request for 500 more rows. Accepted: a soft limit, and expect still has to match each idea's status.
    const result = await applyIdeaAction(scope, ids, act as IdeaAction, new Date(), { userId: scope.userId, undo: !!act.expect });
    return result.ok ? Response.json(result) : problemResponse(actionProblem(result));
  } catch (error) {
    return fromAccessError(error);
  }
}
