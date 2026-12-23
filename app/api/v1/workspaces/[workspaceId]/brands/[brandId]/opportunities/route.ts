import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { hitRateLimit, limitKey } from "@/server/auth/rate-limit";
import { IDEAS_READS_PER_MINUTE, isPagedRequest, legacyIdeas, listIdeas, parseIdeasQuery } from "@/server/content/opportunity-list";

/**
 * Ideas from the Opportunities agent, best first. inWorkflow: waiting in a content workflow (ideasInWorkflow), so
 * another workflow can't choose it.
 *
 * Without paging parameters: the best 100 of every status, `{ opportunities }`, as every caller before paging reads it.
 * With any of them (server/content/opportunity-list.ts): filtered on the server, then paged.
 *   status=open|all|shortlisted|review|snoozed|planned|history (default all; the tabs: shared IDEA_TABS; dismissReason, statusByUserId only with content.create) · platforms=instagram,pinterest (OR) · unassigned=1 (OR with the platforms) ·
 *   q=<title text, case-insensitive> · product=<this brand's product id> · format=post,carousel,reel,story,pin,video (OR) ·
 *   fresh=new|recent|stale (evidenceAt: up to 7 days, 8-30, older; facets.stale = status=review&fresh=stale) · timing=evergreen ·
 *   signal=product_fit (features a live catalogue product, as the chip) · kind=expired (status=history only: "Window passed", held ideas left out) (all ANDed) ·
 *   sort=best|recent|overlooked|fit (default best; overlooked: NEW ideas only, oldest evidence first; fit: "Best first", Scout's
 *   advice then product fit, six tiers each in best's order) ·
 *   cursor=<nextCursor> (only with the sort it came from: another is a 400) · limit=1..100 (default 20, shared IDEAS_PAGE_SIZE)
 *   facets=0 (a background poll: the counts change only with the ideas, so the panel asks for them apart)
 *   → { opportunities, nextCursor, total?, facets? }; total and facets on the first page (no cursor) only. total counts
 *   every filter; facets (platforms, tabs, stale, ...) count none but the status set.
 * Indexes: every query starts from the brand ([workspaceId, brandId, status, score] for sort=best, [workspaceId,
 * brandId, status, evidenceAt] for recent and overlooked) and tests `channels &&` on that brand's rows; a GIN index on
 * channels alone spans every brand and the planner wouldn't pick it.
 * Measured (EXPLAIN ANALYZE, 100,000 ideas over 20 brands, 5,000 in the brand): a page under 1 ms, the facets 5 ms,
 * both from that index. ponytail: past ~50,000 ideas a brand, add a btree_gin index on ("brandId", channels).
 * sort=fit measured end to end (2026-12-08, tests/db/idea-list-fit-measure.db.test.ts, Docker Postgres, 5,000 ideas a
 * brand, 200 products): each tier read 1-4 ms, none over 5; a page reads 1-4 tiers in sequence (6 at most: tiers
 * that end empty), the live-product lookup beside the holds (2-3 ms). Handler time 7-28 ms against 9-24 ms for
 * sort=best on the same data; the slowest single query is still the first page's facets, as before. No index added
 * (the 20 ms rule is per query; the time is the chain). On Neon each extra tier read is one more round trip: a fit page
 * costs (tiers read - 1) x the Neon round trip over sort=best. If that shows, read the remaining tiers together with a
 * cap on parallel reads (listIdeas readTiers).
 */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    const params = new URL(request.url).searchParams;
    if (!isPagedRequest(params)) return Response.json(await legacyIdeas(scope, scope.perms.has("content.create")));
    // The paged list, per person (owner, Phase 3 review M2: 300 a minute). Every paged GET counts, across brands and
    // tabs: page 1 and the facets, the Load more tail again after each action (1 request up to 100 loaded, 2 at 200),
    // Plan's two idea lists, the Ideas panel's 6 s poll (10 a minute) and review's prefetch. Keyboard triage at about a
    // decision a second makes 2 to 6 reads each: 80 to 160 a minute at 20 to 200 loaded, so 300 leaves headroom and
    // still tells a runaway client to stop. On a 429 the list waits a minute and shows the last update; decisions still go
    // through. The bucket is one upsert, sent while the list is read, so it adds no round trip of its own; a refused request
    // has then read the list for nothing. The legacy list above (mobile, reels, the strip) keeps no limit, as before.
    const query = parseIdeasQuery(params);
    const list = typeof query === "string" ? null : listIdeas(scope, query, scope.perms.has("content.create"));
    list?.catch(() => {}); // awaited below, but not after a 429 or a failed count: its own failure is then nobody's
    const { allowed } = await hitRateLimit(limitKey("ideas-read", scope.userId), IDEAS_READS_PER_MINUTE, 60_000);
    if (!allowed) return problemResponse({ type: "https://api.brandpilot/errors/rate-limited", title: "Too many requests", status: 429, detail: "Too many reads of the ideas: wait a minute" });
    if (typeof query === "string") return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 400, detail: query });
    return Response.json(await list);
  } catch (error) {
    return fromAccessError(error);
  }
}
