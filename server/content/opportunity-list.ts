import { Prisma, type Opportunity, type OpportunityStatus } from "@prisma/client";
import { z } from "zod";
import { likeLiteral } from "@/server/catalog/products";
import { channelsWhere, parsePlatformSelection, PLATFORM_MAP_ROWS, type PlatformSelection } from "@/server/content/platform-filter";
import { heldWorkflowIds, ideasInWorkflow } from "@/server/content/workflow-ideas";
import { prisma } from "@/server/db/prisma";
import {
  EVERGREEN_WORDS, IDEA_FORMATS, IDEA_FRESHNESS, IDEA_LEGACY_STATUSES, IDEA_NEW_DAYS, IDEA_SORTS, IDEA_STALE_DAYS, IDEA_TABS, IDEAS_MAX_PAGE, IDEAS_PAGE_SIZE,
  ideaSignals, PLATFORM_CHANNEL_LIST, type IdeaFacets, type IdeaFormat, type IdeaFreshness, type IdeaProduct, type IdeaSignal, type IdeaSort, type IdeaTab,
  type IdeasPage as SharedIdeasPage, type PlatformKey,
} from "@/shared";

type Scope = { workspaceId: string; brandId: string };

/** A page of ideas (the Ideas panel's Load more) and the most `limit` asks: shared/ideas.ts. */
const IDEAS_PAGE = IDEAS_PAGE_SIZE;
/** The list a request without paging parameters gets (every caller before paging): the best 100, no cursor, no facets. */
const LEGACY_TAKE = 100;

/** What the status filters read besides the row: the request's time, and the workflows holding their ideas now. */
export type IdeasAt = { now: Date; holding: string[] };

/**
 * The status filters, each one predicate as a Prisma where and as SQL (the facet counts), at the request's `now`.
 * "open", "all", "shortlisted": the sets every caller before the lifecycle knows ("all" never shows a lifecycle status;
 * "shortlisted" is what Plan posts plans). The lifecycle tabs (shared IDEA_TABS) read snooze dates and windows in the
 * query, so an idea moves tab on time whatever the daily sweep (server/content/idea-lifecycle.ts settleIdeas) has
 * written yet: a snooze whose date came is To review; an open idea past its window is History. To review leaves out a
 * NEW idea a running workflow holds (ideasInWorkflow's sense: it waits for its person's review in that workflow).
 */
const live = (now: Date): Prisma.OpportunityWhereInput => ({ OR: [{ validUntil: null }, { validUntil: { gt: now } }] });
const liveSql = (now: Date) => Prisma.sql`(o."validUntil" IS NULL OR o."validUntil" > ${now})`;
// Written out for null workflowIds: a bare NOT (workflowId IN ...) is NULL for them and would drop the row.
const notHeldNew = (holding: string[]): Prisma.OpportunityWhereInput => ({ OR: [{ status: { not: "NEW" } }, { workflowId: null }, { workflowId: { notIn: holding } }] });
const notHeldNewSql = (holding: string[]) => Prisma.sql`(o.status <> 'NEW' OR o."workflowId" IS NULL OR NOT (o."workflowId" = ANY(${holding}::text[])))`;
const inSet = (set: readonly OpportunityStatus[]) => ({
  where: (): Prisma.OpportunityWhereInput => ({ status: { in: [...set] } }),
  sql: () => Prisma.sql`o.status = ANY(${[...set]}::"OpportunityStatus"[])`,
});
const FILTERS = {
  open: inSet(["NEW", "SHORTLISTED"]),
  all: inSet(IDEA_LEGACY_STATUSES),
  shortlisted: {
    where: ({ now }: IdeasAt): Prisma.OpportunityWhereInput => ({ status: "SHORTLISTED", AND: [live(now)] }),
    sql: ({ now }: IdeasAt) => Prisma.sql`o.status = 'SHORTLISTED' AND ${liveSql(now)}`,
  },
  review: {
    where: ({ now, holding }: IdeasAt): Prisma.OpportunityWhereInput => ({ OR: [{ status: { in: ["NEW", "NEEDS_REFRESH"] } }, { status: "SNOOZED", snoozedUntil: { lte: now } }], AND: [live(now), notHeldNew(holding)] }),
    sql: ({ now, holding }: IdeasAt) => Prisma.sql`(o.status IN ('NEW', 'NEEDS_REFRESH') OR (o.status = 'SNOOZED' AND o."snoozedUntil" <= ${now})) AND ${liveSql(now)} AND ${notHeldNewSql(holding)}`,
  },
  snoozed: {
    where: ({ now }: IdeasAt): Prisma.OpportunityWhereInput => ({ status: "SNOOZED", snoozedUntil: { gt: now }, AND: [live(now)] }),
    sql: ({ now }: IdeasAt) => Prisma.sql`o.status = 'SNOOZED' AND o."snoozedUntil" > ${now} AND ${liveSql(now)}`,
  },
  planned: inSet(["PLANNED"]),
  history: {
    where: ({ now }: IdeasAt): Prisma.OpportunityWhereInput => ({ OR: [{ status: { in: ["DISMISSED", "EXPIRED", "ARCHIVED"] } }, { status: { in: ["NEW", "SHORTLISTED", "SNOOZED", "NEEDS_REFRESH"] }, validUntil: { lte: now } }] }),
    sql: ({ now }: IdeasAt) => Prisma.sql`(o.status IN ('DISMISSED', 'EXPIRED', 'ARCHIVED') OR (o.status IN ('NEW', 'SHORTLISTED', 'SNOOZED', 'NEEDS_REFRESH') AND o."validUntil" <= ${now}))`,
  },
} satisfies Record<"open" | "all" | IdeaTab, { where: (at: IdeasAt) => Prisma.OpportunityWhereInput; sql: (at: IdeasAt) => Prisma.Sql }>;
export type IdeaStatusFilter = keyof typeof FILTERS;

/**
 * A page's last sort key, with its sort (`o`; a cursor from before sorts has none and is `best`'s). best: (score desc,
 * createdAt desc, id desc), `s` the score, `at` createdAt. recent: (evidenceAt desc, id desc); overlooked: (evidenceAt
 * asc, id asc); `at` evidenceAt. Not fixed: Scout's dedupe rewrites a NEW idea's score and evidenceAt when it finds it
 * again (scout.ts), so an idea can move between pages while someone pages; the panel de-duplicates and starts its
 * pages over after a Scout run. score is 0-100, so a tampered cursor out of range is a 400.
 */
const Cursor = z
  .object({ o: z.enum(IDEA_SORTS).default("best"), s: z.number().int().min(0).max(100).optional(), at: z.string().datetime(), id: z.string().min(1).max(64) })
  .refine((c) => (c.o === "best") === (c.s !== undefined));
type CursorKey = z.infer<typeof Cursor>;
function fromCursor(s: string): CursorKey | null {
  try {
    const key = Cursor.safeParse(JSON.parse(Buffer.from(s, "base64url").toString("utf8")));
    return key.success ? key.data : null;
  } catch {
    return null;
  }
}

type Row = Pick<Opportunity, "score" | "createdAt" | "evidenceAt" | "id">;
/**
 * Each sort: its order, the rows after a cursor in it, its cursor for a row, and what it adds to the list's where.
 * best reads the [workspaceId, brandId, status, score] index; recent and overlooked the [workspaceId, brandId, status,
 * evidenceAt] one (per status: a tab of several statuses merges or sorts them, fine to tens of thousands a brand).
 */
const SORTS: Record<IdeaSort, { order: Prisma.OpportunityOrderByWithRelationInput[]; after: (c: CursorKey) => Prisma.OpportunityWhereInput; key: (o: Row) => object; where?: Prisma.OpportunityWhereInput }> = {
  best: {
    order: [{ score: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    after: (c) => {
      const at = new Date(c.at);
      return { OR: [{ score: { lt: c.s } }, { score: c.s, createdAt: { lt: at } }, { score: c.s, createdAt: at, id: { lt: c.id } }] };
    },
    key: (o) => ({ o: "best", s: o.score, at: o.createdAt.toISOString(), id: o.id }),
  },
  recent: {
    order: [{ evidenceAt: "desc" }, { id: "desc" }],
    after: (c) => ({ OR: [{ evidenceAt: { lt: new Date(c.at) } }, { evidenceAt: new Date(c.at), id: { lt: c.id } }] }),
    key: (o) => ({ o: "recent", at: o.evidenceAt.toISOString(), id: o.id }),
  },
  overlooked: {
    order: [{ evidenceAt: "asc" }, { id: "asc" }],
    after: (c) => ({ OR: [{ evidenceAt: { gt: new Date(c.at) } }, { evidenceAt: new Date(c.at), id: { gt: c.id } }] }),
    key: (o) => ({ o: "overlooked", at: o.evidenceAt.toISOString(), id: o.id }),
    where: { status: "NEW" },
  },
};
const toCursor = (sort: IdeaSort, o: Row) => Buffer.from(JSON.stringify(SORTS[sort].key(o))).toString("base64url");

/** The narrowing filters (q, product, format, fresh, timing) and the sort: zod, each refusal naming what it takes. */
const csv = <T extends readonly [string, ...string[]]>(values: T) =>
  z.string().transform((v) => [...new Set(v.split(",").map((x) => x.trim()).filter(Boolean))]).pipe(z.array(z.enum(values)).min(1));
const Narrow = z.object({
  sort: z.enum(IDEA_SORTS).default("best"),
  q: z.string().trim().max(200).transform((v) => v || undefined).optional(),
  product: z.string().min(1).max(64).optional(),
  format: csv(IDEA_FORMATS).optional(),
  fresh: z.enum(IDEA_FRESHNESS).optional(),
  timing: z.literal("evergreen").optional(),
});
const NARROW_HELP: Record<keyof z.infer<typeof Narrow>, string> = {
  sort: IDEA_SORTS.join(", "),
  q: "at most 200 characters",
  product: "a product id",
  format: `one or more of ${IDEA_FORMATS.join(", ")}, comma-separated`,
  fresh: IDEA_FRESHNESS.join(", "),
  timing: "evergreen",
};
type Narrowing = { q?: string; product?: string; format?: IdeaFormat[]; fresh?: IdeaFreshness; timing?: "evergreen" };

export type IdeasQuery = { status: IdeaStatusFilter; platforms: PlatformSelection; sort: IdeaSort; narrow: Narrowing; cursor: CursorKey | null; limit: number; facets: boolean };

const PAGED_PARAMS = ["status", "platforms", "unassigned", "cursor", "limit", "facets", ...(Object.keys(NARROW_HELP) as (keyof typeof NARROW_HELP)[])] as const;
/** Paging and filters are opt-in: a request with none of their parameters gets the legacy list (legacyIdeas). */
export const isPagedRequest = (params: URLSearchParams) => PAGED_PARAMS.some((p) => params.has(p));

/** The query from a URL's parameters, or the reason it is refused (a 400). */
export function parseIdeasQuery(params: URLSearchParams): IdeasQuery | string {
  const status = params.get("status") ?? "all";
  if (!Object.hasOwn(FILTERS, status)) return `status: ${Object.keys(FILTERS).join(", ")}`;
  const platforms = parsePlatformSelection(params.get("platforms"), params.get("unassigned"));
  if (typeof platforms === "string") return platforms;
  const narrowed = Narrow.safeParse(Object.fromEntries((Object.keys(NARROW_HELP) as (keyof typeof NARROW_HELP)[]).flatMap((k) => (params.has(k) ? [[k, params.get(k)]] : []))));
  if (!narrowed.success) {
    const key = narrowed.error.issues[0]!.path[0] as keyof typeof NARROW_HELP;
    return `${key}: ${NARROW_HELP[key]}`;
  }
  const { sort, ...narrow } = narrowed.data;
  const rawCursor = params.get("cursor");
  if (rawCursor && rawCursor.length > 400) return "cursor: invalid";
  const cursor = rawCursor ? fromCursor(rawCursor) : null;
  if (rawCursor && !cursor) return "cursor: invalid";
  if (cursor && cursor.o !== sort) return `cursor: from sort=${cursor.o}, not sort=${sort}; start again without it`;
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? IDEAS_PAGE : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > IDEAS_MAX_PAGE) return `limit: 1 to ${IDEAS_MAX_PAGE}`;
  const facets = params.get("facets");
  if (facets !== null && facets !== "0" && facets !== "1") return "facets: 0 or 1";
  return { status: status as IdeaStatusFilter, platforms, sort, narrow, cursor, limit, facets: facets !== "0" };
}

const brandOnly = (s: Scope) => ({ workspaceId: s.workspaceId, brandId: s.brandId });
const DAY_MS = 86_400_000;
const daysAgo = (now: Date, n: number) => new Date(now.getTime() - n * DAY_MS);

/** The channels a format stands for: every platform channel ending in it (post: Instagram, Facebook, Threads, ...). */
const channelsOfFormats = (formats: readonly IdeaFormat[]) => PLATFORM_CHANNEL_LIST.filter((c) => formats.some((f) => c.endsWith(`_${f.toUpperCase()}`)));

/**
 * The narrowing filters as Prisma wheres, ANDed by the caller. `productOk`: the product is this brand's and not
 * archived (looked up by the caller); otherwise the filter matches nothing, as a row never shows such a product.
 */
function narrowWhere(n: Narrowing, now: Date, productOk: boolean): Prisma.OpportunityWhereInput[] {
  const out: Prisma.OpportunityWhereInput[] = [];
  if (n.q) out.push({ title: { contains: likeLiteral(n.q), mode: "insensitive" } });
  if (n.product) out.push(productOk ? { productIds: { has: n.product } } : { id: { in: [] } });
  if (n.format) out.push({ channels: { hasSome: channelsOfFormats(n.format) } });
  if (n.fresh === "new") out.push({ evidenceAt: { gte: daysAgo(now, IDEA_NEW_DAYS) } });
  if (n.fresh === "recent") out.push({ evidenceAt: { lt: daysAgo(now, IDEA_NEW_DAYS), gte: daysAgo(now, IDEA_STALE_DAYS) } });
  if (n.fresh === "stale") out.push({ evidenceAt: { lt: daysAgo(now, IDEA_STALE_DAYS) } });
  // The same words as the Evergreen chip (shared isEvergreenTiming), each a case-insensitive contains.
  if (n.timing === "evergreen") out.push({ OR: EVERGREEN_WORDS.map((w) => ({ timing: { contains: likeLiteral(w), mode: "insensitive" as const } })) });
  return out;
}

/**
 * The predicate the Unassigned count and the list share: the brand, the status set, the platform selection. Facets
 * pass NO selection (a count says how many you'd see with that option); the list ANDs the narrowing filters and its
 * sort's own where onto it (listIdeas); the cursor is never in it.
 */
export const ideasWhere = (s: Scope, status: IdeaStatusFilter, platforms: PlatformSelection, at: IdeasAt): Prisma.OpportunityWhereInput => ({
  ...brandOnly(s),
  AND: [FILTERS[status].where(at), channelsWhere(platforms)],
});

/**
 * The facet counts for a status set, ignoring the platform selection and the narrowing filters. One grouped query for
 * the platforms (channels unnested, joined to the platform map, counted DISTINCT per idea so Instagram post + carousel
 * counts once).
 */
export async function ideaFacets(s: Scope, status: IdeaStatusFilter, at: IdeasAt): Promise<IdeaFacets> {
  const { now, holding } = at;
  const [rows, unassigned, byStatus, shortlistedFree, counts] = await Promise.all([
    prisma.$queryRaw<{ key: PlatformKey; count: number }[]>`
      SELECT m.platform AS key, count(DISTINCT o.id)::int AS count
      FROM "Opportunity" o
      CROSS JOIN LATERAL unnest(o.channels) AS c(ch)
      JOIN unnest(${PLATFORM_MAP_ROWS.channels}::text[], ${PLATFORM_MAP_ROWS.platforms}::text[]) AS m(ch, platform) ON m.ch = c.ch
      WHERE o."workspaceId" = ${s.workspaceId} AND o."brandId" = ${s.brandId} AND ${FILTERS[status].sql(at)}
      GROUP BY m.platform`,
    prisma.opportunity.count({ where: ideasWhere(s, status, { platforms: [], unassigned: true }, at) }),
    prisma.opportunity.groupBy({ by: ["status"], where: brandOnly(s), _count: { _all: true } }),
    // notHeldIdeas' filter, from the holding workflows this request already read.
    prisma.opportunity.count({ where: { ...brandOnly(s), status: "SHORTLISTED", OR: [{ workflowId: null }, { workflowId: { notIn: holding } }] } }),
    // Each tab's count with the tab's own predicate, and stale (To review's NEW ideas with old evidence: fresh=stale's
    // cut), in one scan of the brand's ideas.
    prisma.$queryRaw<(Record<IdeaTab, number> & { stale: number })[]>`
      SELECT ${Prisma.join(IDEA_TABS.map((t) => Prisma.sql`count(*) FILTER (WHERE ${FILTERS[t].sql(at)})::int AS ${Prisma.raw(`"${t}"`)}`))},
        count(*) FILTER (WHERE ${FILTERS.review.sql(at)} AND o.status = 'NEW' AND o."evidenceAt" < ${daysAgo(now, IDEA_STALE_DAYS)})::int AS stale
      FROM "Opportunity" o WHERE o."workspaceId" = ${s.workspaceId} AND o."brandId" = ${s.brandId}`,
  ]);
  const { stale, ...tabs } = counts[0]!;
  const order = PLATFORM_MAP_ROWS.platforms.filter((p, i, a) => a.indexOf(p) === i);
  return {
    platforms: rows.filter((r) => r.count > 0).sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)),
    unassigned,
    shortlisted: byStatus.find((r) => r.status === "SHORTLISTED")?._count._all ?? 0,
    shortlistedFree,
    ideas: byStatus.reduce((n, r) => n + r._count._all, 0),
    tabs,
    stale,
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
 * A page of the brand's ideas in the query's sort, filtered on the server before paging, so a filter never applies to
 * only the loaded page. The first page carries the total and the facets; Load more pages don't recount.
 * ponytail: scans the brand's ideas for the facets (the brand-first index, then filtering channels in memory); fine to
 * tens of thousands of ideas a brand. Past that, see the migration note in the route. q is an unindexed ILIKE on the
 * brand's rows: add a pg_trgm index on title only if a page passes 20 ms (plan, Phase 4).
 */
export async function listIdeas(s: Scope, q: IdeasQuery, decider: boolean, now = new Date()): Promise<IdeasPage> {
  const [holding, product] = await Promise.all([
    heldWorkflowIds(s),
    q.narrow.product ? prisma.product.findFirst({ where: { ...brandOnly(s), id: q.narrow.product, archivedAt: null }, select: { id: true } }) : null,
  ]);
  const at = { now, holding };
  const sort = SORTS[q.sort];
  const where: Prisma.OpportunityWhereInput = { AND: [ideasWhere(s, q.status, q.platforms, at), ...narrowWhere(q.narrow, now, !!product), sort.where ?? {}] };
  const [rows, total, facets] = await Promise.all([
    prisma.opportunity.findMany({ where: { AND: [where, q.cursor ? sort.after(q.cursor) : {}] }, orderBy: sort.order, take: q.limit + 1 }),
    q.cursor ? undefined : prisma.opportunity.count({ where }),
    q.cursor || !q.facets ? undefined : ideaFacets(s, q.status, at),
  ]);
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    opportunities: await toRows(s, page, decider),
    nextCursor: rows.length > page.length && last ? toCursor(q.sort, last) : null,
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
