/**
 * Who may change a post's planned date, by status (owner's rules, 2026-12-03). Before it is booked: set, change or
 * clear freely, as editing the post (content.create). SCHEDULED: Move only, as scheduling (publish.execute).
 * Published, reviewed, rejected, cancelled: read-only. The server (post-date.ts) enforces it; the apps show it.
 */
export const DATE_FINAL_STATUSES = ["PUBLISHED", "REVIEWED", "REJECTED", "CANCELLED"] as const;
export type PostDateMode = "free" | "move" | "final";
export const postDateMode = (status: string): PostDateMode =>
  status === "SCHEDULED" ? "move" : (DATE_FINAL_STATUSES as readonly string[]).includes(status) ? "final" : "free";
export const POST_DATE_PERMISSION = { free: "content.create", move: "publish.execute" } as const;
export const POST_DATE_FINAL = "This post's date is history: it can't change.";

/** Why this person can't change the date here, or null. */
export function postDateRefusal(status: string, perms: { has(key: string): boolean }): string | null {
  const mode = postDateMode(status);
  if (mode === "final") return POST_DATE_FINAL;
  if (perms.has(POST_DATE_PERMISSION[mode])) return null;
  return mode === "move" ? "Only people who schedule posts can move a scheduled post." : "Only people who edit posts can change the date.";
}

/**
 * What made a planned-date change, when it wasn't the date field itself: scheduling (or Publish now), "I posted it", a
 * story's Post by hand, or creating the post with a date (New post, the Planner).
 */
export type PostDateSource = "schedule" | "publishNow" | "manualPost" | "byHand" | "create";
/** A planned-date change as the post's history shows it. `source`: absent for a change made in the date field. */
export type PostDateChange = { op: "set" | "clear" | "move"; from: string | null; to: string | null; timeZone: string; by: string; at: string; source?: PostDateSource };
/** What the server says about a date it just set, or about a booking ("loginEnds": the account's login ends before the post goes out; "xSpend": the month's X allowance may be used up by then). */
export type PostDateWarning = { code: "pastDate" | "sameDayChannel" | "loginEnds" | "xSpend"; message: string };
