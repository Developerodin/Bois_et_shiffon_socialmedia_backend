import type { PlatformKey } from "./channel-groups";
import type { IdeaProduct, IdeaSignal, IdeaSignalKey } from "./idea-signals";

/**
 * GET opportunities with paging parameters (server/content/opportunity-list.ts): a page's size (20 for both the Ideas
 * panel and Scout's drawer, plan decision 5), and the most `limit` asks.
 */
export const IDEAS_PAGE_SIZE = 20;
export const IDEAS_MAX_PAGE = 100;

/** Every idea status (prisma OpportunityStatus; server/content/idea-lifecycle.ts says how they change). */
export const IDEA_STATUSES = ["NEW", "SHORTLISTED", "DISMISSED", "PLANNED", "SNOOZED", "EXPIRED", "NEEDS_REFRESH", "ARCHIVED"] as const;
export type IdeaStatus = (typeof IDEA_STATUSES)[number];
/** The statuses every client before the lifecycle knows: the list without paging parameters returns only these. */
export const IDEA_LEGACY_STATUSES = ["NEW", "SHORTLISTED", "DISMISSED", "PLANNED"] as const satisfies readonly IdeaStatus[];
/** The statuses an idea may be chosen for a workflow in, or planned from (while its window is open). */
export const IDEA_PLANNABLE = ["NEW", "SHORTLISTED"] as const satisfies readonly IdeaStatus[];
/**
 * The open statuses: an idea in one of them with its validUntil passed is past its window. The sweep moves it to
 * EXPIRED, the lists read it as History before that, and a snooze takes an idea only from these.
 */
export const IDEA_EXPIRABLE = ["NEW", "SHORTLISTED", "SNOOZED", "NEEDS_REFRESH"] as const satisfies readonly IdeaStatus[];
/**
 * The lifecycle tabs (GET opportunities?status=<tab>). review: NEW (but not one a running workflow holds),
 * NEEDS_REFRESH (owner decision: no tab of its own) and snoozes whose date has come; snoozed: snoozes still to come;
 * history: DISMISSED, EXPIRED, ARCHIVED and ideas past their window. A snooze's date is read in the query, so it moves
 * tab on time whatever the sweep's schedule.
 */
export const IDEA_TABS = ["review", "shortlisted", "snoozed", "planned", "history"] as const;
export type IdeaTab = (typeof IDEA_TABS)[number];

/**
 * The paged list's orders (sort=). best ("Scout's ranking"): score, newest first on ties. recent: evidenceAt, newest
 * first. overlooked: NEW ideas only, evidenceAt oldest first (the one definition of "previously overlooked"). fit
 * ("Best first", Scout's drawer's default): Scout's advice first (recommended, hold, skip), within each the ideas that
 * feature a live catalogue product first, then best's order. Appended, so every older cursor still parses.
 */
export const IDEA_SORTS = ["best", "recent", "overlooked", "fit"] as const;
export type IdeaSort = (typeof IDEA_SORTS)[number];
/** signal= values: ideas featuring at least one of the brand's live (not archived) products, as the Strong product fit chip. */
export const IDEA_SIGNAL_FILTERS = ["product_fit"] as const satisfies readonly IdeaSignalKey[];
export type IdeaSignalFilter = (typeof IDEA_SIGNAL_FILTERS)[number];
/**
 * kind= values, with status=history only. expired: what the card reads as "Window passed": EXPIRED, or an open status
 * past its validUntil, never an idea a running workflow holds (the card says "Waiting in a workflow" for those).
 */
export const IDEA_HISTORY_KINDS = ["expired"] as const;
export type IdeaHistoryKind = (typeof IDEA_HISTORY_KINDS)[number];
/** format= values: a channel's last word (post: every *_POST channel; video: YOUTUBE_VIDEO). */
export const IDEA_FORMATS = ["post", "carousel", "reel", "story", "pin", "video"] as const;
export type IdeaFormat = (typeof IDEA_FORMATS)[number];
/**
 * fresh= by evidenceAt: new up to IDEA_NEW_DAYS old, recent up to IDEA_STALE_DAYS, stale older. The stale facet counts
 * the To review tab with fresh=stale (any status in that tab, NEEDS_REFRESH included).
 */
export const IDEA_FRESHNESS = ["new", "recent", "stale"] as const;
export type IdeaFreshness = (typeof IDEA_FRESHNESS)[number];
export const IDEA_NEW_DAYS = 7;
export const IDEA_STALE_DAYS = 30;

/** The counts on a first page (status set applied, platform selection not). */
export type IdeaFacets = {
  /** Each platform the ideas in this status set are on, with how many ideas are on it (an idea once per platform). */
  platforms: { key: PlatformKey; count: number }[];
  /** Ideas in this status set on no platform. */
  unassigned: number;
  /** The brand's shortlisted ideas still in their window (the shortlisted tab's count), whatever the filters. */
  shortlisted: number;
  /** Of those, the ones no workflow holds: what Plan posts can plan now. */
  shortlistedFree: number;
  /** The brand's ideas of any status, whatever the filters. */
  ideas: number;
  /** Each lifecycle tab's count, whatever the filters (counted with the tab's own query, snooze dates included). */
  tabs: Record<IdeaTab, number>;
  /** The To review tab's ideas whose evidence is older than IDEA_STALE_DAYS (what status=review&fresh=stale lists), whatever the other filters. */
  stale: number;
};

/** A page of ideas: total on the first page, facets there too unless facets=0. */
export type IdeasPage<T> = { opportunities: T[]; nextCursor: string | null; total?: number; facets?: IdeaFacets };

/**
 * A person's actions on ideas (PATCH opportunities/:id `{ action }`, POST opportunities/bulk): the status each moves
 * an idea to, and the statuses it may move one from. PLANNED is never a from-status; an idea a running workflow holds
 * (inWorkflow) takes no action. server/content/idea-lifecycle.ts applies them; its header has the whole table.
 */
export const IDEA_ACTIONS = ["shortlist", "restore", "dismiss", "snooze", "archive"] as const;
export type IdeaActionKey = (typeof IDEA_ACTIONS)[number];
export const IDEA_ACTION_TARGET = { shortlist: "SHORTLISTED", restore: "NEW", dismiss: "DISMISSED", snooze: "SNOOZED", archive: "ARCHIVED" } as const satisfies Record<IdeaActionKey, IdeaStatus>;
export const IDEA_ACTION_FROM: Record<IdeaActionKey, readonly IdeaStatus[]> = {
  shortlist: ["NEW", "SNOOZED", "NEEDS_REFRESH", "DISMISSED", "ARCHIVED"],
  restore: ["SHORTLISTED", "SNOOZED", "NEEDS_REFRESH", "DISMISSED", "ARCHIVED"],
  snooze: IDEA_EXPIRABLE,
  dismiss: ["NEW", "SHORTLISTED", "SNOOZED", "NEEDS_REFRESH", "EXPIRED", "ARCHIVED"],
  archive: ["NEW", "SHORTLISTED", "SNOOZED", "NEEDS_REFRESH", "EXPIRED", "DISMISSED"],
};
/** Actions that put an idea back in play: refused once its window (validUntil) has passed. */
export const IDEA_REVIVES = ["shortlist", "restore", "snooze"] as const satisfies readonly IdeaActionKey[];
/** The furthest a snooze may go, in brand-local days from today. */
export const IDEA_SNOOZE_MAX_DAYS = 180;
/** snooze `until`: one of these, or a brand-local day "YYYY-MM-DD"; each ends at 09:00 brand time that day. */
export const IDEA_SNOOZE_PRESETS = ["tomorrow", "next_week"] as const;
export type IdeaSnoozePreset = (typeof IDEA_SNOOZE_PRESETS)[number];
export const IDEA_SNOOZE_PRESET_DAYS: Record<IdeaSnoozePreset, number> = { tomorrow: 1, next_week: 7 };
/** The most ideas one bulk request changes (all or none). */
export const IDEA_BULK_MAX = 100;
/** The most ideas one "All n matching" request (bulk on a filter) changes, all or none. */
export const IDEA_FILTER_BULK_MAX = 500;
/**
 * Ideas a person may change by bulk in IDEA_ROWS_WINDOW_MS, across both bulk routes (one shared budget). An Undo (a
 * bulk request carrying `expect`) may go IDEA_UNDO_HEADROOM past it, so a person who used the budget can still undo.
 * ponytail: undoing a 500-idea Dismiss of snoozed ideas takes two steps an idea (restore, then snooze): 1,000 rows,
 * past the headroom; that Undo stops partway and says to try again. Raise the headroom if that is seen in use.
 */
export const IDEA_ROW_BUDGET = 2000;
export const IDEA_UNDO_HEADROOM = 500;
export const IDEA_ROWS_WINDOW_MS = 10 * 60_000;
/** A dismissal reason's most characters (one line: control and line-break characters become spaces). */
export const IDEA_REASON_MAX = 300;

/**
 * Whether an action may take this idea now: its status is one the action moves from, no running workflow holds it,
 * and a revive needs its window still open. An idea already in the action's target counts as done (no change) on the
 * server, except a snooze, which moves the date; this answers for a change. Dates as Date or ISO strings (web rows).
 */
export function ideaActionAllowed(row: { status: IdeaStatus; validUntil: Date | string | null; inWorkflow?: boolean }, action: IdeaActionKey, now: Date): boolean {
  if (row.inWorkflow || !IDEA_ACTION_FROM[action].includes(row.status)) return false;
  if (!(IDEA_REVIVES as readonly IdeaActionKey[]).includes(action) || row.validUntil === null) return true;
  return new Date(row.validUntil).getTime() > now.getTime();
}

/**
 * Whether an idea may be planned or chosen for a workflow now: NEW or SHORTLISTED (IDEA_PLANNABLE), no running
 * workflow holds it, and its window is still open (validUntil none or still to come). The server's queries say the same
 * in Prisma (IDEA_PLANNABLE AND workflow-ideas.ts liveIdea); tests/db/idea-lifecycle.db.test.ts pins the two together.
 */
export function ideaPlannable(row: { status: IdeaStatus; validUntil: Date | string | null; inWorkflow?: boolean }, now: Date): boolean {
  if (row.inWorkflow || !(IDEA_PLANNABLE as readonly IdeaStatus[]).includes(row.status)) return false;
  return row.validUntil === null || new Date(row.validUntil).getTime() > now.getTime();
}

/** The bulk route's answer: each idea it moved, with its status before (the web's Undo sends it back as `expect`). */
export type IdeaBulkResult = { ok: true; changed: { id: string; from: IdeaStatus }[] };
/** bulk-filter's preview: how many ideas the action would change, and a digest of their ids the apply sends back. */
export type IdeaFilterPreview = { ok: true; preview: true; count: number; max: number; digest: string };
/** bulk-filter's apply: as IdeaBulkResult, each row with the values Undo puts back (dates as ISO strings). */
export type IdeaFilterResult = { ok: true; batch: string; changed: { id: string; from: IdeaStatus; snoozedUntil: string | null; dismissReason: string | null; validUntil: string | null }[] };

/**
 * An idea row as GET opportunities returns it (JSON: dates as ISO strings). dismissReason and statusByUserId only for
 * a caller with content.create. postIds only for PLANNED ideas.
 */
export type IdeaRowView = {
  id: string;
  title: string;
  summary: string;
  angle: string;
  channels: string[];
  decision: "RECOMMEND" | "HOLD" | "REJECT";
  reason: string;
  score: number;
  timing: string | null;
  sources: { url: string; title?: string }[];
  status: IdeaStatus;
  productIds: string[];
  productReasons: Record<string, string> | null;
  statusAt: string | null;
  snoozedUntil: string | null;
  timingKind: "TIMELY" | "EVERGREEN" | "UNKNOWN";
  windowStartsAt: string | null;
  windowEndsAt: string | null;
  validUntil: string | null;
  timingWhy: string | null;
  evidenceAt: string;
  createdAt: string;
  updatedAt: string;
  dismissReason?: string | null;
  statusByUserId?: string | null;
  inWorkflow: boolean;
  products: IdeaProduct[];
  signals: IdeaSignal[];
  postIds?: string[];
};
