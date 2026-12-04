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
 * The lifecycle tabs (GET opportunities?status=<tab>). review: NEW, NEEDS_REFRESH and snoozes whose date has come;
 * snoozed: snoozes still to come; history: DISMISSED, EXPIRED, ARCHIVED and PLANNED. A snooze's date is read in the
 * query, so it moves tab on time whatever the sweep's schedule.
 */
export const IDEA_TABS = ["review", "shortlisted", "snoozed", "planned", "history"] as const;
export type IdeaTab = (typeof IDEA_TABS)[number];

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
};

/** A page of ideas: total on the first page, facets there too unless facets=0. */
export type IdeasPage<T> = { opportunities: T[]; nextCursor: string | null; total?: number; facets?: IdeaFacets };
