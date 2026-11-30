import type { ContentChannel, ContentWorkflowStatus } from "@prisma/client";
import { z } from "zod";
import { NothingToDoError } from "@/server/agents/engine";
import { byExternalId, type LinkedProduct } from "@/server/content/product-checks";
import { prisma } from "@/server/db/prisma";
import { CHANNEL_PROVIDER } from "@/server/services/publishing";
import type { WorkflowProductMode, WorkflowSchedule, WorkflowSource } from "@/shared";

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
  targets: { channel: ContentChannel; connectionId: string | null }[];
  productMode: WorkflowProductMode;
  productIds: string[];
  campaignId?: string;
  /** A Scout workflow's are written when the person approves its ideas. */
  ideaIds?: string[];
  schedule?: WorkflowSchedule;
};
export type WorkflowContext = { id: string; status: ContentWorkflowStatus; input: WorkflowInput };
type Scope = { workspaceId: string; brandId: string };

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

/** The stored statuses in which a workflow still holds its ideas: Scout's to review, or the kept ones being planned. */
const HOLDS_IDEAS = ["SCOUTING", "REVIEW_IDEAS", "PLANNING"] as const;

/**
 * Of these ideas, the ones waiting in a workflow: still to plan (new or shortlisted) and naming a workflow that still
 * holds its ideas. Another workflow can't choose them (validate), and the ideas list says so (inWorkflow). An idea
 * naming a workflow past that point (one left from before releaseIdeas, or a crash between) is free again.
 */
export async function ideasInWorkflow(scope: Scope, ideas: readonly { id: string; status: string; workflowId: string | null }[]): Promise<Set<string>> {
  const pending = ideas.filter((o) => o.workflowId && (o.status === "NEW" || o.status === "SHORTLISTED"));
  if (!pending.length) return new Set();
  const open = await prisma.contentWorkflow.findMany({
    where: { id: { in: [...new Set(pending.map((o) => o.workflowId!))] }, workspaceId: scope.workspaceId, brandId: scope.brandId, status: { in: [...HOLDS_IDEAS] } },
    select: { id: true },
  });
  const holding = new Set(open.map((w) => w.id));
  return new Set(pending.filter((o) => holding.has(o.workflowId!)).map((o) => o.id));
}

/**
 * A workflow's ideas still to plan go back to the brand's list, all but `keep`: the ones its approval left out, the
 * kept ones its Planner left unplanned, or all of them once it is cancelled.
 */
export const releaseIdeas = (db: Pick<typeof prisma, "opportunity">, scope: Scope, workflowId: string, keep: string[] = []) =>
  db.opportunity.updateMany({ where: { workflowId, brandId: scope.brandId, status: { in: ["NEW", "SHORTLISTED"] }, ...(keep.length ? { id: { notIn: keep } } : {}) }, data: { workflowId: null } });

/** Checked before each paid step and before chaining: a cancel stops the workflow's next AI call. */
export async function workflowCancelled(scope: Scope, id: string) {
  return (await workflowContext(scope, id))?.status === "CANCELLED";
}

/**
 * A target's destination: the account posted from, else the channel's network, else the channel (by hand). A
 * schedule's posts-per-destination counts by it, so Instagram's formats on one account count together.
 */
export const destinationOf = (t: { channel: ContentChannel; connectionId: string | null }): string => t.connectionId ?? CHANNEL_PROVIDER[t.channel] ?? t.channel;

/**
 * The id a post stores for a linked product: its variant group's first row (by externalId), as the campaign picker
 * stores it, so two variants of one product picked from the paged list are one product. null: no live row.
 */
export const representativeId = (l: LinkedProduct): string | null => (l.row ? ([...l.group].sort(byExternalId)[0] ?? l.row).id : null);
