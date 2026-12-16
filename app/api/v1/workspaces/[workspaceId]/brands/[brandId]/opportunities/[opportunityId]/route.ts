import { z } from "zod";
import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { hitRateLimit, limitKey } from "@/server/auth/rate-limit";
import { actionProblem, applyIdeaAction, IdeaAction } from "@/server/content/idea-lifecycle";
import { IDEA_DECIDER_SELECT, IDEA_READER_SELECT } from "@/server/content/opportunity-list";
import { prisma } from "@/server/db/prisma";

type Params = { params: Promise<BrandRouteParams & { opportunityId: string }> };

/**
 * An idea and the posts it became (ContentItem.opportunityId): a PLANNED idea's trace to the Planner's posts.
 */
export async function GET(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    const { opportunityId } = await context.params;
    // The list's fields (IDEA_READER_SELECT): brand.read includes client reviewers, who don't see why or by whom an idea
    // was dismissed, nor that it was: one that became a post reads as planned, as in Track; any other isn't found, as it
    // isn't in their list.
    const decider = scope.perms.has("content.create");
    const idea = await prisma.opportunity.findFirst({
      where: { id: opportunityId, workspaceId: scope.workspaceId, brandId: scope.brandId },
      select: {
        ...IDEA_READER_SELECT,
        ...(decider ? IDEA_DECIDER_SELECT : {}),
        items: { where: { brandId: scope.brandId, status: { not: "CANCELLED" } }, select: { id: true, title: true, channel: true, status: true, scheduledFor: true }, orderBy: { createdAt: "asc" } },
      },
    });
    const hidden = !decider && idea?.status === "DISMISSED";
    if (!idea || (hidden && !idea.items.length)) return problemResponse({ type: "https://api.brandpilot/errors/not-found", title: "Not found", status: 404 });
    const { items, ...rest } = idea;
    return Response.json({ opportunity: hidden ? { ...rest, status: "PLANNED" } : rest, posts: items });
  } catch (error) {
    return fromAccessError(error);
  }
}

/** Before the lifecycle: `{ status }` (NEW resets, SHORTLISTED, DISMISSED); still accepted. */
const Legacy = z.object({ status: z.enum(["NEW", "SHORTLISTED", "DISMISSED"]) });
const LEGACY_ACTION = { NEW: "restore", SHORTLISTED: "shortlist", DISMISSED: "dismiss" } as const;

/**
 * Change one idea: `{ action: "shortlist" | "restore" | "archive" | "dismiss" (reason?) | "snooze" (until: tomorrow |
 * next_week | YYYY-MM-DD), expect? }`, or the legacy `{ status }` (server/content/idea-lifecycle.ts) → `{ ok, changed }`
 * as bulk answers (shared IdeaBulkResult; [] when it was already done). expect: the status the caller last saw; a change
 * from another one is a 409. Missing, another brand's or (legacy body) refused: 404 "Not found or already planned", as
 * before; with an action, a refusal is a 409. 120 requests a minute a person (a loose cap: one click is one request).
 */
export async function PATCH(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "content.create");
    if (scope instanceof Response) return scope;
    const { allowed } = await hitRateLimit(limitKey("ideas-action", scope.userId), 120, 60_000);
    if (!allowed) return problemResponse({ type: "https://api.brandpilot/errors/rate-limited", title: "Too many requests", status: 429 });
    const { opportunityId } = await context.params;
    const json: unknown = await request.json().catch(() => null);
    const legacy = Legacy.safeParse(json);
    const body = legacy.success ? IdeaAction.safeParse({ action: LEGACY_ACTION[legacy.data.status] }) : IdeaAction.safeParse(json);
    if (!body.success) return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 422, detail: body.error.issues[0]?.message });
    const result = await applyIdeaAction(scope, [opportunityId], body.data);
    if (result.ok) return Response.json(result);
    if (legacy.success && result.status !== 422) return problemResponse({ type: "https://api.brandpilot/errors/not-found", title: "Not found or already planned", status: 404 });
    return problemResponse(actionProblem(result));
  } catch (error) {
    return fromAccessError(error);
  }
}
