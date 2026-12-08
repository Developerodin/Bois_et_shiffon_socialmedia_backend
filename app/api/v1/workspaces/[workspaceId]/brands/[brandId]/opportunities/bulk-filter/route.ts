import { z } from "zod";
import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { hitRateLimit, limitKey } from "@/server/auth/rate-limit";
import { actionProblem, applyIdeaActionToFilter, IdeaAction } from "@/server/content/idea-lifecycle";
import { parseIdeasQuery } from "@/server/content/opportunity-list";
import { IDEA_FILTER_BULK_MAX, IDEA_TABS } from "@/shared";

const text = z.string().max(500);
/** The list's filter as the paged GET reads it, with status required (not planned: those never move) and no paging. */
const BulkFilter = z.object({
  status: z.enum(IDEA_TABS.filter((t) => t !== "planned") as [string, ...string[]]),
  sort: text.optional(), platforms: text.optional(), unassigned: text.optional(), q: text.optional(), product: text.optional(),
  format: text.optional(), fresh: text.optional(), timing: text.optional(), signal: text.optional(), kind: text.optional(),
}).strict();

const actionFields = z.object({ action: z.string(), reason: z.unknown().optional(), until: z.unknown().optional() }).strict();
const BulkFilterBody = z.object({
  filter: BulkFilter, action: z.string(), reason: z.unknown().optional(), until: z.unknown().optional(),
  preview: z.literal(true).optional(), expectCount: z.number().int().min(0).max(IDEA_FILTER_BULK_MAX).optional(), digest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict().refine((b) => b.preview || (b.expectCount !== undefined && b.digest !== undefined), "expectCount and digest, or preview");

const HELP = `filter: { status: ${IDEA_TABS.filter((t) => t !== "planned").join(", ")}, and the list's other filters and sort; no cursor, limit or facets }; action: shortlist, restore, archive, dismiss (reason?) or snooze (until); then preview: true, or expectCount and digest from the preview`;
const tooMany = (detail: string) => problemResponse({ type: "https://api.brandpilot/errors/rate-limited", title: "Too many requests", status: 429, detail });

/**
 * One action on every idea the list's filter matches that the action can take, at most IDEA_FILTER_BULK_MAX, all or
 * none (content.create; applyIdeaActionToFilter). `{ filter, action, reason?, until?, preview: true }` →
 * IdeaFilterPreview `{ count, max, digest }`; then `{ filter, action, …, expectCount, digest }` → IdeaFilterResult, or a
 * 409 "The group changed" with the new count and digest (re-confirm), a 422 bulk-too-many with the real count, a 429.
 * No `expect`: Undo goes through the bulk route by ids. Limits a person: 30 previews and 10 applies a minute, and the
 * ideas changed count against the row budget shared with the bulk route.
 */
export async function POST(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "content.create");
    if (scope instanceof Response) return scope;
    const raw = await request.json().catch(() => null);
    const body = BulkFilterBody.safeParse(raw);
    const { filter, preview, expectCount, digest, ...rest } = body.success ? body.data : ({} as never);
    const act = body.success ? IdeaAction.safeParse(actionFields.parse(rest)) : null;
    const previewing = body.success ? !!preview : (raw as { preview?: unknown } | null)?.preview === true;
    const { allowed } = await hitRateLimit(limitKey(previewing ? "ideas-bulk-filter-preview" : "ideas-bulk-filter", scope.userId), previewing ? 30 : 10, 60_000);
    if (!allowed) return tooMany("Too many requests: try again in a minute");
    if (!body.success || !act?.success) return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 422, detail: HELP });
    const query = parseIdeasQuery(new URLSearchParams(filter as Record<string, string>));
    if (typeof query === "string") return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 422, detail: `filter.${query}` });
    const result = await applyIdeaActionToFilter(scope, query, filter as Record<string, string>, act.data, preview ? { preview: true } : { expectCount: expectCount!, digest: digest! });
    return result.ok ? Response.json(result) : problemResponse(actionProblem(result));
  } catch (error) {
    return fromAccessError(error);
  }
}
