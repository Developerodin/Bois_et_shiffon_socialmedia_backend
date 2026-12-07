import type { PlatformKey } from "./channel-groups";

/** GET opportunities with paging parameters (server/content/opportunity-list.ts): a page's size, and the most `limit` asks. */
export const IDEAS_PAGE_SIZE = 30;
export const IDEAS_MAX_PAGE = 100;

/** Every idea status (prisma OpportunityStatus; server/content/idea-lifecycle.ts says how they change). */
export const IDEA_STATUSES = ["NEW", "SHORTLISTED", "DISMISSED", "PLANNED", "SNOOZED", "EXPIRED", "NEEDS_REFRESH", "ARCHIVED"] as const;
export type IdeaStatus = (typeof IDEA_STATUSES)[number];
/** The statuses every client before the lifecycle knows: the list without paging parameters returns only these. */
export const IDEA_LEGACY_STATUSES = ["NEW", "SHORTLISTED", "DISMISSED", "PLANNED"] as const satisfies readonly IdeaStatus[];
/** The statuses an idea may be chosen for a workflow in, or planned from. */
export const IDEA_PLANNABLE = ["NEW", "SHORTLISTED"] as const satisfies readonly IdeaStatus[];
/**
 * The lifecycle tabs (GET opportunities?status=<tab>). review: NEW (but not one a running workflow holds),
 * NEEDS_REFRESH (owner decision: no tab of its own) and snoozes whose date has come; snoozed: snoozes still to come;
 * history: DISMISSED, EXPIRED, ARCHIVED and ideas past their window. A snooze's date is read in the query, so it moves
 * tab on time whatever the sweep's schedule.
 */
export const IDEA_TABS = ["review", "shortlisted", "snoozed", "planned", "history"] as const;
export type IdeaTab = (typeof IDEA_TABS)[number];

/**
 * The paged list's orders (sort=). best: score, newest first on ties. recent: evidenceAt, newest first. overlooked:
 * NEW ideas only, evidenceAt oldest first (the one definition of "previously overlooked").
 */
export const IDEA_SORTS = ["best", "recent", "overlooked"] as const;
export type IdeaSort = (typeof IDEA_SORTS)[number];
/** format= values: a channel's last word (post: every *_POST channel; video: YOUTUBE_VIDEO). */
export const IDEA_FORMATS = ["post", "carousel", "reel", "story", "pin", "video"] as const;
export type IdeaFormat = (typeof IDEA_FORMATS)[number];
/** fresh= by evidenceAt: new up to IDEA_NEW_DAYS old, recent up to IDEA_STALE_DAYS, stale older (and the stale facet). */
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
  /** The brand's shortlisted ideas, whatever the filters. */
  shortlisted: number;
  /** Of those, the ones no workflow holds: what Plan posts can plan now. */
  shortlistedFree: number;
  /** The brand's ideas of any status, whatever the filters. */
  ideas: number;
  /** Each lifecycle tab's count, whatever the filters (counted with the tab's own query, snooze dates included). */
  tabs: Record<IdeaTab, number>;
  /** Of the To review tab, the NEW ideas whose evidence is older than IDEA_STALE_DAYS, whatever the filters. */
  stale: number;
};

/** A page of ideas: total on the first page, facets there too unless facets=0. */
export type IdeasPage<T> = { opportunities: T[]; nextCursor: string | null; total?: number; facets?: IdeaFacets };
