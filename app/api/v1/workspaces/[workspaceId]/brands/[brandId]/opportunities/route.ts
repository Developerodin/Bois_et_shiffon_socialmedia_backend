import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { isPagedRequest, legacyIdeas, listIdeas, parseIdeasQuery } from "@/server/content/opportunity-list";

/**
 * Ideas from the Opportunities agent, best first. inWorkflow: waiting in a content workflow (ideasInWorkflow), so
 * another workflow can't choose it.
 *
 * Without paging parameters: the best 100 of every status, `{ opportunities }`, as every caller before paging reads it.
 * With any of them (server/content/opportunity-list.ts): filtered on the server, then paged.
 *   status=open|all|shortlisted|review|snoozed|planned|history (default all; the tabs: shared IDEA_TABS; dismissReason, statusByUserId only with content.create) · platforms=instagram,pinterest (OR) · unassigned=1 (OR with the platforms) ·
 *   q=<title text, case-insensitive> · product=<this brand's product id> · format=post,carousel,reel,story,pin,video (OR) ·
 *   fresh=new|recent|stale (evidenceAt: up to 7 days, 8-30, older; facets.stale = status=review&fresh=stale) · timing=evergreen (all ANDed) ·
 *   sort=best|recent|overlooked (default best; overlooked: NEW ideas only, oldest evidence first) ·
 *   cursor=<nextCursor> (only with the sort it came from: another is a 400) · limit=1..100 (default 20, shared IDEAS_PAGE_SIZE)
 *   facets=0 (a background poll: the counts change only with the ideas, so the panel asks for them apart)
 *   → { opportunities, nextCursor, total?, facets? }; total and facets on the first page (no cursor) only. total counts
 *   every filter; facets (platforms, tabs, stale, ...) count none but the status set.
 * Indexes: every query starts from the brand ([workspaceId, brandId, status, score] for sort=best, [workspaceId,
 * brandId, status, evidenceAt] for recent and overlooked) and tests `channels &&` on that brand's rows; a GIN index on
 * channels alone spans every brand and the planner wouldn't pick it.
 * Measured (EXPLAIN ANALYZE, 100,000 ideas over 20 brands, 5,000 in the brand): a page under 1 ms, the facets 5 ms,
 * both from that index. ponytail: past ~50,000 ideas a brand, add a btree_gin index on ("brandId", channels).
 */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    const params = new URL(request.url).searchParams;
    if (!isPagedRequest(params)) return Response.json(await legacyIdeas(scope, scope.perms.has("content.create")));
    const query = parseIdeasQuery(params);
    if (typeof query === "string") return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 400, detail: query });
    return Response.json(await listIdeas(scope, query, scope.perms.has("content.create")));
  } catch (error) {
    return fromAccessError(error);
  }
}
