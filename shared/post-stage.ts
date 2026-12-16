import { isHandReel } from "./content-status";
import { isBlocked } from "./needs-action";

/**
 * The stage a post is at: the one rule the calendar's filter and labels, the agent panels and Track read, on the server
 * and in the apps. Words for the stages live with the apps (web lib/agent-workflow.ts).
 */
export const POST_STAGES = ["planned", "brief", "check", "awaiting", "approved", "scheduled", "published", "attention"] as const;
export type PostStage = (typeof POST_STAGES)[number];

/** The parts of a post its stage is read from. */
export type StagedPost = { status: string; brief?: unknown; publishIssue?: "FAILED" | "CHECK" | null; studio?: boolean; workflowId?: string | null; latest?: { check?: { overall?: string } | null; checkOptional?: boolean } | null };

const BY_STATUS: Partial<Record<string, PostStage>> = {
  PLANNED: "planned", BRIEF_READY: "brief", DRAFT_REVIEW: "check", AWAITING_APPROVAL: "awaiting", APPROVED: "approved", SCHEDULED: "scheduled", PUBLISHED: "published", REVIEWED: "published",
};

/** A Reel a person planned from an idea with nothing written yet: no agent takes it. */
export const toWriteByHand = (p: { status: string; brief?: unknown }): boolean => isHandReel(p.brief) && (p.status === "PLANNED" || p.status === "BRIEF_READY");

/**
 * The agent stage a post is at or waiting for: the status, and isBlocked for "attention" (a blocker draft, BLOCKED, or a
 * publish that went wrong, which wins over the status). Rejected and cancelled posts are at no stage.
 */
export function postStage(p: StagedPost): PostStage | null {
  if (isBlocked({ status: p.status, publishIssue: p.publishIssue ?? null, latest: p.latest?.check?.overall ? { check: { overall: p.latest.check.overall }, checkOptional: p.latest.checkOptional } : null })) return "attention";
  if (toWriteByHand(p)) return null; // "Needs a brief" would promise an agent that never comes
  return BY_STATUS[p.status] ?? null;
}

/**
 * Where one post is, for Track, which lists every post: postStage, plus a rejected post, and "writing" while a Creator
 * run has the post (the caller knows the runs). A reel its person writes is at Planned or Brief ready by its status.
 */
export const POST_STEPS = ["planned", "brief", "writing", "check", "awaiting", "approved", "scheduled", "published", "attention", "rejected"] as const;
export type PostStep = (typeof POST_STEPS)[number];
export function postStep(p: StagedPost, writing = false): PostStep {
  if (writing) return "writing";
  if (p.status === "REJECTED") return "rejected";
  return postStage(p) ?? BY_STATUS[p.status] ?? "planned";
}

/** The stages a post goes through in order, and how far along them its status is (a stopped post: where it stopped; BLOCKED is a story whose writing never started). */
export const POST_PATH = ["planned", "brief", "check", "awaiting", "approved", "scheduled", "published"] as const satisfies readonly PostStage[];
export const postPlace = (status: string): number => Math.max(0, (POST_PATH as readonly string[]).indexOf(BY_STATUS[status] ?? (status === "REJECTED" ? "awaiting" : status === "BLOCKED" ? "brief" : "planned")));
