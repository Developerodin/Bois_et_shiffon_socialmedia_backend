import { Prisma, type Opportunity, type OpportunityStatus } from "@prisma/client";
import { z } from "zod";
import { likeLiteral } from "@/server/catalog/products";
import { channelsWhere, parsePlatformSelection, PLATFORM_MAP_ROWS, type PlatformSelection } from "@/server/content/platform-filter";
import { heldWorkflowIds, ideasInWorkflow, liveIdea } from "@/server/content/workflow-ideas";
import { prisma } from "@/server/db/prisma";
import {
  EVERGREEN_WORDS, IDEA_EXPIRABLE, IDEA_FORMATS, IDEA_FRESHNESS, IDEA_HISTORY_KINDS, IDEA_LEGACY_STATUSES, IDEA_NEW_DAYS, IDEA_SIGNAL_FILTERS, IDEA_SORTS,
  IDEA_STALE_DAYS, IDEA_TABS, IDEAS_MAX_PAGE, IDEAS_PAGE_SIZE, ideaSignals, PLATFORM_CHANNEL_LIST, type IdeaFacets, type IdeaFormat, type IdeaFreshness,
  type IdeaHistoryKind, type IdeaProduct, type IdeaRowView, type IdeaSignal, type IdeaSignalFilter, type IdeaSort, type IdeaTab, type IdeasPage as SharedIdeasPage,
  type PlatformKey,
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
const live = liveIdea;
const liveSql = (now: Date) => Prisma.sql`(o."validUntil" IS NULL OR o."validUntil" > ${now})`;
// Written out for null workflowIds: a bare NOT (workflowId IN ...) is NULL for them and would drop the row.
const notHeldNew = (holding: string[]): Prisma.OpportunityWhereInput => ({ OR: [{ status: { not: "NEW" } }, { workflowId: null }, { workflowId: { notIn: holding } }] });
const notHeldNewSql = (holding: string[]) => Prisma.sql`(o.status <> 'NEW' OR o."workflowId" IS NULL OR NOT (o."workflowId" = ANY(${holding}::text[])))`;
/**
 * Past its window: an open status (IDEA_EXPIRABLE) whose validUntil has passed, before the sweep moves it to EXPIRED.
 * History lists these with the closed statuses, and kind=expired is EXPIRED plus these (minus held ideas): the
 * web's ideaView reads the same rows as "expired" (web components/agents/drawer/idea-actions.ts).
 */
export const expiredWhere = (now: Date): Prisma.OpportunityWhereInput => ({ status: { in: [...IDEA_EXPIRABLE] }, validUntil: { lte: now } });
const expiredSql = (now: Date) => Prisma.sql`(o.status = ANY(${[...IDEA_EXPIRABLE]}::"OpportunityStatus"[]) AND o."validUntil" <= ${now})`;
/** Not waiting in a running workflow (ideasInWorkflow's sense: NEW or SHORTLISTED naming a holding workflow), null-safe. */
export const notHeld = (holding: string[]): Prisma.OpportunityWhereInput => ({ OR: [{ status: { notIn: ["NEW", "SHORTLISTED"] } }, { workflowId: null }, { workflowId: { notIn: holding } }] });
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
    where: ({ now }: IdeasAt): Prisma.OpportunityWhereInput => ({ OR: [{ status: { in: ["DISMISSED", "EXPIRED", "ARCHIVED"] } }, expiredWhere(now)] }),
    sql: ({ now }: IdeasAt) => Prisma.sql`(o.status IN ('DISMISSED', 'EXPIRED', 'ARCHIVED') OR ${expiredSql(now)})`,
  },
} satisfies Record<"open" | "all" | IdeaTab, { where: (at: IdeasAt) => Prisma.OpportunityWhereInput; sql: (at: IdeasAt) => Prisma.Sql }>;
export type IdeaStatusFilter = keyof typeof FILTERS;

/**
 * A page's last sort key, with its sort (`o`; a cursor from before sorts has none and is `best`'s). best and fit:
 * (score desc, createdAt desc, id desc), `s` the score, `at` createdAt; fit also `t`, the tier the row came from (none:
 * tier 0; checked here, so `tiers[t]` is never out of range). recent: (evidenceAt desc, id desc); overlooked: (evidenceAt
 * asc, id asc); `at` evidenceAt. Not fixed: Scout's dedupe rewrites a NEW idea's score and sets its evidenceAt to now
 * when it finds it again (scout.ts), and "keep as is" on a NEEDS_REFRESH idea sets evidenceAt too (idea-lifecycle.ts),
 * so an idea can move between pages while someone pages; the panel de-duplicates and starts its
 * pages over after a Scout run. score is 0-100, so a tampered cursor out of range is a 400.
 */
const Cursor = z
  .object({
    o: z.enum(IDEA_SORTS).default("best"),
    t: z.number().int().min(0).max(5).optional(),
    s: z.number().int().min(0).max(100).optional(),
    at: z.string().datetime(),
    id: z.string().min(1).max(64),
  })
  .refine((c) => (c.o === "best" || c.o === "fit") === (c.s !== undefined) && (c.t === undefined || c.o === "fit"));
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
type Where = Prisma.OpportunityWhereInput;
/** Product fit as a where: the idea names at least one of `liveIds` (liveFitIds). An empty list matches nothing (`&&` with '{}' is false). */
const fitWhere = (liveIds: string[]): Where => ({ productIds: { hasSome: liveIds } });
const ONE_TIER = (): Where[] => [{}];
/**
 * Best first's tiers (owner, Q1: advice first, product fit first within each): each an extra where, read in order,
 * each in best's order. Prisma can order by the decision enum but not by "names a live product", hence tiers.
 */
const FIT_TIERS = (liveIds: string[]): Where[] =>
  (["RECOMMEND", "HOLD", "REJECT"] as const).flatMap((decision) => [{ decision, ...fitWhere(liveIds) }, { decision, NOT: fitWhere(liveIds) }]);
/**
 * Each sort: its order, the rows after a cursor in it (within one tier), its cursor for a row and its tier, what it
 * adds to the list's where, and its tiers (one, `{}`, but for fit). One paging loop reads them all (listIdeas).
 * best and fit read the [workspaceId, brandId, status, score] index; recent and overlooked the [workspaceId, brandId,
 * status, evidenceAt] one (per status: a tab of several statuses merges or sorts them, fine to tens of thousands a brand).
 */
/** The paged GET's reads a minute per person (route.ts; owner, Phase 3 review M2). */
export const IDEAS_READS_PER_MINUTE = 300;

/** Scout's ranking's order and its rows after a cursor: best's, and fit's inside each tier (one copy, so they can't drift). */
const RANK_ORDER: Prisma.OpportunityOrderByWithRelationInput[] = [{ score: "desc" }, { createdAt: "desc" }, { id: "desc" }];
const rankAfter = (c: CursorKey): Where => {
  const at = new Date(c.at);
  return { OR: [{ score: { lt: c.s } }, { score: c.s, createdAt: { lt: at } }, { score: c.s, createdAt: at, id: { lt: c.id } }] };
};

const SORTS: Record<IdeaSort, { order: Prisma.OpportunityOrderByWithRelationInput[]; after: (c: CursorKey) => Where; key: (o: Row, t: number) => object; where?: Where; tiers: (liveIds: string[]) => Where[] }> = {
  best: {
    order: RANK_ORDER,
    after: rankAfter,
    key: (o) => ({ o: "best", s: o.score, at: o.createdAt.toISOString(), id: o.id }),
    tiers: ONE_TIER,
  },
  recent: {
    order: [{ evidenceAt: "desc" }, { id: "desc" }],
    after: (c) => ({ OR: [{ evidenceAt: { lt: new Date(c.at) } }, { evidenceAt: new Date(c.at), id: { lt: c.id } }] }),
    key: (o) => ({ o: "recent", at: o.evidenceAt.toISOString(), id: o.id }),
    tiers: ONE_TIER,
  },
  overlooked: {
    order: [{ evidenceAt: "asc" }, { id: "asc" }],
    after: (c) => ({ OR: [{ evidenceAt: { gt: new Date(c.at) } }, { evidenceAt: new Date(c.at), id: { gt: c.id } }] }),
    key: (o) => ({ o: "overlooked", at: o.evidenceAt.toISOString(), id: o.id }),
    where: { status: "NEW" },
    tiers: ONE_TIER,
  },
  fit: {
    order: RANK_ORDER,
    after: rankAfter,
    key: (o, t) => ({ o: "fit", t, s: o.score, at: o.createdAt.toISOString(), id: o.id }),
    tiers: FIT_TIERS,
  },
};
const toCursor = (sort: IdeaSort, o: Row, t: number) => Buffer.from(JSON.stringify(SORTS[sort].key(o, t))).toString("base64url");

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
  signal: z.enum(IDEA_SIGNAL_FILTERS).optional(),
  kind: z.enum(IDEA_HISTORY_KINDS).optional(),
});
const NARROW_HELP: Record<keyof z.infer<typeof Narrow>, string> = {
  sort: IDEA_SORTS.join(", "),
  q: "at most 200 characters",
  product: "a product id",
  format: `one or more of ${IDEA_FORMATS.join(", ")}, comma-separated`,
  fresh: IDEA_FRESHNESS.join(", "),
  timing: "evergreen",
  signal: IDEA_SIGNAL_FILTERS.join(", "),
  kind: IDEA_HISTORY_KINDS.join(", "),
};
type Narrowing = { q?: string; product?: string; format?: IdeaFormat[]; fresh?: IdeaFreshness; timing?: "evergreen"; signal?: IdeaSignalFilter; kind?: IdeaHistoryKind };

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
  if (narrow.kind && status !== "history") return "kind: only with status=history";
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
 * `liveIds`: liveFitIds' answer, when signal= asks for it. kind= is the resolver's (it needs the holding workflows).
 */
function narrowWhere(n: Narrowing, now: Date, productOk: boolean, liveIds: string[]): Prisma.OpportunityWhereInput[] {
  const out: Prisma.OpportunityWhereInput[] = [];
  if (n.signal === "product_fit") out.push(fitWhere(liveIds));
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
 * sort's own where onto it (resolveIdeasWhere, for listIdeas and bulk on a filter); the cursor is never in it.
 */
export const ideasWhere = (s: Scope, status: IdeaStatusFilter, platforms: PlatformSelection, at: IdeasAt): Prisma.OpportunityWhereInput => ({
  ...brandOnly(s),
  AND: [FILTERS[status].where(at), channelsWhere(platforms)],
});

/**
 * The facet counts for a status set, ignoring the platform selection and the narrowing filters. One grouped query for
 * the platforms (channels unnested, joined to the platform map, counted DISTINCT per idea so Instagram post + carousel
 * counts once). Only the ideas the caller may know of (visibleTo).
 */
export async function ideaFacets(s: Scope, status: IdeaStatusFilter, at: IdeasAt, decider: boolean): Promise<IdeaFacets> {
  const { now, holding } = at;
  const [rows, unassigned, counts] = await Promise.all([
    prisma.$queryRaw<{ key: PlatformKey; count: number }[]>`
      SELECT m.platform AS key, count(DISTINCT o.id)::int AS count
      FROM "Opportunity" o
      CROSS JOIN LATERAL unnest(o.channels) AS c(ch)
      JOIN unnest(${PLATFORM_MAP_ROWS.channels}::text[], ${PLATFORM_MAP_ROWS.platforms}::text[]) AS m(ch, platform) ON m.ch = c.ch
      WHERE o."workspaceId" = ${s.workspaceId} AND o."brandId" = ${s.brandId} AND ${FILTERS[status].sql(at)} AND ${visibleToSql(decider)}
      GROUP BY m.platform`,
    prisma.opportunity.count({ where: { AND: [ideasWhere(s, status, { platforms: [], unassigned: true }, at), visibleTo(decider)] } }),
    // In one scan of the brand's ideas: each tab's count with the tab's own predicate; stale with the list's own
    // status=review&fresh=stale predicate; shortlisted as the shortlisted tab (in its window), and of those the ones
    // no workflow holds (notHeldIdeas' filter, from the holding workflows this request already read); every idea.
    prisma.$queryRaw<(Record<IdeaTab, number> & { stale: number; shortlistedFree: number; ideas: number })[]>`
      SELECT ${Prisma.join(IDEA_TABS.map((t) => Prisma.sql`count(*) FILTER (WHERE ${FILTERS[t].sql(at)})::int AS ${Prisma.raw(`"${t}"`)}`))},
        count(*) FILTER (WHERE ${FILTERS.review.sql(at)} AND o."evidenceAt" < ${daysAgo(now, IDEA_STALE_DAYS)})::int AS stale,
        count(*) FILTER (WHERE ${FILTERS.shortlisted.sql(at)} AND (o."workflowId" IS NULL OR NOT (o."workflowId" = ANY(${holding}::text[]))))::int AS "shortlistedFree",
        count(*)::int AS ideas
      FROM "Opportunity" o WHERE o."workspaceId" = ${s.workspaceId} AND o."brandId" = ${s.brandId} AND ${visibleToSql(decider)}`,
  ]);
  const { stale, shortlistedFree, ideas, ...tabs } = counts[0]!;
  const order = PLATFORM_MAP_ROWS.platforms.filter((p, i, a) => a.indexOf(p) === i);
  return {
    platforms: rows.filter((r) => r.count > 0).sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key)),
    unassigned,
    shortlisted: tabs.shortlisted,
    shortlistedFree,
    ideas,
    tabs,
    stale,
  };
}

/**
 * The fields every reader of an idea gets (the paged list, the legacy list, GET of one), read with this select only:
 * never the row's scope, dedupe key, run or workflow. score stays for everyone: the web's wizard sorts by it
 * (lib/workflow.ts plannableIdeas, defaultKept).
 */
export const IDEA_READER_SELECT = {
  id: true, title: true, summary: true, angle: true, channels: true, decision: true, reason: true, score: true, timing: true, sources: true, status: true,
  productIds: true, productReasons: true, statusAt: true, snoozedUntil: true, timingKind: true, windowStartsAt: true, windowEndsAt: true, validUntil: true,
  timingWhy: true, evidenceAt: true, createdAt: true, updatedAt: true,
} as const satisfies Prisma.OpportunitySelect;
/** Fields only a caller with content.create gets: who decided on an idea and why it was dismissed. */
export const IDEA_DECIDER_SELECT = { dismissReason: true, statusByUserId: true } as const satisfies Prisma.OpportunitySelect;
type DeciderOnly = keyof typeof IDEA_DECIDER_SELECT;
/**
 * The ideas a caller may know of: anyone without content.create is never told an idea was dismissed (owner, 2026-12-16),
 * so the lists and counts leave those out, as Track does (server/content/idea-track.ts).
 */
const visibleTo = (decider: boolean): Where => (decider ? {} : { status: { not: "DISMISSED" } });
const visibleToSql = (decider: boolean) => (decider ? Prisma.sql`true` : Prisma.sql`o.status <> 'DISMISSED'`);
/** The list's read: the reader fields, workflowId for the hold (never returned), the decider fields for deciders. */
const listSelect = (decider: boolean) => ({ ...IDEA_READER_SELECT, workflowId: true, ...(decider ? IDEA_DECIDER_SELECT : {}) }) as const;
type ListRow = Prisma.OpportunityGetPayload<{ select: typeof IDEA_READER_SELECT & { workflowId: true } }> & Partial<Pick<Opportunity, DeciderOnly>>;
export type IdeaRow = Omit<ListRow, "workflowId"> & { inWorkflow: boolean; products: IdeaProduct[]; signals: IdeaSignal[]; postIds?: string[] };
// shared IdeaRowView (what the web reads) names exactly these fields.
type Same<A, B> = [Exclude<A, B>, Exclude<B, A>] extends [never, never] ? true : false;
type Assert<T extends true> = T;
export type IdeaRowViewMatches = Assert<Same<keyof IdeaRowView, keyof IdeaRow>>;

/**
 * The page's rows as the caller may see them: whether a workflow holds each, the catalogue products it features (this
 * brand's, not archived, in the idea's order, with Scout's reason; ids that don't resolve are dropped, never shown),
 * its signals (shared/idea-signals.ts), postIds for planned ideas (not the cancelled posts), and the decider fields only for deciders. One query
 * each for holds, products and posts per page, run together.
 */
async function toRows(s: Scope, rows: ListRow[], decider: boolean): Promise<IdeaRow[]> {
  const planned = rows.filter((r) => r.status === "PLANNED").map((r) => r.id);
  const ids = [...new Set(rows.flatMap((r) => r.productIds))];
  const [held, products, posts] = await Promise.all([
    ideasInWorkflow(s, rows),
    ids.length
      ? prisma.product.findMany({ where: { ...brandOnly(s), id: { in: ids }, archivedAt: null }, select: { id: true, title: true, sku: true, imageUrl: true } })
      : [],
    planned.length ? prisma.contentItem.findMany({ where: { brandId: s.brandId, opportunityId: { in: planned }, status: { not: "CANCELLED" } }, select: { id: true, opportunityId: true } }) : [],
  ]);
  const byId = new Map(products.map((p) => [p.id, p]));
  return rows.map(({ dismissReason, statusByUserId, workflowId, ...r }) => {
    const reasons = (r.productReasons ?? {}) as Record<string, unknown>;
    const linked = r.productIds.flatMap((id) => {
      const p = byId.get(id);
      return p ? [{ ...p, reason: typeof reasons[id] === "string" ? (reasons[id] as string) : null }] : [];
    });
    return {
      ...r,
      ...(decider ? { dismissReason, statusByUserId } : {}),
      inWorkflow: !!workflowId && held.has(r.id),
      products: linked,
      signals: ideaSignals({ decision: r.decision, timing: r.timing, products: linked }),
      ...(r.status === "PLANNED" ? { postIds: posts.filter((p) => p.opportunityId === r.id).map((p) => p.id) } : {}),
    };
  });
}
export type IdeasPage = SharedIdeasPage<IdeaRow>;

/**
 * Product fit, read in three places that must agree: shared ideaSignals (the chip: the row has products), toRows (this
 * brand's products, archivedAt null) and here. This brand's non-archived products that the tab's ideas name, for the
 * fit sort's tiers and signal=product_fit; tests/db/idea-list-fit.db.test.ts keeps the three equal. The tab is read
 * without the holding workflows (it runs beside heldWorkflowIds), so it may name a few more products than the tab
 * shows: harmless, as the ids only ever meet the tab's own rows.
 * ponytail: the id list is a query parameter that grows with the distinct products a tab's ideas name (hundreds
 * today). Past ~10,000, read the page with a raw EXISTS subquery instead.
 */
async function liveFitIds(s: Scope, status: IdeaStatusFilter, now: Date): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT DISTINCT p.id FROM "Product" p
    JOIN (SELECT DISTINCT unnest(o."productIds") AS id FROM "Opportunity" o
      WHERE o."workspaceId" = ${s.workspaceId} AND o."brandId" = ${s.brandId} AND ${FILTERS[status].sql({ now, holding: [] })}) r ON r.id = p.id
    WHERE p."workspaceId" = ${s.workspaceId} AND p."brandId" = ${s.brandId} AND p."archivedAt" IS NULL`;
  return rows.map((r) => r.id);
}

/**
 * The query's where, built on ideasWhere: the status set, the platforms, the narrowing filters, the sort's own where,
 * and kind=. Its lookups (the holding workflows, the product filter's product, the live fit products when signal= or
 * sort=fit needs them) run together. `tiers`: the sort's (one `{}`, six for fit). listIdeas uses it; so will bulk on a
 * filter (plan Phase 5), so both read the same rows. Its lookups read on the global client: in a transaction (Phase 5's
 * bulk), call it before `$transaction`, never inside.
 */
export async function resolveIdeasWhere(s: Scope, q: Pick<IdeasQuery, "status" | "platforms" | "sort" | "narrow">, now: Date): Promise<{ where: Where; at: IdeasAt; tiers: Where[] }> {
  const needFit = q.sort === "fit" || q.narrow.signal === "product_fit";
  const [holding, product, liveIds] = await Promise.all([
    heldWorkflowIds(s),
    q.narrow.product ? prisma.product.findFirst({ where: { ...brandOnly(s), id: q.narrow.product, archivedAt: null }, select: { id: true } }) : null,
    needFit ? liveFitIds(s, q.status, now) : [],
  ]);
  const at = { now, holding };
  const sort = SORTS[q.sort];
  const kind: Where[] = q.narrow.kind === "expired" ? [{ OR: [{ status: "EXPIRED" }, expiredWhere(now)] }, notHeld(holding)] : [];
  const where: Where = { AND: [ideasWhere(s, q.status, q.platforms, at), ...narrowWhere(q.narrow, now, !!product, liveIds), ...kind, sort.where ?? {}] };
  return { where, at, tiers: sort.tiers(liveIds) };
}

/**
 * The one paging loop, for every sort: from the cursor's tier (0 without one; `t` was range-checked by the cursor's
 * schema), with the cursor's after in that tier only, read each tier in the sort's order until `need` rows (the page
 * and one lookahead row, which may come from a later tier, so a tier ending on the page edge still knows more follow).
 * Each row keeps the tier it came from, for the next cursor. A cursor on a tier's last row reads nothing there next
 * time and moves on. Cost: one query per tier read, in sequence (fit: up to 6). Measured in the GET route's comment.
 */
async function readTiers(where: Where, tiers: Where[], sort: (typeof SORTS)[IdeaSort], cursor: CursorKey | null, need: number, decider: boolean) {
  const out: { row: ListRow; t: number }[] = [];
  for (let t = cursor?.t ?? 0; t < tiers.length && out.length < need; t++) {
    const after = cursor && t === (cursor.t ?? 0) ? sort.after(cursor) : {};
    const rows = (await prisma.opportunity.findMany({ where: { AND: [where, tiers[t]!, after] }, select: listSelect(decider), orderBy: sort.order, take: need - out.length })) as ListRow[];
    out.push(...rows.map((row) => ({ row, t })));
  }
  return out;
}

/**
 * A page of the brand's ideas in the query's sort, filtered on the server before paging, so a filter never applies to
 * only the loaded page. The first page carries the total and the facets; Load more pages don't recount.
 * ponytail: scans the brand's ideas for the facets (the brand-first index, then filtering channels in memory); fine to
 * tens of thousands of ideas a brand. Past that, see the migration note in the route. q is an unindexed ILIKE on the
 * brand's rows: add a pg_trgm index on title only if a page passes 20 ms (plan, Phase 4).
 */
export async function listIdeas(s: Scope, q: IdeasQuery, decider: boolean, now = new Date()): Promise<IdeasPage> {
  const { where: matching, at, tiers } = await resolveIdeasWhere(s, q, now);
  const where: Where = { AND: [matching, visibleTo(decider)] };
  const sort = SORTS[q.sort];
  const [read, total, facets] = await Promise.all([
    readTiers(where, tiers, sort, q.cursor, q.limit + 1, decider),
    q.cursor ? undefined : prisma.opportunity.count({ where }),
    q.cursor || !q.facets ? undefined : ideaFacets(s, q.status, at, decider),
  ]);
  const page = read.slice(0, q.limit);
  const last = page.at(-1);
  return {
    opportunities: await toRows(s, page.map((r) => r.row), decider),
    nextCursor: read.length > page.length && last ? toCursor(q.sort, last.row, last.t) : null,
    ...(total === undefined ? {} : { total }),
    ...(facets === undefined ? {} : { facets }),
  };
}

/**
 * The list every caller had before paging: the best 100 of the four statuses its callers (mobile, reels, the workflow
 * strip) know, so they never meet a lifecycle status; no total or facets.
 */
export async function legacyIdeas(s: Scope, decider: boolean): Promise<{ opportunities: IdeaRow[] }> {
  const rows = (await prisma.opportunity.findMany({ where: { ...brandOnly(s), status: { in: [...IDEA_LEGACY_STATUSES] }, AND: [visibleTo(decider)] }, select: listSelect(decider), orderBy: [{ score: "desc" }, { createdAt: "desc" }], take: LEGACY_TAKE })) as ListRow[];
  return { opportunities: await toRows(s, rows, decider) };
}
