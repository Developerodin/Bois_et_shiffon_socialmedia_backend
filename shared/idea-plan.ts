import type { PostChannel } from "./data-sources";

/**
 * "Plan post": a person puts one idea on the calendar, on the channels and at the times they choose, with no AI run.
 * One post per channel and account, each tied to the idea (ContentItem.opportunityId) and named after it.
 *
 * GET  opportunities/{id}/plan (content.create) → IdeaPlanStart: what the window starts with.
 * POST opportunities/{id}/plan (content.create), body IdeaPlanRequest → 201 IdeaPlanned (200 when `requestId` was
 * answered before: the same posts, nothing made twice). Refusals are problem+json with `code` (IdeaPlanRefusal):
 * 409 already_planned (with `posts`), in_workflow, planner_running, not_plannable (dismissed, snoozed, out of its
 * window…); 422 past_date (a minute's grace), bad_channel, bad_account, same_twice (also one channel both with and without
 * an account), and 422 with no code for a body that doesn't parse. A 404 for an idea the brand doesn't have.
 *
 * Deleting one: POST content/{id} { action: "remove" } (content.create; publish.execute too when it is scheduled) → 204,
 * for good, for a post at any step that hasn't gone out (else 409 post.published). The idea is SHORTLISTED again once it
 * has no other live post.
 */
/** A Facebook Reel is offered, and taken, only where Reels are switched on (the server's answer leaves it out elsewhere). */
export const IDEA_PLAN_CHANNELS = [
  "INSTAGRAM_POST", "INSTAGRAM_CAROUSEL", "INSTAGRAM_REEL", "INSTAGRAM_STORY", "FACEBOOK_POST", "FACEBOOK_REEL", "PINTEREST_PIN",
  "THREADS_POST", "LINKEDIN_POST", "X_POST",
] as const satisfies readonly PostChannel[];
export const IDEA_PLAN_MAX = 10;
export const IDEA_PLAN_REFUSALS = ["already_planned", "in_workflow", "planner_running", "not_plannable", "past_date", "bad_channel", "bad_account", "same_twice"] as const;
export type IdeaPlanRefusal = (typeof IDEA_PLAN_REFUSALS)[number];

export type IdeaPlanStart = {
  idea: { id: string; title: string; angle: string };
  /** The brand's zone (IANA): the window's dates and times are in it unless the person picks their own. */
  timeZone: string;
  channels: {
    channel: PostChannel;
    /** Scout suggested it. */
    suggested: boolean;
    /** Posted by hand by this brand now (postsByHand). Optional: servers before this field don't send it. */
    byHand?: boolean;
    /** The live accounts that can publish it; none: the post can be planned without one. */
    accounts: { connectionId: string; name: string }[];
    /** The next free posting day at the brand's usual time (an instant); null: none in 30 days. */
    next: string | null;
  }[];
  /** Posts the idea has already (not cancelled): shown before planning it again. */
  posts: IdeaPost[];
};
export type IdeaPlanRequest = {
  requestId: string;
  /** scheduledFor: an instant with its offset, in the future. connectionId null: no account chosen yet. */
  posts: { channel: PostChannel; connectionId: string | null; scheduledFor: string }[];
};
export type IdeaPost = { id: string; title: string; channel: PostChannel; status: string; scheduledFor: string | null };
export type IdeaPlanned = { posts: IdeaPost[] };
