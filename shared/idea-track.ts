import type { IdeaStatus } from "./ideas";
import type { PostStep, StagedPost } from "./post-stage";

/**
 * "Track": each idea with its posts, where each post is and when it goes out.
 *
 * GET opportunities/track (brand.read) → TrackPage: ideas with a post still to go out first,
 * the soonest at the top, then those whose dates are past, then ideas without posts. All filters are ANDed and applied before paging:
 *   q=<part of the idea's title> · step=<PostStep> · from=, to= (20YY-MM-DD, days in the brand's zone, both included) ·
 *   idea=<id> (that idea alone) · page=1.. · rest=1..TRACK_REST_MAX (how many posts of `rest` to send)
 * A refused value is a 400; a page past the end answers the last one (`page` says which).
 */
export const TRACK_PAGE_SIZE = 25;
/** The posts not from an idea sent at first, and at most. */
export const TRACK_REST = 25;
export const TRACK_REST_MAX = 500;

export type TrackPost = Pick<StagedPost, "publishIssue" | "latest"> & {
  id: string;
  title: string;
  channel: string;
  status: string;
  step: PostStep;
  scheduledFor: string | null;
  byHand: boolean;
  /** Its channel is posted by hand by this brand now (postsByHand); `byHand` is a story someone posts. Optional: servers before this field don't send it. */
  channelByHand?: boolean;
  /** Booked, and its channel was switched off since: why it won't go out at its time. Optional: servers before this field don't send it. */
  wontGoOut?: string | null;
  /** The account it went out on or is planned for; null: none yet. Left out for someone who may not see accounts. */
  account?: string | null;
  /** What the stage's words read (web stageHint). */
  brief: { handReel: true } | null;
  studio: boolean;
  workflowId: string | null;
};
export type TrackGroup = {
  /** All its posts, whatever the filters. */
  postCount: number;
  /** How many posts are at each step, over all of them. */
  steps: Partial<Record<PostStep, number>>;
  /** The next date a post of it goes out; null: none is coming. */
  nextAt: string | null;
  /** The posts the step and day filters match (every one without them), by date, those without a date last; in `rest` the
   * coming ones, then those without a date, then the past ones, the latest first. */
  posts: TrackPost[];
};
export type TrackIdea = TrackGroup & { id: string; title: string; status: IdeaStatus; inWorkflow: boolean; snoozedUntil: string | null; validUntil: string | null };
export type TrackPage = {
  ideas: TrackIdea[];
  /** Ideas matching the filters, over every page. */
  total: number;
  page: number;
  /** The posts not from an idea (`matched` of them fit the filters, `posts` the first of those); null when none does. */
  rest: (TrackGroup & { matched: number }) | null;
};
