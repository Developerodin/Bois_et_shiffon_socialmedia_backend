import { OPEN_STATUSES, STATUS_GROUPS } from "./content-status";

/** The parts of a calendar post the needs-action rule reads; ContentItem satisfies it. */
export type NeedsActionItem = {
  status: string;
  scheduledFor: string | null;
  publishIssue: "FAILED" | "CHECK" | null;
  byHand?: boolean;
  /** `checkOptional`: a person wrote the draft, so its quality check is advice. */
  latest: { check?: { overall: string } | null; checkOptional?: boolean } | null;
};

/**
 * Overdue, the one rule (Overview, calendar filter, Today, the chat's listPosts and its overdueCount): the planned date
 * has passed while the post is still to write, awaiting approval or approved (OVERDUE_STATUSES), or it is a by-hand
 * story still open (OPEN_STATUSES) whose time passed. No grace for these: nothing publishes them by itself, so a
 * minute late is late.
 * SCHEDULED counts once it is more than SCHEDULED_GRACE_MS past its time: its publish job should have run by then, and
 * a job that never started (worker or queue down) leaves no publishing issue, so without this the post shows nowhere.
 * Inside the grace window it isn't late: it may be publishing right now. A late scheduled post whose publish did start
 * and got stuck also has a publishIssue, so it shows under both overdue and blocked.
 * BLOCKED is left out (counted as blocked), unless it is a by-hand story. A closed by-hand story (published, reviewed,
 * rejected, cancelled) is never overdue, as in the chat's overdueCount query (server/chat/tools.ts).
 */
export const OVERDUE_STATUSES = [...STATUS_GROUPS.toWrite, ...STATUS_GROUPS.awaiting, ...STATUS_GROUPS.approved] as const;
/** How long past its time a SCHEDULED post may still be publishing before it counts as overdue. */
export const SCHEDULED_GRACE_MS = 15 * 60_000;
const PIPELINE: readonly string[] = OVERDUE_STATUSES;
const OPEN: readonly string[] = OPEN_STATUSES;
const PUBLISHED: readonly string[] = STATUS_GROUPS.published;

/** Date passed while still in the pipeline, or SCHEDULED past its grace; a by-hand story still open. */
export function isOverdue(i: Pick<NeedsActionItem, "status" | "scheduledFor" | "byHand">, now: Date): boolean {
  if (!i.scheduledFor) return false;
  const at = new Date(i.scheduledFor).getTime();
  if (at >= now.getTime()) return false;
  if (i.status === "SCHEDULED" && !i.byHand) return at < now.getTime() - SCHEDULED_GRACE_MS;
  return i.byHand ? OPEN.includes(i.status) : PIPELINE.includes(i.status);
}

/**
 * What went wrong with a post's last publish, from its latest attempt: CHECK (it may be out), FAILED (back to Approved);
 * null: nothing. One rule for the posts list, Today and Track.
 */
export const publishIssueOf = (attempt: string | null | undefined, postStatus: string): NeedsActionItem["publishIssue"] =>
  attempt === "PENDING_VERIFY" ? "CHECK" : attempt === "FAILED" && postStatus === "APPROVED" ? "FAILED" : null;

/**
 * A quality blocker counts only on an agent's draft still at review: one approved anyway or rejected has been decided
 * on, and a person's draft has only an optional check.
 */
export function isBlocked(i: Pick<NeedsActionItem, "status" | "publishIssue" | "latest">): boolean {
  if (PUBLISHED.includes(i.status)) return false;
  return i.status === "BLOCKED" || (i.status === "DRAFT_REVIEW" && i.latest?.check?.overall === "BLOCKER" && !i.latest.checkOptional) || !!i.publishIssue;
}
