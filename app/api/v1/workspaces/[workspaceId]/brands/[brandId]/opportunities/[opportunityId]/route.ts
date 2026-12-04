import { z } from "zod";
import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { actionProblem, applyIdeaAction, IdeaAction } from "@/server/content/idea-lifecycle";
import { prisma } from "@/server/db/prisma";

type Params = { params: Promise<BrandRouteParams & { opportunityId: string }> };

/** Before the lifecycle: `{ status }` (NEW resets, SHORTLISTED, DISMISSED); still accepted. */
const Legacy = z.object({ status: z.enum(["NEW", "SHORTLISTED", "DISMISSED"]) });
const LEGACY_ACTION = { NEW: "restore", SHORTLISTED: "shortlist", DISMISSED: "dismiss" } as const;

/**
 * An idea and the posts it became (ContentItem.opportunityId): a PLANNED idea's trace to the Planner's posts.
 */
export async function GET(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    const { opportunityId } = await context.params;
    const idea = await prisma.opportunity.findFirst({
      where: { id: opportunityId, workspaceId: scope.workspaceId, brandId: scope.brandId },
      include: { items: { where: { brandId: scope.brandId }, select: { id: true, title: true, channel: true, status: true, scheduledFor: true }, orderBy: { createdAt: "asc" } } },
    });
    if (!idea) return problemResponse({ type: "https://api.brandpilot/errors/not-found", title: "Not found", status: 404 });
    const { items, ...rest } = idea;
    return Response.json({ opportunity: rest, posts: items });
  } catch (error) {
    return fromAccessError(error);
  }
}

/**
 * Change one idea: `{ action: "shortlist" | "restore" | "dismiss" (reason?) | "snooze" (until) }`, or the legacy
 * `{ status }`. Planned ideas are locked (their posts exist); expired ones stay in History (server/content/idea-lifecycle.ts).
 */
export async function PATCH(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "content.create");
    if (scope instanceof Response) return scope;
    const { opportunityId } = await context.params;
    const json = await request.json().catch(() => null);
    const legacy = Legacy.safeParse(json);
    const body = legacy.success ? IdeaAction.safeParse({ action: LEGACY_ACTION[legacy.data.status] }) : IdeaAction.safeParse(json);
    if (!body.success) return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 422 });
    const result = await applyIdeaAction(scope, [opportunityId], body.data);
    // The legacy answer for a planned or missing idea was a 404 "Not found or already planned"; keep it for those callers.
    if (!result.ok) return legacy.success && result.status === 409 ? problemResponse({ type: "https://api.brandpilot/errors/not-found", title: "Not found or already planned", status: 404 }) : actionProblem(result);
    return Response.json({ ok: true });
  } catch (error) {
    return fromAccessError(error);
  }
}
