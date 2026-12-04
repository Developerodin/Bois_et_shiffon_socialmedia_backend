import { STATUS_GROUPS } from "./content-status";

/** The parts of a calendar post the needs-action rule reads; ContentItem satisfies it. */
export type NeedsActionItem = {
  status: string;
  scheduledFor: string | null;
  publishIssue: "FAILED" | "CHECK" | null;
  byHand?: boolean;
  latest: { check?: { overall: string } | null } | null;
};

/**
 * Overdue, the one rule (Overview, calendar filter, Today, the chat's listPosts and its overdueCount): the planned date
 * has passed while the post is still to write, awaiting approval or approved (OVERDUE_STATUSES), or it is a by-hand
 * story whose time passed. No grace: nothing publishes these by itself, so a minute late is late.
 * Left out on purpose: SCHEDULED (its publish job owns it; a late or failed publish shows as a publishing issue,
 * isBlocked via publishIssue, not as overdue, and a post being published right now isn't late) and BLOCKED (counted as
 * blocked, never twice).
 */
export const OVERDUE_STATUSES = [...STATUS_GROUPS.toWrite, ...STATUS_GROUPS.awaiting, ...STATUS_GROUPS.approved] as const;
const PIPELINE: readonly string[] = OVERDUE_STATUSES;
const PUBLISHED: readonly string[] = STATUS_GROUPS.published;

/** Date passed while still in the pipeline; a by-hand story is overdue whatever its status (OVERDUE_STATUSES). */
export function isOverdue(i: Pick<NeedsActionItem, "status" | "scheduledFor" | "byHand">, now: Date): boolean {
  if (!i.scheduledFor || new Date(i.scheduledFor).getTime() >= now.getTime()) return false;
  return !!i.byHand || PIPELINE.includes(i.status);
}

export function isBlocked(i: Pick<NeedsActionItem, "status" | "publishIssue" | "latest">): boolean {
  if (PUBLISHED.includes(i.status)) return false;
  return i.status === "BLOCKED" || i.latest?.check?.overall === "BLOCKER" || !!i.publishIssue;
}
