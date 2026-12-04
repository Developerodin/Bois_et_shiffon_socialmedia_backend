import { Prisma, type Opportunity, type OpportunityStatus } from "@prisma/client";
import { z } from "zod";
import { channelsWhere, parsePlatformSelection, PLATFORM_MAP_ROWS, type PlatformSelection } from "@/server/content/platform-filter";
import { settleIdeas } from "@/server/content/idea-lifecycle";
import { ideasInWorkflow, notHeldIdeas } from "@/server/content/workflow-ideas";
import { prisma } from "@/server/db/prisma";
import { IDEAS_MAX_PAGE, IDEAS_PAGE_SIZE, type IdeaFacets, type IdeasPage as SharedIdeasPage, type PlatformKey } from "@/shared";

type Scope = { workspaceId: string; brandId: string };

/** A page of ideas (the Ideas panel's Load more) and the most `limit` asks: shared/ideas.ts. */
const IDEAS_PAGE = IDEAS_PAGE_SIZE;
/** The list a request without paging parameters gets (every caller before paging): the best 100, no cursor, no facets. */
const LEGACY_TAKE = 100;

/**
 * "open": still to decide (new or shortlisted), the panel's To decide; "all": every status; "shortlisted": what Plan
 * posts plans (the wizard reads it apart, so a shortlisted idea ranked past the first 100 open ones is never missed).
 */
const STATUS_SETS = {
  open: ["NEW", "SHORTLISTED"], all: ["NEW", "SHORTLISTED", "DISMISSED", "PLANNED"], shortlisted: ["SHORTLISTED"],
  // The lifecycle's tabs (server/content/idea-lifecycle.ts). "all" keeps its four statuses for the callers before them.
  review: ["NEW"], snoozed: ["SNOOZED"], planned: ["PLANNED"], history: ["DISMISSED", "EXPIRED"], refresh: ["NEEDS_REFRESH"],
} as const satisfies Record<string, readonly OpportunityStatus[]>;
export type IdeaStatusFilter = keyof typeof STATUS_SETS;

/**
 * A page's last sort key: (score desc, createdAt desc, id desc). Not fixed: Scout's dedupe rewrites a NEW idea's score
 * when it finds it again (scout.ts), so an idea can move between pages while someone pages; the panel de-duplicates and
 * starts its pages over after a Scout run. score is 0-100, so a tampered cursor out of range is a 400.
 */
const Cursor = z.object({ s: z.number().int().min(0).max(100), at: z.string().datetime(), id: z.string().min(1).max(64) });
type CursorKey = z.infer<typeof Cursor>;
const toCursor = (o: Pick<Opportunity, "score" | "createdAt" | "id">) => Buffer.from(JSON.stringify({ s: o.score, at: o.createdAt.toISOString(), id: o.id })).toString("base64url");
function fromCursor(s: string): CursorKey | null {
  try {
    const key = Cursor.safeParse(JSON.parse(Buffer.from(s, "base64url").toString("utf8")));
    return key.success ? key.data : null;
  } catch {
    return null;
  }
}

export type IdeasQuery = { status: IdeaStatusFilter; platforms: PlatformSelection; cursor: CursorKey | null; limit: number; facets: boolean };

const PAGED_PARAMS = ["status", "platforms", "unassigned", "cursor", "limit", "facets"] as const;
/** Paging and filters are opt-in: a request with none of their parameters gets the legacy list (legacyIdeas). */
export const isPagedRequest = (params: URLSearchParams) => PAGED_PARAMS.some((p) => params.has(p));

/** The query from a URL's parameters, or the reason it is refused (a 400). */
export function parseIdeasQuery(params: URLSearchParams): IdeasQuery | string {
  const status = params.get("status") ?? "all";
  if (!Object.hasOwn(STATUS_SETS, status)) return `status: ${Object.keys(STATUS_SETS).join(", ")}`;
  const platforms = parsePlatformSelection(params.get("platforms"), params.get("unassigned"));
  if (typeof platforms === "string") return platforms;
  const rawCursor = params.get("cursor");
  if (rawCursor && rawCursor.length > 400) return "cursor: invalid";
  const cursor = rawCursor ? fromCursor(rawCursor) : null;
  if (rawCursor && !cursor) return "cursor: invalid";
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? IDEAS_PAGE : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > IDEAS_MAX_PAGE) return `limit: 1 to ${IDEAS_MAX_PAGE}`;
  const facets = params.get("facets");
  if (facets !== null && facets !== "0" && facets !== "1") return "facets: 0 or 1";
  return { status: status as IdeaStatusFilter, platforms, cursor, limit, facets: facets !== "0" };
}

const ORDER = [{ score: "desc" }, { createdAt: "desc" }, { id: "desc" }] satisfies Prisma.OpportunityOrderByWithRelationInput[];
const brandOnly = (s: Scope) => ({ workspaceId: s.workspaceId, brandId: s.brandId });
const statusIn = (f: IdeaStatusFilter) => ({ status: { in: [...STATUS_SETS[f]] } });

/** The rows after a cursor in ORDER. */
function afterCursor(c: CursorKey | null): Prisma.OpportunityWhereInput {
  if (!c) return {};
  const at = new Date(c.at);
  return { OR: [{ score: { lt: c.s } }, { score: c.s, createdAt: { lt: at } }, { score: c.s, createdAt: at, id: { lt: c.id } }] };
}

/**
 * The one predicate the list, its total and the Unassigned count share: the brand, the status set, the platform
 * selection. Facets pass NO selection (a count says how many you'd see with that option); the cursor is never in it.
 */
export const ideasWhere = (s: Scope, status: IdeaStatusFilter, platforms: PlatformSelection): Prisma.OpportunityWhereInput => ({
  ...brandOnly(s),
  ...statusIn(status),
  AND: [channelsWhere(platforms)],
});

/**
 * The facet counts for a status set, ignoring the platform selection. One grouped query for the platforms (channels
 * unnested, joined to the platform map, counted DISTINCT per idea so Instagram post + carousel counts once).
 */
export async function ideaFacets(s: Scope, status: IdeaStatusFilter): Promise<IdeaFacets> {
  const statuses = [...STATUS_SETS[status]];
  const free = await notHeldIdeas(s);
  const [rows, unassigned, byStatus, shortlistedFree] = await Promise.all([
    prisma.$queryRaw<{ key: PlatformKey; count: number }[]>`
      SELECT m.platform AS key, count(DISTINCT o.id)::int AS count
      FROM "Opportunity" o
      CROSS JOIN LATERAL unnest(o.channels) AS c(ch)
      JOIN unnest(${PLATFORM_MAP_ROWS.channels}::text[], ${PLATFORM_MAP_ROWS.platforms}::text[]) AS m(ch, platform) ON m.ch = c.ch
      WHERE o."workspaceId" = ${s.workspaceId} AND o."brandId" = ${s.brandId} AND o.status = ANY(${statuses}::"OpportunityStatus"[])
      GROUP BY m.platform`,
    prisma.opportunity.count({ where: ideasWhere(s, status, { platforms: [], unassigned: true }) }),
    prisma.opportunity.groupBy({ by: ["status"], where: brandOnly(s), _count: { _all: true } }),
    prisma.opportunity.count({ where: { ...brandOnly(s), status: "SHORTLISTED", ...free } }),
  ]);
  const order = PLATFORM_MAP_ROWS.platforms.filter((p, i, a) => a.indexOf(p) === i);
  return {
    platforms: rows.filter((r) => r.count > 0).sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)),
    unassigned,
    shortlisted: byStatus.find((r) => r.status === "SHORTLISTED")?._count._all ?? 0,
    shortlistedFree,
    ideas: byStatus.reduce((n, r) => n + r._count._all, 0),
    tabs: Object.fromEntries(TABS.map((t) => [t, byStatus.filter((r) => (STATUS_SETS[t] as readonly string[]).includes(r.status)).reduce((n, r) => n + r._count._all, 0)])) as IdeaFacets["tabs"],
  };
}

const TABS = ["review", "shortlisted", "snoozed", "planned", "history", "refresh"] as const;

export type IdeaRow = Opportunity & { inWorkflow: boolean };
export type IdeasPage = SharedIdeasPage<IdeaRow>;

/**
 * A page of the brand's ideas, best first, filtered on the server before paging, so a filter never applies to only the
 * loaded page. The first page carries the total and the facets; Load more pages don't recount.
 * ponytail: scans the brand's ideas for the facets (the brand-first index, then filtering channels in memory); fine to
 * tens of thousands of ideas a brand. Past that, see the migration note in the route.
 */
export async function listIdeas(s: Scope, q: IdeasQuery): Promise<IdeasPage> {
  if (!q.cursor) await settleIdeas(s); // due snoozes and expiries apply on read, not only at the daily sweep
  const where = ideasWhere(s, q.status, q.platforms);
  const [rows, total, facets] = await Promise.all([
    prisma.opportunity.findMany({ where: { AND: [where, afterCursor(q.cursor)] }, orderBy: ORDER, take: q.limit + 1 }),
    q.cursor ? undefined : prisma.opportunity.count({ where }),
    q.cursor || !q.facets ? undefined : ideaFacets(s, q.status),
  ]);
  const page = rows.slice(0, q.limit);
  const held = await ideasInWorkflow(s, page);
  const last = page.at(-1);
  return {
    opportunities: page.map((r) => ({ ...r, inWorkflow: held.has(r.id) })),
    nextCursor: rows.length > page.length && last ? toCursor(last) : null,
    ...(total === undefined ? {} : { total }),
    ...(facets === undefined ? {} : { facets }),
  };
}

/** The list every caller had before paging: the best 100 of every status, no total or facets. */
export async function legacyIdeas(s: Scope): Promise<{ opportunities: IdeaRow[] }> {
  await settleIdeas(s);
  const rows = await prisma.opportunity.findMany({ where: brandOnly(s), orderBy: [{ score: "desc" }, { createdAt: "desc" }], take: LEGACY_TAKE });
  const held = await ideasInWorkflow(s, rows);
  return { opportunities: rows.map((r) => ({ ...r, inWorkflow: held.has(r.id) })) };
}
