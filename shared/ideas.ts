import type { PlatformKey } from "./channel-groups";

/** GET opportunities with paging parameters (server/content/opportunity-list.ts): a page's size, and the most `limit` asks. */
export const IDEAS_PAGE_SIZE = 30;
export const IDEAS_MAX_PAGE = 100;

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
  /** Each lifecycle tab's count, whatever the filters: review NEW, history DISMISSED + EXPIRED, refresh NEEDS_REFRESH. */
  tabs: Record<"review" | "shortlisted" | "snoozed" | "planned" | "history" | "refresh", number>;
};

/** A page of ideas: total on the first page, facets there too unless facets=0. */
export type IdeasPage<T> = { opportunities: T[]; nextCursor: string | null; total?: number; facets?: IdeaFacets };
