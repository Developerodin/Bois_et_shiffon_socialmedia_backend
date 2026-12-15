import type { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { IDEA_STATUSES } from "@/shared";

/**
 * A content workflow's hold on the ideas Scout found for it (Opportunity.workflowId). Its own module importing only the
 * database, so the ideas route can read it without pulling in the workflow and publishing modules (an import cycle
 * there breaks the build).
 */

type Scope = { workspaceId: string; brandId: string };

/**
 * Ideas still in their window at `now` (no validUntil, or one still to come). Planning and choosing ideas AND this onto
 * IDEA_PLANNABLE, as the lists do: an idea past its window is History even before the sweep marks it EXPIRED.
 */
export const liveIdea = (now: Date): Prisma.OpportunityWhereInput => ({ OR: [{ validUntil: null }, { validUntil: { gt: now } }] });

/**
 * The brand's planning lock: a Planner run holds it alone from its first read to its last write (planner.ts), and a
 * person planning an idea by hand shares it (server/services/idea-plan.ts).
 */
export const plannerLockKey = (brandId: string) => `planner:${brandId}`;

/** The workflows (of one brand, or all: the idea sweep) that hold their ideas now. `db`: the caller's transaction. */
export async function heldWorkflowIds(scope: Scope | null, db: Pick<typeof prisma, "contentWorkflow"> = prisma): Promise<string[]> {
  const rows = await db.contentWorkflow.findMany({ where: { ...(scope ? { workspaceId: scope.workspaceId, brandId: scope.brandId } : {}), status: { in: [...HOLDS_IDEAS] } }, select: { id: true } });
  return rows.map((w) => w.id);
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
 * The filter for ideas no workflow holds (ideasInWorkflow's sense): naming no workflow, or one past its ideas. A plain
 * Planner run plans only these, so it never takes an idea waiting for its person's review in a workflow.
 */
export async function notHeldIdeas(scope: Scope) {
  const holding = await prisma.contentWorkflow.findMany({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, status: { in: [...HOLDS_IDEAS] } },
    select: { id: true },
  });
  return { OR: [{ workflowId: null }, { workflowId: { notIn: holding.map((w) => w.id) } }] };
}

/**
 * A workflow's ideas still to plan go back to the brand's list, all but `keep`: the ones its approval left out, the
 * kept ones its Planner left unplanned, or all of them once it is cancelled.
 */
export const releaseIdeas = (db: Pick<typeof prisma, "opportunity">, scope: Scope, workflowId: string, keep: string[] = []) =>
  db.opportunity.updateMany({ where: { workflowId, brandId: scope.brandId, status: { in: ["NEW", "SHORTLISTED"] }, ...(keep.length ? { id: { notIn: keep } } : {}) }, data: { workflowId: null } });

/**
 * Holds the ideas a workflow planned, before reopenIdeas in the same transaction: a person planning one of them by hand
 * (idea-plan.ts) finishes first, and reopenIdeas, a later statement, then sees their post. In id order, as the sweep.
 */
export const lockPlannedIdeas = (db: Pick<typeof prisma, "$executeRaw">, scope: Scope, workflowId: string) =>
  db.$executeRaw`
    SELECT o.id FROM "Opportunity" o WHERE o."workspaceId" = ${scope.workspaceId} AND o."brandId" = ${scope.brandId}
      AND EXISTS (SELECT 1 FROM "ContentItem" i WHERE i."opportunityId" = o.id AND i."workflowId" = ${workflowId} AND i."brandId" = o."brandId")
    ORDER BY o.id FOR UPDATE`;

/** The audit actions an idea's status moves are recorded under (idea-lifecycle.ts), all but its planning. */
const MOVES = IDEA_STATUSES.filter((s) => s !== "PLANNED").map((s) => `opportunity.${s.toLowerCase()}`);

/**
 * Once a workflow is cancelled (after its unwritten posts were): the ideas it planned that have no post left but
 * cancelled ones go back to what they were, free of any workflow: SHORTLISTED when the last move recorded before the
 * planning is a person's shortlist, else NEW (one picked in the workflow, or with nothing recorded), so nothing is
 * shortlisted that nobody shortlisted. An idea with a post still going (a draft or beyond, or one planned elsewhere)
 * stays PLANNED. A "brief" start's posts left the workflow on cancel, so it finds none of its own and changes nothing.
 * The Planner's own move isn't audited and needn't be: every move to or from the shortlist is, by whoever made it.
 */
export const reopenIdeas = (db: Pick<typeof prisma, "$executeRaw">, scope: Scope, workflowId: string) =>
  db.$executeRaw`
    UPDATE "Opportunity" AS o SET "workflowId" = NULL, "updatedAt" = CURRENT_TIMESTAMP, status = CASE WHEN (
      SELECT e.action = 'opportunity.shortlisted' AND e."actorUserId" IS NOT NULL FROM "AuditEvent" e
      WHERE e."entityType" = 'Opportunity' AND e."entityId" = o.id AND e."workspaceId" = o."workspaceId" AND e."brandId" = o."brandId" AND e.action = ANY(${MOVES}::text[])
      ORDER BY e."createdAt" DESC, e.id DESC LIMIT 1
    ) THEN 'SHORTLISTED' ELSE 'NEW' END::"OpportunityStatus"
    WHERE o."workspaceId" = ${scope.workspaceId} AND o."brandId" = ${scope.brandId} AND o.status = 'PLANNED'
      AND EXISTS (SELECT 1 FROM "ContentItem" i WHERE i."opportunityId" = o.id AND i."workflowId" = ${workflowId} AND i."brandId" = o."brandId")
      AND NOT EXISTS (SELECT 1 FROM "ContentItem" i WHERE i."opportunityId" = o.id AND i.status <> 'CANCELLED')`;
