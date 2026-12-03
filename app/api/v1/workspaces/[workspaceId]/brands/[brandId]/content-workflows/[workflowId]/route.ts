import { problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { paidStart } from "@/server/api/client";
import { approveStage, cancelWorkflow, editPlannedPost, PatchWorkflowBody, retryIsPaid, retryStage, workflowProblem, workflowReview, workflowStatus } from "@/server/content/workflow";
import { kickIfDue, kickRunner } from "@/server/jobs/runner";
import { PlanRequiredError, requirePlan } from "@/server/services/subscriptions";

export const maxDuration = 300;

type Params = BrandRouteParams & { workflowId: string };

/**
 * One workflow: its status, each stage's latest run and its posts per status. Polled while it runs. At a gate it also
 * carries what the gate asks to approve (`review`: ideas or posts, and their products): what the ideas, posts and
 * products routes show, all on brand.read, which every brand route requires (brandAccess).
 */
export async function GET(request: Request, context: { params: Promise<Params> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "agents.read");
    if (scope instanceof Response) return scope;
    const { workflowId } = await context.params;
    const workflow = await workflowStatus(scope, workflowId);
    // Polled while it waits: start the queue if it stalled (as the runs route does).
    if (workflow.stages.some((s) => s.state === "queued" || s.state === "running")) await kickIfDue().catch(() => {});
    const review = await workflowReview(scope, workflow);
    return Response.json({ workflow: review ? { ...workflow, review } : workflow });
  } catch (error) {
    return workflowProblem(error);
  }
}

/**
 * { action: "cancel" }: its posts not yet written are cancelled and its stages stop chaining.
 * { action: "approve", stage: "plan" | "briefs" }: one approval of the plan or the briefs starts the next agent (200
 *   repeated on a double click, nothing started twice).
 * { action: "approve", stage: "ideas", ideas: [{ id, productIds? }] }: the ideas kept (and their products) start the
 *   Planner, paid like a Planner run (plan required).
 * { action: "remove-post" | "change-post", postId, ... }: edits one planned post while the plan waits for review
 *   (REVIEW_PLAN only, 409 otherwise; editPlannedPost). Free: nothing is started.
 * { action: "retry", stage }: restarts that stage (never past a review gate). Retrying Scout or the Planner is paid again,
 *   and so is a "brief" start's Brief writer until one of its runs succeeded (retryIsPaid).
 */
export async function PATCH(request: Request, context: { params: Promise<Params> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "agents.run");
    if (scope instanceof Response) return scope;
    const { workflowId } = await context.params;
    const parsed = PatchWorkflowBody.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return problemResponse({ type: "https://api.brandpilot/errors/content-workflow", title: "Invalid request", status: 422, detail: parsed.error.message });
    const body = parsed.data;
    if (body.action === "cancel") return Response.json({ workflow: await cancelWorkflow(scope, workflowId, scope.userId) });
    if (body.action === "remove-post" || body.action === "change-post") return Response.json({ workflow: await editPlannedPost(scope, workflowId, body) });
    if (body.action === "approve") {
      const approve = async (beforePaid?: () => Promise<void>) => {
        const { workflow, runId, repeated } = await approveStage(scope, scope.userId, workflowId, body.stage, "ideas" in body ? body.ideas : undefined, beforePaid);
        if (!repeated) kickRunner();
        return Response.json({ workflow, runId, repeated }, { status: repeated ? 200 : 202 });
      };
      if (body.stage !== "ideas") return await approve();
      // Approving the ideas starts the Planner: paid, so it needs a plan, as starting one does; checked once the
      // approval is known not to be a repeat (a double click after the plan lapsed still gets its answer).
      return paidStart(request, { feature: "content-workflow:ideas", workspaceId: scope.workspaceId, refId: workflowId }, async () => {
        try {
          return await approve(() => requirePlan(scope.workspaceId));
        } catch (e) {
          if (e instanceof PlanRequiredError) return Response.json({ planRequired: true, title: e.message }, { status: 402 });
          throw e;
        }
      }, workflowProblem);
    }
    const retry = async () => {
      const { workflow, runId } = await retryStage(scope, scope.userId, workflowId, body.stage);
      kickRunner();
      return Response.json({ workflow, runId }, { status: 202 });
    };
    // Scout, the Planner and a "brief" start's Brief writer not yet done are paid: a plan is required, as starting them is.
    if (!(await retryIsPaid(scope, workflowId, body.stage))) return await retry();
    return paidStart(request, { feature: `content-workflow:${body.stage}`, workspaceId: scope.workspaceId, refId: workflowId }, async () => {
      try {
        await requirePlan(scope.workspaceId);
      } catch (e) {
        if (e instanceof PlanRequiredError) return Response.json({ planRequired: true, title: e.message }, { status: 402 });
        throw e;
      }
      return retry();
    }, workflowProblem);
  } catch (error) {
    return workflowProblem(error);
  }
}
