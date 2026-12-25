/**
 * Post statuses the apps group the same way. OPEN_STATUSES are the posts still in play (the calendar always lists
 * them); STATUS_GROUPS are the pipeline buckets Today counts and the lists filter by.
 */
export const OPEN_STATUSES = ["PLANNED", "BRIEF_READY", "DRAFT_REVIEW", "AWAITING_APPROVAL", "APPROVED", "SCHEDULED", "BLOCKED"] as const;

export const STATUS_GROUPS = {
  toWrite: ["PLANNED", "BRIEF_READY", "DRAFT_REVIEW"],
  awaiting: ["AWAITING_APPROVAL"],
  approved: ["APPROVED"],
  scheduled: ["SCHEDULED"],
  published: ["PUBLISHED", "REVIEWED"],
  rejected: ["REJECTED"],
} as const;

/**
 * The statuses a person can still edit a post at: until it is handed to a platform (a scheduled post is cancelled
 * first). The server's EDITABLE (server/services/publishing.ts) and the web's (components/workspace/release.ts).
 */
export const EDITABLE_STATUSES: readonly string[] = ["PLANNED", "BRIEF_READY", "DRAFT_REVIEW", "AWAITING_APPROVAL", "APPROVED", "REJECTED", "BLOCKED"];

/**
 * The posts each free stage works on: the Brief, Creator and Quality agents' picks, retryStage's WAITING_FOR (a retry
 * needs one waiting) and the web's Try again (retryTarget). Not to be confused with the web's UNFINISHED_BY_STAGE
 * (lib/workflow-progress.ts): the timeline's unfinished posts per stage (one status each, after UNFINISHED in
 * server/content/workflow.ts).
 */
export const STAGE_WAITING_STATUSES = {
  brief: ["PLANNED"],
  creator: ["BRIEF_READY", "DRAFT_REVIEW"],
  quality: ["DRAFT_REVIEW"],
} as const satisfies Record<"brief" | "creator" | "quality", readonly string[]>;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** True when the date falls from now up to, but not including, seven days ahead. */
export function inNextWeek(scheduledFor: string | Date | null, now: Date): boolean {
  if (!scheduledFor) return false;
  const t = new Date(scheduledFor).getTime();
  return t >= now.getTime() && t < now.getTime() + WEEK_MS;
}

/**
 * A paid "New story" (its brief carries the request it was paid by) not yet written: its own paid run writes it. The
 * Creator's calendar runs and a workflow's "brief" start leave it alone (writing it there would give it away free, or
 * race the paid run), and the apps don't count it as waiting for a draft.
 */
export const paidStoryUnwritten = (p: { channel: string; brief?: unknown; written: boolean }) =>
  p.channel === "INSTAGRAM_STORY" && !p.written && typeof (p.brief as { requestId?: unknown } | null | undefined)?.requestId === "string";

/** A Reel a person planned from an idea and writes and films themselves (its brief is marked): the agents leave it alone. */
export const isHandReel = (brief: unknown): boolean => (brief as { handReel?: unknown } | null | undefined)?.handReel === true;
