import type { Prisma } from "@prisma/client";
import { WORKFLOW_NOTICE_KEYS } from "@/server/auth/permissions";
import type { PermissionKey } from "@/server/auth/permissions.catalog";
import { draftStandings } from "@/server/content/draft-author";
import { prisma } from "@/server/db/prisma";
import { alertRecipients } from "@/server/notifications/ads";
import { tellWaiting } from "@/server/notifications/post-steps";
import { enqueuePush } from "@/server/notifications/push-subscriptions";
import type { WorkflowNoticeEvent, WorkflowStage, WorkflowView } from "@/shared";

/**
 * WORKFLOW notices: written when a content workflow reaches a state a person should hear about, from the workflow's
 * real state after a stage run has ended (the engine), a "brief" start that waits for approval at once, or a cancel.
 * Never from a read: polling the workflow writes nothing. A start is told once (notifyWorkflowStarted) to the others
 * who can approve its stages; its starter sees it in the dialog and the header's activity.
 *
 * Dedupe: `WORKFLOW:<userId>:<workflowId>:<event>:<episode>`, unique like every notice's key, written with
 * skipDuplicates. The episode is the workflow's newest run: two runs ending at once (a Creator round and a Quality
 * round) that both find nothing going agree on it, so they write one notice; a retry or an approval starts a new run,
 * so a later failure or finish is a new episode and is told again. A job redelivered after its run ended calls this
 * again and writes nothing new.
 * Race: each run commits its own end before reading, so of two ending at once the later one sees both ended.
 * Ceiling, as ads and SEO alerts: recipients are fixed when written; the bell's read rule (visibleNotificationsSql)
 * hides a notice from someone who has since lost brand.read or agents.read.
 */

type Scope = { workspaceId: string; brandId: string };
export type WorkflowNotice = { event: WorkflowNoticeEvent; stage?: WorkflowStage };
/** What a notice stores in Notification.data: the numbers as they were when it was written. */
export type WorkflowNoticeData = { event: WorkflowNoticeEvent; count: number; ready?: number; stage?: WorkflowStage };

const GATES = { REVIEW_IDEAS: "ideas", REVIEW_PLAN: "plan", REVIEW_BRIEFS: "briefs" } as const;
/**
 * Who is told, beyond whoever started it: people who can approve the gate (agents.run), or the drafts (content.approve).
 * A function, not a constant: read when a notice is written, so a module that mocks the permissions can still load this.
 */
const actingKeys = (event: WorkflowNoticeEvent): readonly PermissionKey[] | null =>
  event === "started" || event === "ideas" || event === "plan" || event === "briefs" ? [...WORKFLOW_NOTICE_KEYS, "agents.run"]
  : event === "drafts" || event === "blocked" ? [...WORKFLOW_NOTICE_KEYS, "content.approve"]
  : null;

/** A stage is queued or running. */
const going = (view: Pick<WorkflowView, "stages">) => view.stages.some((s) => s.state === "queued" || s.state === "running");

/**
 * Which notice a workflow's state calls for, or null: nothing while any stage is queued or running (only a settled
 * workflow is told), a gate when it waits at one, drafts when it is done. Stopped short (FAILED, NEEDS_ATTENTION): a
 * stage whose latest run failed first (the derived status says FAILED only for Scout and the Planner; a failed
 * Creator reads NEEDS_ATTENTION), then drafts Quality blocked (`blocked` > 0), then anything else. Cancelled: null
 * (notifyWorkflowCancelled tells that once).
 */
export function workflowNotice(view: Pick<WorkflowView, "status" | "stages">, blocked: number): WorkflowNotice | null {
  if (going(view)) return null;
  if (view.status in GATES) return { event: GATES[view.status as keyof typeof GATES] };
  if (view.status === "DONE") return { event: "drafts" };
  if (view.status !== "FAILED" && view.status !== "NEEDS_ATTENTION") return null;
  const failed = view.stages.find((s) => s.state === "failed");
  if (failed) return { event: "failed", stage: failed.stage };
  return { event: blocked > 0 ? "blocked" : "attention" };
}

/**
 * A workflow's drafts that Quality blocked and nobody has fixed yet: still in draft review with a blocker check. Not a
 * person's: its check is advice (draft-author.ts), so nobody is told it needs fixes.
 */
async function blockedDrafts(scope: Scope, workflowId: string) {
  const rows = await prisma.contentItem.findMany({
    where: { workflowId, workspaceId: scope.workspaceId, brandId: scope.brandId, status: "DRAFT_REVIEW", versions: { some: { checks: { some: { overall: "BLOCKER" } } } } },
    select: { id: true },
  });
  const standings = await draftStandings(prisma, rows.map((r) => r.id));
  return rows.filter((r) => !standings.get(r.id)?.checkOptional).length;
}

/**
 * Who hears about it: whoever started it while they can still open it, and for the gates and the drafts everyone who
 * can act on them (actingKeys). keyHolders on a live brand (alertRecipients: active people, role ∪ grant, workspace role
 * required), the bell's read rule's keys. `actorId` (who caused it) is left out.
 */
async function recipients(scope: Scope, event: WorkflowNoticeEvent, creatorId: string | null, actorId?: string) {
  const keys = actingKeys(event);
  const [readers, acting] = await Promise.all([
    creatorId ? alertRecipients(scope, WORKFLOW_NOTICE_KEYS) : Promise.resolve([]),
    keys ? alertRecipients(scope, keys) : Promise.resolve([]),
  ]);
  const to = new Set(acting);
  if (creatorId && readers.includes(creatorId)) to.add(creatorId);
  if (actorId) to.delete(actorId);
  return [...to];
}

async function write(scope: Scope, workflowId: string, to: string[], data: WorkflowNoticeData, key: string, actorId?: string) {
  if (!to.length) return;
  const written = await prisma.notification.createManyAndReturn({
    data: to.map((userId) => ({
      kind: "WORKFLOW" as const, workflowId, workspaceId: scope.workspaceId, brandId: scope.brandId, userId, actorId: actorId ?? null,
      data: data as Prisma.InputJsonValue, dedupeKey: `WORKFLOW:${userId}:${workflowId}:${key}`,
    })),
    skipDuplicates: true,
    select: { id: true, userId: true },
  });
  // Only the rows just written: a repeat of the same episode writes none, so it pushes nothing.
  await enqueuePush(scope, data.event, written);
}

/**
 * Tells the workflow's people what its settled state calls for (workflowNotice), once per episode. The engine calls it
 * when a workflow's run has ended (and on a redelivered job that finds its run ended); startWorkflow when a "brief"
 * start waits for its briefs' approval at once. Never throws: a notice can't fail or retry a run.
 */
export async function notifyWorkflowSettled(scope: Scope, workflowId: string): Promise<void> {
  try {
    // Imported here: content/workflow imports this file (startWorkflow, cancelWorkflow) and the engine.
    const { workflowStatus } = await import("@/server/content/workflow");
    const wf = await prisma.contentWorkflow.findFirst({ where: { id: workflowId, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { createdByUserId: true } });
    if (!wf) return;
    const view = await workflowStatus(scope, workflowId);
    const blocked = view.status === "NEEDS_ATTENTION" ? await blockedDrafts(scope, workflowId) : 0;
    const notice = workflowNotice(view, blocked);
    if (!notice) {
      // A run that finished after a cancel: its drafts still wait. While a stage is going, its end calls this again.
      if (!going(view)) await tellWaiting(scope, { workflowId });
      return;
    }
    const posts = (s: string) => view.posts[s] ?? 0;
    const count =
      notice.event === "ideas"
        ? await prisma.opportunity.count({ where: { workflowId, workspaceId: scope.workspaceId, brandId: scope.brandId, status: { not: "DISMISSED" } } })
        : notice.event === "plan" ? posts("PLANNED")
        : notice.event === "briefs" ? posts("BRIEF_READY")
        : notice.event === "drafts" ? posts("AWAITING_APPROVAL")
        : notice.event === "blocked" ? blocked
        : 0;
    const data: WorkflowNoticeData = {
      event: notice.event, count,
      ...(notice.event === "blocked" ? { ready: posts("AWAITING_APPROVAL") } : {}),
      ...(notice.stage ? { stage: notice.stage } : {}),
    };
    const newest = await prisma.agentRun.findFirst({ where: { workflowId, brandId: scope.brandId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true } });
    const to = await recipients(scope, notice.event, wf.createdByUserId);
    await write(scope, workflowId, to, data, `${notice.event}:${newest?.id ?? "none"}`);
    // The drafts themselves, to the approvers this notice didn't tell about them: those who don't read the agents
    // (clients too), and everyone when it is about something else.
    const drafts = notice.event === "drafts" || notice.event === "blocked";
    await tellWaiting(scope, { workflowId }, { except: drafts ? await alertRecipients(scope, WORKFLOW_NOTICE_KEYS) : [] });
  } catch (e) {
    console.warn("[notifications] couldn't write a workflow notice:", e instanceof Error ? e.message : e);
  }
}

/**
 * A workflow just started (its first stage paid for and queued), told once to the people who can approve its stages
 * (agents.run, with the bell's read keys) other than whoever started it (`actorId`, shown as who did), so a team hears
 * that agents are at work before the first review arrives. Called by startWorkflow. Never throws.
 */
export async function notifyWorkflowStarted(scope: Scope, workflowId: string, actorId?: string): Promise<void> {
  try {
    const to = await recipients(scope, "started", null, actorId);
    await write(scope, workflowId, to, { event: "started", count: 0 }, "started", actorId);
  } catch (e) {
    console.warn("[notifications] couldn't write a workflow notice:", e instanceof Error ? e.message : e);
  }
}

/**
 * A cancelled workflow, told once to whoever started it unless they cancelled it themselves (`actorId`, shown as who
 * did). Called by cancelWorkflow when it moved the workflow to CANCELLED. Never throws.
 */
export async function notifyWorkflowCancelled(scope: Scope, workflowId: string, actorId?: string): Promise<void> {
  // Drafts already written stay, and wait for approval.
  await tellWaiting(scope, { workflowId });
  try {
    const wf = await prisma.contentWorkflow.findFirst({ where: { id: workflowId, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { createdByUserId: true } });
    if (!wf?.createdByUserId || wf.createdByUserId === actorId) return;
    const to = await recipients(scope, "cancelled", wf.createdByUserId, actorId);
    await write(scope, workflowId, to, { event: "cancelled", count: 0 }, "cancelled", actorId);
  } catch (e) {
    console.warn("[notifications] couldn't write a workflow notice:", e instanceof Error ? e.message : e);
  }
}
