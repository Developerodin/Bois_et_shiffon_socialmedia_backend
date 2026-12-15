import type { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";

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
 * Once a workflow is cancelled (after its unwritten posts were): the ideas it planned that have no post left but
 * cancelled ones go back to the shortlist, free of any workflow, so "Use ideas you have" offers them again. An idea with
 * a post still going (a draft or beyond, or one planned elsewhere) stays PLANNED. A "brief" start's posts left the
 * workflow on cancel, so it finds none of its own and changes nothing.
 */
export const reopenIdeas = (db: Pick<typeof prisma, "opportunity">, scope: Scope, workflowId: string) =>
  db.opportunity.updateMany({
    where: {
      workspaceId: scope.workspaceId, brandId: scope.brandId, status: "PLANNED",
      AND: [{ items: { some: { workflowId, brandId: scope.brandId } } }, { items: { none: { status: { not: "CANCELLED" } } } }],
    },
    data: { status: "SHORTLISTED", workflowId: null },
  });
