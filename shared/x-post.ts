/** Over 280 characters on an X account without X Premium: stopped when scheduling and publishing, never when writing or approving (owner, 2026-12-18). */
export const X_NEEDS_PREMIUM = "This account has no X Premium. Upgrade, or shorten it to 280 or less to post";
/** Beside it: the subscription is read when the account is connected. */
export const X_PREMIUM_RECONNECT = "Just upgraded? Reconnect X in Connections.";
/** X refuses our app's posts for everyone: no credits left, or a spending limit reached. */
export const X_PAUSED = "X posting is paused on our side. We've been told.";

/** What an X post's view adds (`x`, absent on other channels). */
export type XPostView = {
  /** Whether the connected account has X Premium; null: none is connected, so the post goes by hand. */
  premium: boolean | null;
  /** Over 280 on a connected account without X Premium: it can't be scheduled or published (readiness' "needsPremium"). */
  needsPremium: boolean;
  /** X's "Made with AI" label on the pictures; null without pictures. `isDefault`: nobody set it. `canChange`: by this person, now. */
  madeWithAi: { value: boolean; isDefault: boolean; canChange: boolean } | null;
  /**
   * What X posts cost this client this month, in US dollars, for people who publish; null for everyone else, a client
   * reviewer and a post that goes by hand. `month`: "2026-12" (UTC). `thisPost`: what this one will cost; `hasLink`: it
   * costs more because it has a link.
   */
  spend: { used: number; limit: number; month: string; thisPost: number; hasLink: boolean } | null;
  /** X refused our app lately (X_PAUSED); shown to those who see `spend`. */
  paused: boolean;
};
