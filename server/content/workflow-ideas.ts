import { prisma } from "@/server/db/prisma";

/**
 * A content workflow's hold on the ideas Scout found for it (Opportunity.workflowId). Its own module importing only the
 * database, so the ideas route can read it without pulling in the workflow and publishing modules (an import cycle
 * there breaks the build).
 */

type Scope = { workspaceId: string; brandId: string };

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
