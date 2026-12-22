import { ContentChannel, Prisma, type AgentRunStatus } from "@prisma/client";
import { z } from "zod";
import { NOT_HAND_REEL, plannableChannels } from "@/server/agents/chain";
import { AgentStartError, startAgentRun } from "@/server/agents/engine";
import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { linkedProducts, storedProductIds as storedIds } from "@/server/catalog/linked";
import { destinationOf, planStart, POST_LIMIT_REACHED, severalAccounts, type WorkflowInput } from "@/server/content/workflow-context";
import { ideasInWorkflow, liveIdea, releaseIdeas, lockPlannedIdeas, reopenIdeas } from "@/server/content/workflow-ideas";
import { prisma } from "@/server/db/prisma";
import { brandZone } from "@/server/brand-zone";
import { personDrafts, sentBack } from "@/server/content/draft-author";
import { zoneToday } from "@/server/data/sources";
import { notifyWorkflowCancelled, notifyWorkflowSettled, notifyWorkflowStarted } from "@/server/notifications/workflow";
import { CREDIT_COSTS, InsufficientCreditsError, refundCharge, spendCredits } from "@/server/services/credits";
import { CHANNEL_PROVIDER, plannedTitles, postAiAllowed } from "@/server/services/publishing";
import {
  IDEA_PLANNABLE, MAX_IDEA_PRODUCTS, MAX_WORKFLOW_IDEAS, MAX_WORKFLOW_POSTS, MAX_WORKFLOW_PRODUCTS, MAX_WORKFLOW_START_DAYS, MAX_WORKFLOW_TARGETS,
  WORKFLOW_PRODUCT_MODES, WORKFLOW_SOURCES, WORKFLOW_STAGES, type ApprovedIdea, type PlanPostEdit, type WorkflowGate, type WorkflowIdeaView,
  type WorkflowPostView, type WorkflowReview, type WorkflowStage, type WorkflowStageView, type WorkflowStatus, type WorkflowView, paidStoryUnwritten,
  STAGE_WAITING_STATUSES,
} from "@/shared";

/**
 * Content workflows ("create posts with agents"): one row holds what a person chose, and the stages stay AgentRuns
 * ([Scout →] Planner → Brief writer → Creator → Quality), each carrying the workflow's id. A workflow waits after Scout
 * (REVIEW_IDEAS: the person keeps some ideas and their products), after the Planner (REVIEW_PLAN) and after the Brief
 * writer (REVIEW_BRIEFS) for one approval of that stage's output (approveStage); the Creator then runs through Quality
 * to the usual approval of each post. A "brief" start carries on posts planned outside a workflow from the Brief writer
 * (the web's Run the chain). Paths without a workflow (the phone's Generate calendar, the monthly plan) chain straight
 * through as before. Resuming is restarting a stage: work already done has moved on in status,
 * so it is never redone.
 * Charging: the first stage is paid: Scout, the Planner, or a "brief" start's Brief writer (flat, whatever the post
 * count); the stages after a gate or a chained round are free
 * event runs, capped by postAiAllowed and CHAIN_ROUNDS as today. Each paid start has its own refId
 * (workflow:<id>:<stage>, then :<n> for later starts), so a repeated request can't charge twice and a start after a
 * refund isn't handed the refunded charge back (credits.ts chargeRefunded).
 * Failure modes: a repeated POST (same requestId) gets the workflow back and starts nothing. A start refused (no
 * credits, the daily run limit, the agent off) refunds and deletes the row, so the same requestId can try again.
 * ponytail: a process dying between the row and the first stage's start leaves a workflow with no run; its status
 * shows that stage idle and retryStage starts it (refunding the orphaned charge first).
 */

type Scope = { workspaceId: string; brandId: string };

export class WorkflowError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 | 422 | 429 | 402,
    readonly credits?: { balance: number; needed: number },
  ) {
    super(message);
    this.name = "WorkflowError";
  }
}

/**
 * Whether a workflow may post to several accounts of one channel. A server on older code sharing this database plans
 * and books such a workflow by channel alone. On by default (owner, 2026-12-22); "false" turns it off.
 */
const multiAccountOn = () => !["false", "0", "off", "no"].includes((process.env.MULTI_ACCOUNT_WORKFLOWS_ENABLED ?? "").trim().toLowerCase());

const id = z.string().trim().min(1).max(100);
const DAY = 86_400_000;
export const StartWorkflowBody = z
  .object({
    requestId: z.string().trim().min(8).max(100),
    source: z.enum(WORKFLOW_SOURCES),
    start: z.enum(["planner", "scout", "brief"]).default("planner"),
    // At least one for Scout and the Planner, and at most MAX_WORKFLOW_TARGETS destinations (validate, in plain words);
    // none for "brief", whose targets come from its posts.
    targets: z.array(z.object({ channel: z.nativeEnum(ContentChannel), connectionId: id.nullable(), draftOnly: z.boolean().optional() }).strict()),
    productMode: z.enum(WORKFLOW_PRODUCT_MODES),
    productIds: z.array(id).max(MAX_WORKFLOW_PRODUCTS).default([]),
    campaignId: id.optional(),
    ideaIds: z.array(id).min(1).max(MAX_WORKFLOW_IDEAS).optional(),
    schedule: z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), postsPerDestination: z.number().int().min(1).max(10) }).strict().optional(),
  })
  .strict();

const ApprovedIdeaBody = z.object({ id, productIds: z.array(id).max(MAX_IDEA_PRODUCTS).optional() }).strict();
export const PatchWorkflowBody = z.union([
  z.object({ action: z.literal("cancel") }).strict(),
  z.object({ action: z.literal("retry"), stage: z.enum(WORKFLOW_STAGES) }).strict(),
  z.object({ action: z.literal("approve"), stage: z.enum(["plan", "briefs"]) }).strict(),
  z.object({ action: z.literal("approve"), stage: z.literal("ideas"), ideas: z.array(ApprovedIdeaBody).min(1).max(MAX_WORKFLOW_IDEAS) }).strict(),
  z.object({ action: z.literal("remove-post"), postId: id }).strict(),
  z.object({ action: z.literal("change-post"), postId: id, productIds: z.array(id).max(MAX_IDEA_PRODUCTS).optional(), connectionId: id.nullable().optional() }).strict(),
]);

/** The UTC day a YYYY-MM-DD names, or null when it isn't a real date. */
function utcDay(day: string): Date | null {
  const d = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== day ? null : d;
}

/**
 * Products as the client sent them, each mapped to the id posts store (its variant group's first row) and deduped.
 * Refused, not dropped, when one has no live row in this brand: the client sent it from this brand's list, so a stranger
 * is a stale list or a forged request. `db`: the caller's transaction, if it holds one (editPlannedPost, under the lock).
 */
async function storedProductIds(scope: Scope, ids: string[], db: Prisma.TransactionClient = prisma): Promise<string[]> {
  const stored = await storedIds(db, scope, ids);
  if (!stored) throw new WorkflowError("A chosen product isn't in this brand's catalogue", 422);
  return stored;
}

/**
 * Every id checked against the workspace and brand: products through linkedProducts (a foreign or deleted id has no
 * live row), connections by brand and by the channel's provider, the campaign and ideas by brand. Refused, not
 * dropped (see storedProductIds).
 */
async function validate(scope: Scope, body: z.infer<typeof StartWorkflowBody>, now = new Date()): Promise<WorkflowInput> {
  if (body.start === "brief") {
    // The posts already carry their channel, account, idea and products; the Brief writer picks from the catalogue
    // for a post with none, as the plain chain did ("none"/"scout" would make them brand posts).
    if (body.targets.length || body.productMode !== "catalogue" || body.productIds.length || body.campaignId || body.ideaIds || body.schedule) {
      throw new WorkflowError("Carrying on waiting posts takes no destinations, products, ideas or schedule: the posts have them", 422);
    }
    return { requestId: body.requestId, source: body.source, start: "brief", targets: [], productMode: "catalogue", productIds: [] };
  }
  if (!body.targets.length) throw new WorkflowError("Choose where to post", 422);
  const channels = body.targets.map((t) => t.channel);
  if (!multiAccountOn() && severalAccounts(body.targets)) throw new WorkflowError("One destination per channel for now", 422);
  if (new Set(body.targets.map((t) => `${t.channel}|${t.connectionId ?? ""}`)).size !== channels.length) throw new WorkflowError("Choose each account, or draft only, once per channel", 422);
  // Draft only beside an account on one channel is refused (owner, 2026-12-22): the draft-only copy could later be
  // scheduled on the account that already has its copy of the idea. Workflows started before keep their targets.
  const draftChannels = new Set(body.targets.filter((t) => !t.connectionId).map((t) => t.channel));
  if (body.targets.some((t) => t.connectionId && draftChannels.has(t.channel))) {
    throw new WorkflowError("Choose accounts or draft only for a channel, not both", 422);
  }
  const destinations = new Set(body.targets.map(destinationOf)).size;
  if (destinations > MAX_WORKFLOW_TARGETS) throw new WorkflowError(`Choose at most ${MAX_WORKFLOW_TARGETS} accounts and networks for one workflow`, 422);
  const plannable = plannableChannels();
  const unplannable = channels.filter((c) => !plannable.includes(c));
  if (unplannable.length) throw new WorkflowError(`The agents can't plan ${unplannable.join(", ")}`, 422);
  if (body.start === "scout" && body.ideaIds) throw new WorkflowError("Scout finds the ideas: don't choose any", 422);
  if (body.productMode === "scout" && body.start !== "scout") throw new WorkflowError("Scout recommends products only when it finds the ideas", 422);

  if (body.productMode === "manual" && !body.productIds.length) throw new WorkflowError("Choose at least one product", 422);
  if (body.productMode !== "manual" && body.productIds.length) throw new WorkflowError("Products are chosen only in manual mode", 422);
  const productIds = await storedProductIds(scope, body.productIds);

  const connectionIds = body.targets.flatMap((t) => (t.connectionId ? [t.connectionId] : []));
  const connections = connectionIds.length
    ? await prisma.integrationConnection.findMany({ where: { id: { in: connectionIds }, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { id: true, provider: true } })
    : [];
  const providerOf = new Map(connections.map((c) => [c.id, c.provider]));
  for (const t of body.targets) {
    if (t.connectionId && t.draftOnly) throw new WorkflowError("A destination with an account isn't draft only", 422);
    if (!t.connectionId) continue;
    // A connection of this brand for the channel's own network; a by-hand channel (no provider) has none.
    if (!providerOf.has(t.connectionId) || providerOf.get(t.connectionId) !== CHANNEL_PROVIDER[t.channel]) {
      throw new WorkflowError("A chosen account isn't connected to this brand for that channel", 422);
    }
  }

  if (body.schedule) {
    // Today is the brand's (its zone, else UTC), as the Planner reads the start day (dayStart in the brand zone): a brand
    // in Los Angeles at 18:00 can still start today, though it is tomorrow in UTC.
    const from = utcDay(body.schedule.from);
    const today = utcDay(zoneToday((await brandZone(scope)).timeZone, now))!;
    if (!from || from < today || from.getTime() > today.getTime() + MAX_WORKFLOW_START_DAYS * DAY) {
      throw new WorkflowError(`The plan starts between today and ${MAX_WORKFLOW_START_DAYS} days from now`, 422);
    }
    if (destinations * body.schedule.postsPerDestination > MAX_WORKFLOW_POSTS) {
      throw new WorkflowError(`At most ${MAX_WORKFLOW_POSTS} posts per workflow: fewer destinations or fewer posts each`, 422);
    }
  }

  if (body.campaignId) {
    const campaign = await prisma.campaign.findFirst({ where: { id: body.campaignId, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { archivedAt: true, endsAt: true } });
    if (!campaign) throw new WorkflowError("The campaign isn't in this brand", 422);
    // Over before the plan's first slot counts as ended: every post would be paid for and left undated.
    if (campaign.archivedAt || (campaign.endsAt && campaign.endsAt <= planStart(body.schedule, (await brandZone(scope)).timeZone, now))) {
      throw new WorkflowError("This campaign has ended", 422);
    }
  }
  const ideaIds = body.ideaIds ? [...new Set(body.ideaIds)] : undefined;
  if (ideaIds) {
    const ideas = await prisma.opportunity.findMany({ where: { id: { in: ideaIds }, workspaceId: scope.workspaceId, brandId: scope.brandId, status: { in: [...IDEA_PLANNABLE] }, AND: [liveIdea(now)] }, select: { id: true, status: true, workflowId: true } });
    if (ideas.length !== ideaIds.length) throw new WorkflowError("A chosen idea isn't in this brand (or isn't new or shortlisted in its window: planned, dismissed, snoozed, expired or archived)", 422);
    if ((await ideasInWorkflow(scope, ideas)).size) throw new WorkflowError("A chosen idea is waiting in another workflow: approve or cancel that one first", 422);
  }
  // draftOnly is kept only on a target with no account, and only as sent: absent means a client from before the flag,
  // which auto-publish reads as draft only (automations.autoPublish).
  const targets = body.targets.map((t) => ({ channel: t.channel, connectionId: t.connectionId, ...(!t.connectionId && t.draftOnly !== undefined ? { draftOnly: t.draftOnly } : {}) }));
  return {
    requestId: body.requestId, source: body.source, start: body.start, targets, productMode: body.productMode, productIds,
    ...(body.campaignId ? { campaignId: body.campaignId } : {}),
    ...(ideaIds ? { ideaIds } : {}),
    ...(body.schedule ? { schedule: body.schedule } : {}),
  };
}

/** The stage a workflow starts with is paid: Scout, the Planner, or the Brief writer of a "brief" start (after a gate,
 * or retried, the Brief writer is a free event run). */
type PaidStage = "scout" | "planner" | "brief";
const stageRef = (workflowId: string, stage: PaidStage, attempt?: number) => `workflow:${workflowId}:${stage}${attempt ? `:${attempt}` : ""}`;

/**
 * Pays for and starts a workflow's first stage (the workflow's id only; the Planner and Brief writer with chain on). trigger
 * "manual" keeps the daily run limit; the charge is prepaid so the engine doesn't charge again. Every earlier charge
 * for this stage belongs to a failed run or a start that died, so any still held goes back first (refunds are
 * idempotent), and the new charge's refId is one more than every charge so far, never a refunded one's. Folded into
 * a run already going (only a concurrent start of the same workflow can be): that one is paid, so this charge goes
 * back. Callers other than the first start hold the workflow's lock, so two starts never race on the refIds.
 */
async function startPaid(scope: Scope, userId: string | undefined, workflowId: string, stage: PaidStage) {
  const reason = `agent-run:${stage}`;
  const refs = await prisma.creditEntry.findMany({ where: { workspaceId: scope.workspaceId, reason, refId: { startsWith: stageRef(workflowId, stage) } }, select: { refId: true } });
  for (const r of refs) if (r.refId) await refundCharge(scope.workspaceId, r.refId);
  const refId = stageRef(workflowId, stage, refs.length ? refs.length + 1 : undefined);
  let chargeId: string;
  try {
    chargeId = await spendCredits({ workspaceId: scope.workspaceId, amount: CREDIT_COSTS.manualRun, reason, refId, userId });
  } catch (e) {
    if (e instanceof InsufficientCreditsError) throw new WorkflowError(`This needs ${e.needed} credits; you have ${e.balance}.`, 402, { balance: e.balance, needed: e.needed });
    throw e;
  }
  try {
    const input = stage === "scout" ? { workflowId } : { chain: true, workflowId };
    const run = await startAgentRun({ workspaceId: scope.workspaceId, brandId: scope.brandId, agentKey: stage, trigger: "manual", userId, input, prepaidChargeId: chargeId });
    if ((run.input as { chargeId?: string } | null)?.chargeId !== chargeId) await refundCharge(scope.workspaceId, chargeId);
    else await prisma.contentWorkflow.update({ where: { id: workflowId }, data: { chargeIds: { push: chargeId } } });
    return run;
  } catch (e) {
    await refundCharge(scope.workspaceId, chargeId).catch(() => null);
    throw e;
  }
}

/**
 * The posts a "brief" start carries on: waiting for a brief (no version yet) or a draft, in no workflow, not a studio
 * reel nor a reel a person planned (the agents leave it, NOT_HAND_REEL). A paid story not yet written is also left out (paidStoryUnwritten, checked on the rows: its brief is JSON).
 */
const continuable = (scope: Scope): Prisma.ContentItemWhereInput => ({
  workspaceId: scope.workspaceId, brandId: scope.brandId, workflowId: null, studio: false, ...NOT_HAND_REEL,
  OR: [{ status: "PLANNED", versions: { none: {} } }, { status: "BRIEF_READY" }],
});

/**
 * A "brief" start's row, with the brand's waiting posts claimed for it (oldest date first, at most MAX_WORKFLOW_POSTS)
 * and its targets taken from them (the scope line; only Scout and the Planner read targets, and neither runs here).
 * Under a per-brand lock, so two starts at once never claim the same post: the second finds none left (409, no row).
 * Refused while a plain Brief writer or Creator is going: its last write doesn't check workflowId, so it could brief or
 * write a claimed post behind the workflow's back.
 * ponytail: a plain run starting between that check and the claim still can; the workflow then shows Needs attention
 * (cancel gives its posts back). A brand with more waiting posts carries on the rest with the next start.
 */
async function claimWaiting(scope: Scope, userId: string | undefined, body: z.infer<typeof StartWorkflowBody>, input: WorkflowInput): Promise<{ id: string; toBrief: boolean }> {
  const plain = await prisma.agentRun.count({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, agentKey: { in: ["brief", "creator"] }, workflowId: null, status: { in: ACTIVE } } });
  if (plain) throw new WorkflowError("The agents are writing briefs or drafts now. Try again when they finish.", 409);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`content-workflow-claim:${scope.brandId}`}))`;
    const order = [{ scheduledFor: "asc" as const }, { createdAt: "asc" as const }];
    // Every waiting post's id, channel and brief, then the paid stories dropped, then the first MAX_WORKFLOW_POSTS.
    // ponytail: reads all of a brand's waiting posts (small rows); past a few thousand, move the story test into SQL.
    const waiting = await tx.contentItem.findMany({ where: continuable(scope), orderBy: order, select: { id: true, channel: true, brief: true, versions: { select: { id: true }, take: 1 } } });
    const ids = waiting.filter((i) => !paidStoryUnwritten({ channel: i.channel, brief: i.brief, written: i.versions.length > 0 })).slice(0, MAX_WORKFLOW_POSTS).map((i) => i.id);
    if (!ids.length) throw new WorkflowError("No posts are waiting for a brief or a draft", 409);
    const row = await tx.contentWorkflow.create({
      data: { workspaceId: scope.workspaceId, brandId: scope.brandId, requestId: body.requestId, source: body.source, status: "RUNNING", input: input as Prisma.InputJsonValue, createdByUserId: userId ?? null },
      select: { id: true },
    });
    await tx.contentItem.updateMany({ where: { id: { in: ids }, ...continuable(scope) }, data: { workflowId: row.id } });
    const claimed = await tx.contentItem.findMany({ where: { workflowId: row.id, brandId: scope.brandId }, orderBy: order, select: { channel: true, connectionId: true, status: true } });
    if (!claimed.length) throw new WorkflowError("No posts are waiting for a brief or a draft", 409);
    // Each channel and account its posts name (not capped: they are the posts', nobody chose them). While several
    // accounts are off, one target per channel: the first account a post names on it.
    const accounts = new Map<string, { channel: ContentChannel; connectionId: string | null }>();
    for (const { channel, connectionId } of claimed) {
      const key = multiAccountOn() ? `${channel}|${connectionId ?? ""}` : channel;
      if (!accounts.get(key)?.connectionId) accounts.set(key, { channel, connectionId });
    }
    const targets = [...accounts.values()];
    const toBrief = claimed.some((c) => c.status === "PLANNED");
    // Only briefed posts: nothing to run, so the briefs wait for approval at once (the Brief writer would find nothing).
    await tx.contentWorkflow.update({ where: { id: row.id }, data: { status: toBrief ? "RUNNING" : "REVIEW_BRIEFS", input: { ...input, targets } as Prisma.InputJsonValue } });
    return { id: row.id, toBrief };
  });
}

/** A "brief" start's posts not yet written go back to the calendar as they were: they existed before the workflow. */
const releasePosts = (scope: Scope, workflowId: string) =>
  prisma.contentItem.updateMany({ where: { workflowId, brandId: scope.brandId, status: { in: ["PLANNED", "BRIEF_READY"] }, versions: { none: {} } }, data: { workflowId: null } });

/**
 * Starts a workflow: checks the request, stores it, pays for and starts its first stage (Scout, the Planner, or for a
 * "brief" start the Brief writer, after claiming the waiting posts). A repeat of a requestId returns the workflow it
 * made (repeated: true) without charging or starting anything. `beforeNew`: the route's plan check, made only once the
 * request is known not to be a repeat (a repeat gets its answer back even after the plan lapsed).
 */
export async function startWorkflow(scope: Scope, userId: string | undefined, raw: unknown, beforeNew?: () => Promise<void>): Promise<{ workflow: WorkflowView; repeated: boolean }> {
  const parsed = StartWorkflowBody.safeParse(raw);
  if (!parsed.success) throw new WorkflowError(parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "), 422);
  const body = parsed.data;
  const existing = () => prisma.contentWorkflow.findUnique({ where: { brandId_requestId: { brandId: scope.brandId, requestId: body.requestId } }, select: { id: true, workspaceId: true } });
  const repeat = async (row: { id: string; workspaceId: string } | null) => {
    if (!row || row.workspaceId !== scope.workspaceId) return null;
    return { workflow: await workflowStatus(scope, row.id), repeated: true };
  };
  const before = await repeat(await existing());
  if (before) return before;
  await beforeNew?.();

  const input = await validate(scope, body);
  let row: { id: string; toBrief?: boolean };
  try {
    row = body.start === "brief" ? await claimWaiting(scope, userId, body, input) : await prisma.contentWorkflow.create({
      data: {
        workspaceId: scope.workspaceId, brandId: scope.brandId, requestId: body.requestId, source: body.source, status: body.start === "scout" ? "SCOUTING" : "PLANNING",
        input: input as Prisma.InputJsonValue, createdByUserId: userId ?? null,
      },
      select: { id: true },
    });
  } catch (e) {
    // The same request at the same moment: the other one made it.
    if ((e as { code?: string }).code === "P2002") {
      const raced = await repeat(await existing());
      if (raced) return raced;
    }
    throw e;
  }
  if (body.start === "brief" && !row.toBrief) {
    // Nothing to run: its briefs wait for approval at once, which no run's end would tell anyone.
    await notifyWorkflowSettled(scope, row.id);
    return { workflow: await workflowStatus(scope, row.id), repeated: false };
  }
  try {
    await startPaid(scope, userId, row.id, body.start);
  } catch (e) {
    // Not started (refunded already): no workflow, so the same requestId can try again. ContentItem.workflowId has no
    // relation, so a "brief" start's posts are released first; if that fails the workflow stays (its posts would
    // otherwise name a deleted workflow and never publish), and cancelling it releases them.
    if (body.start === "brief" && !(await releasePosts(scope, row.id).then(() => true, () => false))) throw e;
    await prisma.contentWorkflow.delete({ where: { id: row.id } }).catch(() => null);
    throw e;
  }
  await notifyWorkflowStarted(scope, row.id, userId);
  return { workflow: await workflowStatus(scope, row.id), repeated: false };
}

async function load(scope: Scope, workflowId: string) {
  const wf = await prisma.contentWorkflow.findFirst({ where: { id: workflowId, workspaceId: scope.workspaceId, brandId: scope.brandId } });
  if (!wf) throw new WorkflowError("Workflow not found", 404);
  return wf;
}

const ACTIVE: AgentRunStatus[] = ["QUEUED", "RUNNING"];
/** Posts the chain still has work on: not yet briefed, written or checked. */
const UNFINISHED = ["PLANNED", "BRIEF_READY", "DRAFT_REVIEW"] as const;
/** The stored statuses a person has to act on; the derived status keeps them while nothing runs. */
const GATE_OF = { REVIEW_IDEAS: "ideas", REVIEW_PLAN: "plan", REVIEW_BRIEFS: "briefs" } as const satisfies Partial<Record<WorkflowStatus, WorkflowGate>>;
const isGate = (s: WorkflowStatus): s is keyof typeof GATE_OF => s in GATE_OF;

type RunRow = { id: string; agentKey: string; status: AgentRunStatus; workflowId: string | null; input: Prisma.JsonValue };
const RUN_SELECT = { id: true, agentKey: true, status: true, workflowId: true, input: true } as const;

/**
 * Of the failed runs given: those that only had nothing to do (their last event is INFO: NothingToDoError, as the runs
 * route reports it), and those whose charge went back (a refund entry for their chargeId). Two queries for any number
 * of runs. Ceiling: every event of those runs is read (Prisma's distinct keeps the latest of each in memory); a failed
 * run logs tens, and only each stage's latest run is asked, so this stays small.
 */
async function failedRunFacts(scope: Scope, failed: RunRow[]) {
  const chargeOf = (r: RunRow) => (r.input as { chargeId?: unknown } | null)?.chargeId;
  const charges = failed.map(chargeOf).filter((c): c is string => typeof c === "string");
  const [events, refunds] = await Promise.all([
    failed.length
      ? prisma.agentEvent.findMany({ where: { runId: { in: failed.map((r) => r.id) } }, orderBy: { id: "desc" }, distinct: ["runId"], select: { runId: true, level: true } })
      : [],
    charges.length ? prisma.creditEntry.findMany({ where: { workspaceId: scope.workspaceId, reason: "refund", refId: { in: charges } }, select: { refId: true } }) : [],
  ]);
  const refunded = new Set(refunds.map((r) => r.refId));
  return {
    quiet: new Set(events.filter((e) => e.level === "INFO").map((e) => e.runId)),
    refunded: new Set(failed.filter((r) => refunded.has(chargeOf(r) as string)).map((r) => r.id)),
  };
}

/** Each stage's latest run, from runs newest first. */
const latestRuns = (runs: RunRow[]) => {
  const latest = new Map<string, RunRow>();
  for (const r of runs) if (!latest.has(r.agentKey)) latest.set(r.agentKey, r);
  return latest;
};

/**
 * Each workflow's drafts a Quality run would take (definitions/quality.ts), by workflow id: at review, the latest version
 * never checked. Not a person's draft an approver sent back: Quality leaves that one.
 */
async function uncheckedDrafts(scope: Scope, workflowIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!workflowIds.length) return out;
  const items = (
    await prisma.contentItem.findMany({
      where: { workflowId: { in: workflowIds }, brandId: scope.brandId, status: { in: [...STAGE_WAITING_STATUSES.quality] }, studio: false },
      select: {
        id: true, channel: true, studio: true, workflowId: true,
        versions: { orderBy: { version: "desc" }, take: 1, select: { id: true, createdBy: true, body: true, checks: { select: { id: true }, take: 1 } } },
        decisions: { orderBy: { createdAt: "desc" }, take: 1, select: { verdict: true, contentVersionId: true } },
      },
    })
  ).filter((i) => i.versions[0]?.checks.length === 0);
  const byPerson = await personDrafts(prisma, items);
  for (const i of items) if (!byPerson.has(i.id) || !sentBack(i.decisions[0], i.versions[0]!.id)) out.set(i.workflowId!, (out.get(i.workflowId!) ?? 0) + 1);
  return out;
}

/** A workflow's stages and status from its runs (newest first) and post counts, as workflowStatus documents. */
function derive(stored: WorkflowStatus, runs: RunRow[], posts: Record<string, number>, facts: { quiet: Set<string>; refunded: Set<string> }) {
  const latest = latestRuns(runs);
  const stages: WorkflowStageView[] = WORKFLOW_STAGES.map((stage) => {
    const r = latest.get(stage);
    const state: WorkflowStageView["state"] = !r
      ? "idle"
      : r.status === "QUEUED" ? "queued" : r.status === "RUNNING" ? "running" : r.status === "SUCCEEDED" ? "completed" : facts.quiet.has(r.id) ? "nothing-to-do" : "failed";
    return { stage, state, runId: r?.id ?? null, ...(state === "failed" && facts.refunded.has(r!.id) ? { refunded: true } : {}) };
  });

  let status: WorkflowStatus = stored;
  if (stored !== "CANCELLED" && runs.length) {
    const stateOf = (s: WorkflowStage) => stages.find((x) => x.stage === s)!.state;
    const going = (s: WorkflowStage) => stateOf(s) === "queued" || stateOf(s) === "running";
    if (runs.some((r) => ACTIVE.includes(r.status))) status = going("scout") ? "SCOUTING" : going("planner") ? "PLANNING" : "RUNNING";
    else if (isGate(stored)) status = stored;
    // A Scout workflow before its Planner: Scout failed, or found no idea for the person to review.
    else if (stateOf("planner") === "idle" && stateOf("scout") === "failed") status = "FAILED";
    else if (stateOf("planner") === "idle" && stateOf("scout") !== "idle") status = "NEEDS_ATTENTION";
    else if (stateOf("planner") === "failed") status = "FAILED";
    // The Planner found nothing to plan: no posts came of it, which a person has to look at (pick other ideas).
    else if (stateOf("planner") === "nothing-to-do" && !Object.keys(posts).length) status = "NEEDS_ATTENTION";
    else if (UNFINISHED.some((s) => posts[s])) status = "NEEDS_ATTENTION";
    else status = "DONE";
  }
  return { stages, status };
}

/** Whether the latest Planner run left posts out at the workflow's limit: it says so in its events, nowhere else. */
async function postLimitReached(runs: RunRow[]) {
  const runId = latestRuns(runs).get("planner")?.id;
  return !!runId && !!(await prisma.agentEvent.findFirst({ where: { runId, level: "WARN", message: { startsWith: POST_LIMIT_REACHED } }, select: { id: true } }));
}

/**
 * A workflow as the apps show it: each stage's latest run, its posts counted by status, and its status. The stored
 * status is written on start (SCOUTING or PLANNING), at the review gates by the agents (REVIEW_IDEAS, REVIEW_PLAN,
 * REVIEW_BRIEFS), on approval (PLANNING, RUNNING) and on cancel; the rest is derived here, never written back (a read
 * can't race a gate or an approval): a run going → SCOUTING/PLANNING/RUNNING by the stage going; waiting at a gate →
 * that gate; Scout or the Planner failed → FAILED; Scout or the Planner found nothing (no posts) → NEEDS_ATTENTION;
 * posts still waiting with nothing running (rounds or the daily AI limit ran out, a blocked draft) → NEEDS_ATTENTION;
 * otherwise DONE.
 */
export async function workflowStatus(scope: Scope, workflowId: string): Promise<WorkflowView> {
  const wf = await load(scope, workflowId);
  const [runs, counts] = await Promise.all([
    prisma.agentRun.findMany({ where: { workflowId, brandId: scope.brandId }, orderBy: { createdAt: "desc" }, select: RUN_SELECT }),
    prisma.contentItem.groupBy({ by: ["status"], where: { workflowId, brandId: scope.brandId }, _count: { _all: true } }),
  ]);
  const facts = await failedRunFacts(scope, [...latestRuns(runs).values()].filter((r) => r.status === "FAILED"));
  const posts = Object.fromEntries(counts.map((c) => [c.status, c._count._all]));
  const { stages, status } = derive(wf.status, runs, posts, facts);
  return {
    id: wf.id, status, source: wf.source as WorkflowView["source"], createdAt: wf.createdAt.toISOString(),
    input: wf.input as WorkflowView["input"], stages, posts,
    ...(status === "NEEDS_ATTENTION" ? { unchecked: (await uncheckedDrafts(scope, [wf.id])).get(wf.id) ?? 0 } : {}),
    ...(status === "REVIEW_PLAN" ? { limitReached: await postLimitReached(runs) } : {}),
  };
}

/** How many of a workflow's ideas or posts a review lists at most (a workflow plans MAX_WORKFLOW_POSTS posts at most). */
const REVIEW_ROWS = 60;

/**
 * What a gate asks the person to approve: the workflow's ideas at REVIEW_IDEAS, its posts waiting at REVIEW_PLAN and
 * REVIEW_BRIEFS, and the products they name (one linkedProducts read). null when the workflow isn't at a gate. Read by
 * workflowId and brand, so another brand's rows never show.
 */
export async function workflowReview(scope: Scope, view: WorkflowView): Promise<WorkflowReview | null> {
  if (!isGate(view.status)) return null;
  const gate = GATE_OF[view.status];
  const where = { workflowId: view.id, workspaceId: scope.workspaceId, brandId: scope.brandId };
  const ideas: WorkflowIdeaView[] =
    gate === "ideas"
      ? (await prisma.opportunity.findMany({ where: { ...where, status: { in: [...IDEA_PLANNABLE] }, AND: [liveIdea(new Date())] }, orderBy: [{ score: "desc" }, { createdAt: "asc" }], take: REVIEW_ROWS })).map((o) => ({
          id: o.id, title: o.title, summary: o.summary, angle: o.angle, channels: o.channels, decision: o.decision, reason: o.reason, score: o.score, timing: o.timing,
          status: o.status, productIds: o.productIds, productReasons: (o.productReasons ?? {}) as Record<string, string>,
        }))
      : [];
  const posts: WorkflowPostView[] =
    gate === "ideas"
      ? []
      : (await prisma.contentItem.findMany({
          where: { ...where, status: gate === "plan" ? "PLANNED" : "BRIEF_READY" },
          orderBy: [{ scheduledFor: "asc" }, { createdAt: "asc" }],
          take: REVIEW_ROWS,
          include: { opportunity: { select: { title: true } } },
        })).map((i) => {
          const b = (i.brief ?? null) as Record<string, unknown> | null;
          const text = (k: string) => (typeof b?.[k] === "string" ? (b[k] as string) : undefined);
          return {
            id: i.id, title: i.title, channel: i.channel, status: i.status, scheduledFor: i.scheduledFor?.toISOString() ?? null, connectionId: i.connectionId,
            ideaTitle: i.opportunity?.title ?? null, productIds: i.productIds,
            brief: b
              ? { goal: text("goal"), audience: text("audience"), keyMessage: text("keyMessage"), cta: text("cta"), visual: text("visual"), angle: text("angle"), questions: Array.isArray(b.questions) ? b.questions.filter((q): q is string => typeof q === "string") : undefined }
              : null,
          };
        });
  // At the plan, a manual workflow's own products too: the only ones a post can be changed to (editPlannedPost).
  const chosen = gate === "plan" && view.input.productMode === "manual" ? (view.input.productIds ?? []) : [];
  const ids = [...new Set([...ideas.flatMap((i) => i.productIds), ...posts.flatMap((p) => p.productIds), ...chosen])];
  const products = (await linkedProducts(prisma, scope, ids)).map((l) => ({
    id: l.id, name: l.name, imageUrl: l.row?.imageUrl ?? null, sku: (l.row as { sku?: string | null } | null)?.sku ?? null,
    price: l.row?.price?.toString() ?? null, currency: l.row?.currency ?? null, state: l.state,
  }));
  return { gate, ideas, posts, products };
}

/**
 * The brand's latest workflows, each with its live status and stages (derived as workflowStatus does) and its posts
 * counted by status. A fixed number of queries whatever the count: the rows, their runs and post counts, the latest failed runs'
 * facts, the stopped ones' unchecked drafts. Ceiling: every run of the listed workflows is read (a workflow has a handful; 20 rows at most).
 */
export async function listWorkflows(scope: Scope, take = 20) {
  const rows = await prisma.contentWorkflow.findMany({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId }, orderBy: { createdAt: "desc" }, take,
    select: { id: true, status: true, source: true, createdAt: true, input: true },
  });
  const ids = rows.map((r) => r.id);
  const [runs, counts] = ids.length
    ? await Promise.all([
        prisma.agentRun.findMany({ where: { workflowId: { in: ids }, brandId: scope.brandId }, orderBy: { createdAt: "desc" }, select: RUN_SELECT }),
        prisma.contentItem.groupBy({ by: ["workflowId", "status"], where: { workflowId: { in: ids }, brandId: scope.brandId }, _count: { _all: true } }),
      ])
    : [[], []];
  const runsOf = new Map<string, RunRow[]>();
  for (const r of runs) if (r.workflowId) runsOf.set(r.workflowId, [...(runsOf.get(r.workflowId) ?? []), r]);
  const failed = ids.flatMap((id) => [...latestRuns(runsOf.get(id) ?? []).values()].filter((r) => r.status === "FAILED"));
  const facts = await failedRunFacts(scope, failed);
  const list = rows.map((r) => {
    const posts = Object.fromEntries(counts.filter((c) => c.workflowId === r.id).map((c) => [c.status, c._count._all]));
    const { status, stages } = derive(r.status, runsOf.get(r.id) ?? [], posts, facts);
    return { id: r.id, status, source: r.source, createdAt: r.createdAt.toISOString(), input: r.input, posts, stages };
  });
  const unchecked = await uncheckedDrafts(scope, list.filter((w) => w.status === "NEEDS_ATTENTION").map((w) => w.id));
  return list.map((w) => (w.status === "NEEDS_ATTENTION" ? { ...w, unchecked: unchecked.get(w.id) ?? 0 } : w));
}

/**
 * Cancels a workflow: its posts not yet written (planned or briefed, no version) are cancelled, drafts already written
 * stay, and so do the ideas Scout found (in the brand's ideas, no longer this workflow's, so any plan can take them:
 * releaseIdeas). Ideas it planned with nothing written go back to what they were, shortlisted or new (reopenIdeas). A "brief" start's unwritten posts existed before it,
 * so they go back to the calendar as they were instead. Its running stages stop before their next AI call and chain
 * nothing (they read the workflow's status). Idempotent. `actorId`: who cancelled it (named in the notice to whoever started it).
 */
export async function cancelWorkflow(scope: Scope, workflowId: string, actorId?: string): Promise<WorkflowView> {
  const wf = await load(scope, workflowId);
  if (wf.status !== "CANCELLED") {
    const release = (wf.input as WorkflowInput).start === "brief";
    await prisma.$transaction([
      prisma.contentWorkflow.update({ where: { id: wf.id }, data: { status: "CANCELLED" } }),
      lockPlannedIdeas(prisma, scope, wf.id), // the ideas before their posts: deletePost's order
      prisma.contentItem.updateMany({ where: { workflowId: wf.id, brandId: scope.brandId, status: { in: ["PLANNED", "BRIEF_READY"] }, versions: { none: {} } }, data: release ? { workflowId: null } : { status: "CANCELLED" } }),
      releaseIdeas(prisma, scope, wf.id),
      reopenIdeas(prisma, scope, wf.id),
    ]);
    // Whoever started it hears, unless they cancelled it (`actorId`: who did; once, by its key).
    await notifyWorkflowCancelled(scope, wf.id, actorId);
  }
  return workflowStatus(scope, workflowId);
}

/** What each free stage needs waiting in the workflow before a retry can do anything (STAGE_WAITING_STATUSES, shared with the web's Try again). */
const WAITING_FOR: Record<"brief" | "creator" | "quality", Prisma.ContentItemWhereInput> = {
  brief: { status: { in: [...STAGE_WAITING_STATUSES.brief] }, versions: { none: {} } },
  creator: { status: { in: [...STAGE_WAITING_STATUSES.creator] } },
  quality: { status: { in: [...STAGE_WAITING_STATUSES.quality] } },
};

/**
 * Whether retrying this stage charges again (the route then needs a plan): Scout and the Planner always; the Brief
 * writer of a "brief" start until one of its runs has succeeded, since that start paid for it and a failed run was
 * refunded (a free retry would give it away). Read again by retryStage under the workflow's lock.
 */
export async function retryIsPaid(scope: Scope, workflowId: string, stage: WorkflowStage) {
  if (stage === "scout" || stage === "planner") return true;
  if (stage !== "brief") return false;
  return briefUnpaid(scope, workflowId, (await load(scope, workflowId)).input as WorkflowInput);
}
const briefUnpaid = async (scope: Scope, workflowId: string, input: WorkflowInput) =>
  input.start === "brief" && !(await prisma.agentRun.count({ where: { workflowId, brandId: scope.brandId, agentKey: "brief", status: "SUCCEEDED" } }));

/**
 * Restarts one stage of a workflow, chain on, so the stages after it follow; upstream work is never redone. Refused
 * while any of its runs is going or once it is cancelled. Scout and the Planner are retried only after they failed (or
 * never started) and are charged again (startPaid): Scout only before its ideas were approved, the Planner of a Scout
 * workflow only after. So is a "brief" start's Brief writer until one of its runs succeeded (retryIsPaid). The other
 * stages are free event runs, needing posts waiting for them and the workspace's daily AI allowance (postAiAllowed).
 */
export async function retryStage(scope: Scope, userId: string | undefined, workflowId: string, stage: WorkflowStage): Promise<{ workflow: WorkflowView; runId: string }> {
  const wf = await load(scope, workflowId);
  if (wf.status === "CANCELLED") throw new WorkflowError("This workflow was cancelled", 409);
  const running = () => prisma.agentRun.count({ where: { workflowId, brandId: scope.brandId, status: { in: ACTIVE } } });
  if (await running()) throw new WorkflowError("This workflow is still running", 409);
  const input = wf.input as WorkflowInput;

  let runId: string;
  if (stage === "scout" || stage === "planner") {
    if (stage === "scout" && input.start !== "scout") throw new WorkflowError("This workflow didn't start with Scout", 409);
    if (stage === "planner" && input.start === "brief") throw new WorkflowError("This workflow carries on posts already planned: it has no plan to make", 409);
    if (stage === "planner" && input.start === "scout" && !input.ideaIds) throw new WorkflowError("Approve the ideas first", 409);
    // Under the workflow's lock, checked again inside it: a second retry at the same moment finds the first's run
    // going and stops, so it never refunds the first's fresh charge and leaves that run unpaid.
    runId = await withWorkflowLock(workflowId, async () => {
      if (await running()) throw new WorkflowError("This workflow is still running", 409);
      if (stage === "scout" && (await prisma.agentRun.count({ where: { workflowId, brandId: scope.brandId, agentKey: "planner" } }))) {
        throw new WorkflowError("The ideas were approved already", 409);
      }
      const last = await prisma.agentRun.findFirst({ where: { workflowId, brandId: scope.brandId, agentKey: stage }, orderBy: { createdAt: "desc" }, select: { status: true } });
      if (last && last.status !== "FAILED") throw new WorkflowError(stage === "scout" ? "Scout already found this workflow's ideas" : "The Planner already planned this workflow", 409);
      return (await startPaid(scope, userId, workflowId, stage)).id;
    });
  } else {
    // A retry never skips a review gate: the Brief writer is retried only once the plan was approved (a brief run was
    // started for it), the Creator once the briefs were, Quality once drafts were written.
    const after = stage === "brief" ? "brief" : "creator";
    if (!(await prisma.agentRun.count({ where: { workflowId, brandId: scope.brandId, agentKey: after } }))) {
      throw new WorkflowError(stage === "brief" ? "Approve the plan first" : "Approve the briefs first", 409);
    }
    if (!(await prisma.contentItem.count({ where: { workflowId, brandId: scope.brandId, studio: false, ...WAITING_FOR[stage] } }))) {
      throw new WorkflowError("No posts in this workflow are waiting for that step", 409);
    }
    if (stage === "brief" && (await briefUnpaid(scope, workflowId, input))) {
      // Under the lock, as Scout's and the Planner's: a second retry at once finds this one's run going and stops.
      runId = await withWorkflowLock(workflowId, async () => {
        if (await running()) throw new WorkflowError("This workflow is still running", 409);
        return (await startPaid(scope, userId, workflowId, "brief")).id;
      });
      return { workflow: await workflowStatus(scope, workflowId), runId };
    }
    if (!(await postAiAllowed(scope.workspaceId))) throw new WorkflowError("Today's AI allowance for posts is used up. Try again tomorrow.", 429);
    runId = (await startAgentRun({ workspaceId: scope.workspaceId, brandId: scope.brandId, agentKey: stage, trigger: "event", userId, input: stage === "quality" ? { workflowId } : { chain: true, workflowId } })).id;
  }
  // The status follows from the new run (workflowStatus derives it).
  return { workflow: await workflowStatus(scope, workflowId), runId };
}

/**
 * Runs fn holding the workflow's advisory lock (approvals and paid retries take turns). The lock lives in a
 * transaction that holds one connection while fn starts a run in its own transactions. fn takes seconds; the
 * timeout bounds the wait for the lock plus fn, and past it the request fails (the person can click again).
 */
function withWorkflowLock<T>(workflowId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`content-workflow:${workflowId}`}))`;
    return fn(tx);
  }, { maxWait: 10_000, timeout: 30_000 });
}

/** Each review gate: the status it waits in, the agent its approval starts, and the status it moves to. */
const GATES = {
  ideas: { waits: "REVIEW_IDEAS", next: "planner", then: "PLANNING" },
  plan: { waits: "REVIEW_PLAN", next: "brief", then: "RUNNING" },
  briefs: { waits: "REVIEW_BRIEFS", next: "creator", then: "RUNNING" },
} as const satisfies Record<WorkflowGate, { waits: WorkflowStatus; next: string; then: WorkflowStatus }>;
/** The posts the plan and briefs gates approve. */
const GATE_POSTS = { plan: "PLANNED", briefs: "BRIEF_READY" } as const;

/**
 * Checks the ideas a person kept at REVIEW_IDEAS and writes their products and the workflow's ideaIds. Ideas must be
 * this workflow's and not dismissed. Products, when sent, replace the idea's: mapped to the ids posts store and checked
 * by the workflow's mode (manual: only its products; none: none; scout: any live product of the brand), at most
 * MAX_IDEA_PRODUCTS. Written before the paid start and committed at once (not on the lock's transaction), so the
 * Planner reads them; a refused start leaves them, which is harmless: the next approval writes them again.
 */
async function keepIdeas(scope: Scope, workflowId: string, input: WorkflowInput, kept: ApprovedIdea[]) {
  const ids = kept.map((i) => i.id);
  if (new Set(ids).size !== ids.length) throw new WorkflowError("An idea is listed twice", 422);
  const found = await prisma.opportunity.count({ where: { id: { in: ids }, workflowId, workspaceId: scope.workspaceId, brandId: scope.brandId, status: { in: [...IDEA_PLANNABLE] }, AND: [liveIdea(new Date())] } });
  if (found !== ids.length) throw new WorkflowError("An idea isn't one of this workflow's (or isn't new or shortlisted in its window: planned, dismissed, snoozed, expired or archived)", 422);
  const updates: { id: string; productIds: string[] }[] = [];
  for (const idea of kept) {
    if (!idea.productIds) continue;
    if (input.productMode === "none" && idea.productIds.length) throw new WorkflowError("This workflow makes brand posts: no products", 422);
    const stored = await storedProductIds(scope, idea.productIds);
    if (input.productMode === "manual" && stored.some((p) => !input.productIds.includes(p))) throw new WorkflowError("Only this workflow's chosen products can be used", 422);
    updates.push({ id: idea.id, productIds: stored.slice(0, MAX_IDEA_PRODUCTS) });
  }
  for (const u of updates) await prisma.opportunity.updateMany({ where: { id: u.id, workflowId, brandId: scope.brandId }, data: { productIds: u.productIds } });
  await prisma.contentWorkflow.update({ where: { id: workflowId }, data: { input: { ...input, ideaIds: ids } as Prisma.InputJsonValue } });
}

/**
 * One approval of a stage's output (the ideas kept, the whole plan, or all the briefs) starts the next agent: the
 * Planner (paid, startPaid) after the ideas, the Brief writer after the plan, the Creator after the briefs (free event
 * runs, chain on within their stage). Taken under a per-workflow lock: a double click finds the workflow moved on and
 * gets it back (repeated: true) with no second run. The plan's and briefs' posts must still be there (a person may
 * have cancelled them all).
 * ponytail: the next agent's run commits in its own transaction before the status moves on; a crash between leaves
 * the gate showing with the run going. Approving the ideas again finds that Planner going and moves the status on;
 * approving the plan or briefs again folds into the run (same input, free).
 */
export async function approveStage(
  scope: Scope, userId: string | undefined, workflowId: string, gate: WorkflowGate, ideas?: ApprovedIdea[], beforePaid?: () => Promise<void>,
): Promise<{ workflow: WorkflowView; runId: string | null; repeated: boolean }> {
  const { waits, next, then } = GATES[gate];
  const result = await withWorkflowLock(workflowId, async (tx) => {
    const wf = await tx.contentWorkflow.findFirst({ where: { id: workflowId, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { status: true, input: true } });
    if (!wf) throw new WorkflowError("Workflow not found", 404);
    if (wf.status !== waits) {
      // Approved already (a double click, or another person): nothing more to start.
      const started = await tx.agentRun.findFirst({ where: { workflowId, brandId: scope.brandId, agentKey: next }, orderBy: { createdAt: "desc" }, select: { id: true } });
      if (started && wf.status !== "CANCELLED") return { runId: started.id, repeated: true };
      throw new WorkflowError(wf.status === "CANCELLED" ? "This workflow was cancelled" : "This workflow isn't waiting for that approval", 409);
    }
    let runId: string;
    if (gate === "ideas") {
      // A Planner already going here is an approval whose status move was lost (a crash, a lock timeout): it is paid,
      // so it is that approval, not a new one (a second start would give its charge back and leave it unpaid).
      const going = await tx.agentRun.findFirst({ where: { workflowId, brandId: scope.brandId, agentKey: "planner", status: { in: ACTIVE } }, select: { id: true } });
      if (going) {
        await tx.contentWorkflow.updateMany({ where: { id: workflowId, status: waits }, data: { status: then } });
        // That approval's ideas are on the workflow (ideaIds): the rest go back, as they would have then.
        const kept = (wf.input as WorkflowInput).ideaIds;
        if (kept?.length) await releaseIdeas(tx, scope, workflowId, kept);
        return { runId: going.id, repeated: true };
      }
      if (!ideas?.length) throw new WorkflowError("Keep at least one idea", 422);
      // The route's plan check, only now that this isn't a repeat (which gets its answer back even after the plan lapsed).
      await beforePaid?.();
      await keepIdeas(scope, workflowId, wf.input as WorkflowInput, ideas);
      runId = (await startPaid(scope, userId, workflowId, "planner")).id;
      // Paid and started: the ideas left out go back to the brand's list (with the status move, on the lock's transaction).
      await releaseIdeas(tx, scope, workflowId, ideas.map((i) => i.id));
    } else {
      if (!(await tx.contentItem.count({ where: { workflowId, brandId: scope.brandId, status: GATE_POSTS[gate] } }))) throw new WorkflowError("No posts are left to approve. Cancel the workflow instead.", 409);
      runId = (await startAgentRun({ workspaceId: scope.workspaceId, brandId: scope.brandId, agentKey: next, trigger: "event", userId, input: { chain: true, workflowId } })).id;
    }
    // Not over a cancel that landed meanwhile (the run then stops at its first check).
    await tx.contentWorkflow.updateMany({ where: { id: workflowId, status: waits }, data: { status: then } });
    return { runId, repeated: false };
  });
  return { workflow: await workflowStatus(scope, workflowId), ...result };
}

/**
 * Edits one post of the plan while it waits for review (REVIEW_PLAN): remove-post cancels it (a repeat finds it
 * cancelled and answers as done), change-post sets its products and/or its account. Under the workflow's lock, as
 * approveStage, so an edit and an approval take turns: an edit after the approval finds the workflow moved on (409).
 * cancelWorkflow doesn't take the lock, so the write also needs the post still PLANNED (a cancel meanwhile: 409).
 * Products are checked as keepIdeas checks an idea's (manual: only the workflow's; "none": none); the account must be
 * an ACTIVE connection of this brand for the post's channel, or null (draft only; the channel stays).
 * A post moves only to an account the workflow was started with, or to draft only, and never where the same idea (or the
 * same campaign post) already has one on this channel: two copies would go out on one account. Nor to draft only while
 * the idea has an account's copy on this channel, or from draft only to an account while it has a draft only copy. Both rules wait for
 * several accounts to be on, so until then a one-account workflow takes any active account, as it always did.
 * Removing the last post leaves the plan empty: approving it is refused ("No posts are left to approve") and the person
 * cancels instead, as when a gate's posts were cancelled some other way. An idea left with no post but cancelled ones
 * goes back to what it was, shortlisted or new, at once (reopenIdeas), as a cancel would do.
 * ponytail: null on a channel whose target has draftOnly false (started by a role that couldn't read connections) is
 * bound to no account, so auto-publish still takes the brand's first active one (automations.autoPublish). A changed
 * account isn't counted against the schedule's posts per destination (the Planner's cap, applied when it planned).
 */
export async function editPlannedPost(scope: Scope, workflowId: string, edit: PlanPostEdit): Promise<WorkflowView> {
  await withWorkflowLock(workflowId, async (tx) => {
    const wf = await tx.contentWorkflow.findFirst({ where: { id: workflowId, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { status: true, input: true } });
    if (!wf) throw new WorkflowError("Workflow not found", 404);
    if (wf.status !== "REVIEW_PLAN") throw new WorkflowError(wf.status === "CANCELLED" ? "This workflow was cancelled" : "The plan can only be changed while it waits for your review", 409);
    const post = await tx.contentItem.findFirst({ where: { id: edit.postId, workflowId, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { channel: true, status: true, connectionId: true, opportunityId: true, title: true } });
    if (!post) throw new WorkflowError("That post isn't in this plan", 404);
    if (edit.action === "remove-post" && post.status === "CANCELLED") return;
    if (post.status !== "PLANNED") throw new WorkflowError("That post is no longer in the plan", 409);

    const data: Prisma.ContentItemUpdateManyMutationInput = {};
    if (edit.action === "remove-post") data.status = "CANCELLED";
    else {
      if (edit.productIds === undefined && edit.connectionId === undefined) throw new WorkflowError("Nothing to change", 422);
      if (edit.productIds) {
        const input = wf.input as WorkflowInput;
        if (input.productMode === "none" && edit.productIds.length) throw new WorkflowError("This workflow makes brand posts: no products", 422);
        const stored = await storedProductIds(scope, edit.productIds, tx);
        if (input.productMode === "manual" && stored.some((p) => !input.productIds.includes(p))) throw new WorkflowError("Only this workflow's chosen products can be used", 422);
        // A manual workflow's posts are product posts (the Brief writer and Quality treat them so): one with none would
        // be blocked at Quality with no way back to the plan.
        if (input.productMode === "manual" && !stored.length) throw new WorkflowError("Keep at least one of this workflow's products on the post", 422);
        data.productIds = stored.slice(0, MAX_IDEA_PRODUCTS);
      }
      if (edit.connectionId) {
        const provider = CHANNEL_PROVIDER[post.channel];
        const account = provider
          ? await tx.integrationConnection.findFirst({ where: { id: edit.connectionId, workspaceId: scope.workspaceId, brandId: scope.brandId, provider }, select: { status: true } })
          : null;
        if (!account) throw new WorkflowError("That account isn't connected to this brand for this post's channel", 422);
        if (account.status !== "ACTIVE") throw new WorkflowError("That account needs reconnecting: choose another", 422);
      }
      const { targets } = wf.input as WorkflowInput;
      if (edit.connectionId !== undefined && edit.connectionId !== post.connectionId && (multiAccountOn() || severalAccounts(targets))) {
        if (edit.connectionId && !targets.some((t) => t.connectionId === edit.connectionId)) {
          throw new WorkflowError("That account isn't one this workflow was started with: choose one of those", 422);
        }
        const there = await tx.contentItem.findMany({
          where: { id: { not: edit.postId }, workflowId, brandId: scope.brandId, channel: post.channel, status: { not: "CANCELLED" }, opportunityId: post.opportunityId },
          select: { id: true, title: true, connectionId: true },
        });
        // Without an idea, copies are the posts planned with one title; a person may have renamed either since.
        const titles = post.opportunityId ? null : await plannedTitles(tx, [{ id: edit.postId, title: post.title }, ...there]);
        const copies = there.filter((p) => !titles || titles.get(p.id) === titles.get(edit.postId));
        if (copies.some((p) => p.connectionId === edit.connectionId)) {
          throw new WorkflowError(edit.connectionId ? "That account already has its copy of this post" : "This post already has a draft only copy", 422);
        }
        // As at the start (validate): no draft only copy beside an account's copy of one idea on a channel. Only a move
        // between draft only and an account can make that pair, so a workflow started before keeps its other moves.
        if (!post.connectionId !== !edit.connectionId && copies.some((p) => !p.connectionId !== !edit.connectionId)) {
          throw new WorkflowError("Choose accounts or draft only for a channel, not both", 422);
        }
      }
      if (edit.connectionId !== undefined) data.connectionId = edit.connectionId;
    }
    if (edit.action === "remove-post") await lockPlannedIdeas(tx, scope, workflowId); // the idea before its post: deletePost's order
    const { count } = await tx.contentItem.updateMany({ where: { id: edit.postId, workflowId, brandId: scope.brandId, status: "PLANNED" }, data });
    if (!count) throw new WorkflowError("That post is no longer in the plan", 409);
    if (edit.action === "remove-post") await reopenIdeas(tx, scope, workflowId);
  });
  return workflowStatus(scope, workflowId);
}

/** A workflow error, an agent start refusal or an access error as the routes answer it (402s in the paywall shape). */
export function workflowProblem(error: unknown): Response {
  const type = "https://api.brandpilot/errors/content-workflow";
  if (error instanceof WorkflowError || error instanceof AgentStartError) {
    if (error.credits) return Response.json({ type, title: "Workflow could not start", status: 402, detail: error.message, insufficientCredits: true, ...error.credits }, { status: 402 });
    return problemResponse({ type, title: error.status === 404 ? "Workflow not found" : "Workflow could not continue", status: error.status, detail: error.message });
  }
  return fromAccessError(error);
}
