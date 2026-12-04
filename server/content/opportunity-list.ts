import { Prisma, type Opportunity, type OpportunityStatus } from "@prisma/client";
import { z } from "zod";
import { channelsWhere, parsePlatformSelection, PLATFORM_MAP_ROWS, type PlatformSelection } from "@/server/content/platform-filter";
import { ideasInWorkflow, notHeldIdeas } from "@/server/content/workflow-ideas";
import { prisma } from "@/server/db/prisma";
import { IDEA_LEGACY_STATUSES, IDEA_TABS, IDEAS_MAX_PAGE, IDEAS_PAGE_SIZE, ideaSignals, type IdeaFacets, type IdeaProduct, type IdeaSignal, type IdeaTab, type IdeasPage as SharedIdeasPage, type PlatformKey } from "@/shared";

type Scope = { workspaceId: string; brandId: string };

/** A page of ideas (the Ideas panel's Load more) and the most `limit` asks: shared/ideas.ts. */
const IDEAS_PAGE = IDEAS_PAGE_SIZE;
/** The list a request without paging parameters gets (every caller before paging): the best 100, no cursor, no facets. */
const LEGACY_TAKE = 100;

/**
 * The status filters, each one predicate as a Prisma where and as SQL (the platform facets), at the request's `now`.
 * "open", "all", "shortlisted": the sets every caller before the lifecycle knows ("all" never shows a lifecycle status;
 * "shortlisted" is what Plan posts plans). The lifecycle tabs (shared IDEA_TABS) read snooze dates and windows in the
 * query, so an idea moves tab on time whatever the daily sweep (server/content/idea-lifecycle.ts settleIdeas) has
 * written yet: a snooze whose date came is To review; an open idea past its window is History.
 */
const live = (now: Date): Prisma.OpportunityWhereInput => ({ OR: [{ validUntil: null }, { validUntil: { gt: now } }] });
const liveSql = (now: Date) => Prisma.sql`(o."validUntil" IS NULL OR o."validUntil" > ${now})`;
const inSet = (set: readonly OpportunityStatus[]) => ({
  where: (): Prisma.OpportunityWhereInput => ({ status: { in: [...set] } }),
  sql: () => Prisma.sql`o.status = ANY(${[...set]}::"OpportunityStatus"[])`,
});
const FILTERS = {
  open: inSet(["NEW", "SHORTLISTED"]),
  all: inSet(IDEA_LEGACY_STATUSES),
  shortlisted: {
    where: (now: Date): Prisma.OpportunityWhereInput => ({ status: "SHORTLISTED", AND: [live(now)] }),
    sql: (now: Date) => Prisma.sql`o.status = 'SHORTLISTED' AND ${liveSql(now)}`,
  },
  review: {
    where: (now: Date): Prisma.OpportunityWhereInput => ({ OR: [{ status: { in: ["NEW", "NEEDS_REFRESH"] } }, { status: "SNOOZED", snoozedUntil: { lte: now } }], AND: [live(now)] }),
    sql: (now: Date) => Prisma.sql`(o.status IN ('NEW', 'NEEDS_REFRESH') OR (o.status = 'SNOOZED' AND o."snoozedUntil" <= ${now})) AND ${liveSql(now)}`,
  },
  snoozed: {
    where: (now: Date): Prisma.OpportunityWhereInput => ({ status: "SNOOZED", snoozedUntil: { gt: now }, AND: [live(now)] }),
    sql: (now: Date) => Prisma.sql`o.status = 'SNOOZED' AND o."snoozedUntil" > ${now} AND ${liveSql(now)}`,
  },
  planned: inSet(["PLANNED"]),
  history: {
    where: (now: Date): Prisma.OpportunityWhereInput => ({ OR: [{ status: { in: ["DISMISSED", "EXPIRED", "ARCHIVED"] } }, { status: { in: ["NEW", "SHORTLISTED", "SNOOZED", "NEEDS_REFRESH"] }, validUntil: { lte: now } }] }),
    sql: (now: Date) => Prisma.sql`(o.status IN ('DISMISSED', 'EXPIRED', 'ARCHIVED') OR (o.status IN ('NEW', 'SHORTLISTED', 'SNOOZED', 'NEEDS_REFRESH') AND o."validUntil" <= ${now}))`,
  },
} satisfies Record<"open" | "all" | IdeaTab, { where: (now: Date) => Prisma.OpportunityWhereInput; sql: (now: Date) => Prisma.Sql }>;
export type IdeaStatusFilter = keyof typeof FILTERS;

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
  if (!Object.hasOwn(FILTERS, status)) return `status: ${Object.keys(FILTERS).join(", ")}`;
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
export const ideasWhere = (s: Scope, status: IdeaStatusFilter, platforms: PlatformSelection, now: Date): Prisma.OpportunityWhereInput => ({
  ...brandOnly(s),
  AND: [FILTERS[status].where(now), channelsWhere(platforms)],
});

/**
 * The facet counts for a status set, ignoring the platform selection. One grouped query for the platforms (channels
 * unnested, joined to the platform map, counted DISTINCT per idea so Instagram post + carousel counts once).
 */
export async function ideaFacets(s: Scope, status: IdeaStatusFilter, now = new Date()): Promise<IdeaFacets> {
  const free = await notHeldIdeas(s);
  const [rows, unassigned, byStatus, shortlistedFree, tabs] = await Promise.all([
    prisma.$queryRaw<{ key: PlatformKey; count: number }[]>`
      SELECT m.platform AS key, count(DISTINCT o.id)::int AS count
      FROM "Opportunity" o
      CROSS JOIN LATERAL unnest(o.channels) AS c(ch)
      JOIN unnest(${PLATFORM_MAP_ROWS.channels}::text[], ${PLATFORM_MAP_ROWS.platforms}::text[]) AS m(ch, platform) ON m.ch = c.ch
      WHERE o."workspaceId" = ${s.workspaceId} AND o."brandId" = ${s.brandId} AND ${FILTERS[status].sql(now)}
      GROUP BY m.platform`,
    prisma.opportunity.count({ where: ideasWhere(s, status, { platforms: [], unassigned: true }, now) }),
    prisma.opportunity.groupBy({ by: ["status"], where: brandOnly(s), _count: { _all: true } }),
    prisma.opportunity.count({ where: { ...brandOnly(s), status: "SHORTLISTED", ...free } }),
    // Each tab's count with the tab's own predicate, in one scan of the brand's ideas.
    prisma.$queryRaw<Record<IdeaTab, number>[]>`
      SELECT ${Prisma.join(IDEA_TABS.map((t) => Prisma.sql`count(*) FILTER (WHERE ${FILTERS[t].sql(now)})::int AS ${Prisma.raw(`"${t}"`)}`))}
      FROM "Opportunity" o WHERE o."workspaceId" = ${s.workspaceId} AND o."brandId" = ${s.brandId}`,
  ]);
  const order = PLATFORM_MAP_ROWS.platforms.filter((p, i, a) => a.indexOf(p) === i);
  return {
    platforms: rows.filter((r) => r.count > 0).sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)),
    unassigned,
    shortlisted: byStatus.find((r) => r.status === "SHORTLISTED")?._count._all ?? 0,
    shortlistedFree,
    ideas: byStatus.reduce((n, r) => n + r._count._all, 0),
    tabs: tabs[0]!,
  };
}

/**
 * Fields a reviewer without content.create doesn't get: who decided on an idea and why it was dismissed. score stays
 * for everyone: the web's wizard sorts by it (lib/workflow.ts plannableIdeas, defaultKept).
 */
type DeciderOnly = "dismissReason" | "statusByUserId";
export type IdeaRow = Omit<Opportunity, DeciderOnly> & Partial<Pick<Opportunity, DeciderOnly>> & {
  inWorkflow: boolean; products: IdeaProduct[]; signals: IdeaSignal[]; postIds?: string[];
};

/**
 * The page's rows as the caller may see them: whether a workflow holds each, the catalogue products it features (this
 * brand's, not archived, in the idea's order, with Scout's reason; ids that don't resolve are dropped, never shown),
 * its signals (shared/idea-signals.ts), postIds for planned ideas, and the decider fields only for deciders. One query
 * each for holds, products and posts per page, run together.
 */
async function toRows(s: Scope, rows: Opportunity[], decider: boolean): Promise<IdeaRow[]> {
  const planned = rows.filter((r) => r.status === "PLANNED").map((r) => r.id);
  const ids = [...new Set(rows.flatMap((r) => r.productIds))];
  const [held, products, posts] = await Promise.all([
    ideasInWorkflow(s, rows),
    ids.length
      ? prisma.product.findMany({ where: { ...brandOnly(s), id: { in: ids }, archivedAt: null }, select: { id: true, title: true, sku: true, imageUrl: true } })
      : [],
    planned.length ? prisma.contentItem.findMany({ where: { brandId: s.brandId, opportunityId: { in: planned } }, select: { id: true, opportunityId: true } }) : [],
  ]);
  const byId = new Map(products.map((p) => [p.id, p]));
  return rows.map(({ dismissReason, statusByUserId, ...r }) => {
    const reasons = (r.productReasons ?? {}) as Record<string, unknown>;
    const linked = r.productIds.flatMap((id) => {
      const p = byId.get(id);
      return p ? [{ ...p, reason: typeof reasons[id] === "string" ? (reasons[id] as string) : null }] : [];
    });
    return {
      ...r,
      ...(decider ? { dismissReason, statusByUserId } : {}),
      inWorkflow: held.has(r.id),
      products: linked,
      signals: ideaSignals({ decision: r.decision, timing: r.timing, products: linked }),
      ...(r.status === "PLANNED" ? { postIds: posts.filter((p) => p.opportunityId === r.id).map((p) => p.id) } : {}),
    };
  });
}
export type IdeasPage = SharedIdeasPage<IdeaRow>;

/**
 * A page of the brand's ideas, best first, filtered on the server before paging, so a filter never applies to only the
 * loaded page. The first page carries the total and the facets; Load more pages don't recount.
 * ponytail: scans the brand's ideas for the facets (the brand-first index, then filtering channels in memory); fine to
 * tens of thousands of ideas a brand. Past that, see the migration note in the route.
 */
export async function listIdeas(s: Scope, q: IdeasQuery, decider: boolean, now = new Date()): Promise<IdeasPage> {
  const where = ideasWhere(s, q.status, q.platforms, now);
  const [rows, total, facets] = await Promise.all([
    prisma.opportunity.findMany({ where: { AND: [where, afterCursor(q.cursor)] }, orderBy: ORDER, take: q.limit + 1 }),
    q.cursor ? undefined : prisma.opportunity.count({ where }),
    q.cursor || !q.facets ? undefined : ideaFacets(s, q.status, now),
  ]);
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    opportunities: await toRows(s, page, decider),
    nextCursor: rows.length > page.length && last ? toCursor(last) : null,
    ...(total === undefined ? {} : { total }),
    ...(facets === undefined ? {} : { facets }),
  };
}

/**
 * The list every caller had before paging: the best 100 of the four statuses its callers (mobile, reels, the workflow
 * strip) know, so they never meet a lifecycle status; no total or facets.
 */
export async function legacyIdeas(s: Scope, decider: boolean): Promise<{ opportunities: IdeaRow[] }> {
  const rows = await prisma.opportunity.findMany({ where: { ...brandOnly(s), status: { in: [...IDEA_LEGACY_STATUSES] } }, orderBy: [{ score: "desc" }, { createdAt: "desc" }], take: LEGACY_TAKE });
  return { opportunities: await toRows(s, rows, decider) };
}
