import type { ContentChannel, ContentWorkflowStatus } from "@prisma/client";
import { z } from "zod";
import { NothingToDoError } from "@/server/agents/engine";
import { dayStart } from "@/server/content/offer-checks";
import { prisma } from "@/server/db/prisma";
import { CHANNEL_PROVIDER } from "@/server/services/publishing";
import { MAX_WORKFLOW_POSTS, type WorkflowProductMode, type WorkflowSchedule, type WorkflowSource } from "@/shared";

/**
 * What the agents read of a content workflow. Its stored input was checked against the workspace and brand when the
 * workflow started (server/content/workflow.ts), so it is the truth; agent input carries only the workflow's id, never
 * its ids (the runs route forwards a client's input as sent). Kept apart from workflow.ts, which starts runs.
 */
export type WorkflowInput = {
  requestId: string;
  source: WorkflowSource;
  /** Absent on workflows stored before Scout could start one: "planner". "brief": it carries on posts planned
   * outside a workflow (its targets are those posts' channels, for the scope line only). */
  start?: "planner" | "scout" | "brief";
  /** draftOnly: see WorkflowTarget (shared contract); absent on workflows stored before it. */
  targets: { channel: ContentChannel; connectionId: string | null; draftOnly?: boolean }[];
  productMode: WorkflowProductMode;
  productIds: string[];
  campaignId?: string;
  /** A Scout workflow's are written when the person approves its ideas. */
  ideaIds?: string[];
  schedule?: WorkflowSchedule;
};
export type WorkflowContext = { id: string; status: ContentWorkflowStatus; input: WorkflowInput };
type Scope = { workspaceId: string; brandId: string };

/** How the Planner's event starts when the limit left posts unplanned; workflowStatus reads limitReached from it. */
export const POST_LIMIT_REACHED = `The workflow's ${MAX_WORKFLOW_POSTS}-post limit is reached`;

/** The optional workflowId on a stage's input schema. */
export const workflowIdInput = z.string().min(1).max(100).optional();

export async function workflowContext(scope: Scope, id: string): Promise<WorkflowContext | null> {
  const row = await prisma.contentWorkflow.findFirst({ where: { id, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { id: true, status: true, input: true } });
  return row ? { id: row.id, status: row.status, input: row.input as WorkflowInput } : null;
}

/** A stage's workflow, or a "nothing to do" end when it is gone (another brand's id reads as gone) or cancelled. */
export async function activeWorkflow(scope: Scope, id: string): Promise<WorkflowContext> {
  const wf = await workflowContext(scope, id);
  if (!wf) throw new NothingToDoError("This workflow no longer exists");
  if (wf.status === "CANCELLED") throw new NothingToDoError("This workflow was cancelled");
  return wf;
}

/** The product mode of each workflow named (a sweep may take posts of several), by workflow id. */
export async function workflowProductModes(scope: Scope, ids: (string | null)[]): Promise<Map<string, WorkflowProductMode>> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (!wanted.length) return new Map();
  const rows = await prisma.contentWorkflow.findMany({ where: { id: { in: wanted }, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { id: true, input: true } });
  return new Map(rows.map((r) => [r.id, (r.input as WorkflowInput).productMode]));
}

/**
 * The product mode and chosen products (manual mode's locked set) of each workflow named, by workflow id: what
 * Quality's product identity and presence rows judge a workflow's post against.
 */
export async function workflowProductScopes(scope: Scope, ids: (string | null)[]): Promise<Map<string, { mode: WorkflowProductMode; productIds: string[] }>> {
  const wanted = [...new Set(ids.filter((id): id is string => !!id))];
  if (!wanted.length) return new Map();
  const rows = await prisma.contentWorkflow.findMany({ where: { id: { in: wanted }, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { id: true, input: true } });
  return new Map(rows.map((r) => {
    const input = r.input as WorkflowInput;
    return [r.id, { mode: input.productMode, productIds: input.productIds ?? [] }];
  }));
}

/** Checked before each paid step and before chaining: a cancel stops the workflow's next AI call. */
export async function workflowCancelled(scope: Scope, id: string) {
  return (await workflowContext(scope, id))?.status === "CANCELLED";
}

/**
 * A target's destination: the account posted from, else the channel's network, else the channel (by hand). A
 * schedule's posts-per-destination counts by it, so Instagram's formats on one account count together.
 */
export const destinationOf = (t: { channel: ContentChannel; connectionId: string | null }): string => t.connectionId ?? CHANNEL_PROVIDER[t.channel] ?? t.channel;

/** Whether a workflow posts to several accounts of one channel (draft only counts as one). */
export const severalAccounts = (targets: WorkflowInput["targets"]) => new Set(targets.map((t) => t.channel)).size < targets.length;

/**
 * The first moment a plan may date a post: a day from now, or the start of its schedule's day in the brand zone when
 * later. The start check refuses a campaign over by then, so both read it here.
 */
export const planStart = (schedule: WorkflowSchedule | undefined, timeZone: string, now: Date) =>
  new Date(Math.max(now.getTime() + 86_400_000, schedule ? dayStart(schedule.from, timeZone).getTime() : 0));
