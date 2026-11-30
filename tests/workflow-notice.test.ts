import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/db/prisma", () => ({ prisma: {} }));
import { workflowNotice } from "@/server/notifications/workflow";
import type { WorkflowStageView, WorkflowStatus } from "@/shared";

const stages = (over: Partial<Record<WorkflowStageView["stage"], WorkflowStageView["state"]>> = {}): WorkflowStageView[] =>
  (["scout", "planner", "brief", "creator", "quality"] as const).map((stage) => ({ stage, state: over[stage] ?? "completed", runId: null }));
const view = (status: WorkflowStatus, over?: Parameters<typeof stages>[0]) => ({ status, stages: stages(over) });

describe("which notice a workflow's state calls for", () => {
  it("nothing while a stage is queued or running, whatever the status says", () => {
    expect(workflowNotice(view("REVIEW_PLAN", { brief: "queued" }), 0)).toBeNull();
    expect(workflowNotice(view("RUNNING", { quality: "running" }), 0)).toBeNull();
    expect(workflowNotice(view("NEEDS_ATTENTION", { creator: "running", quality: "failed" }), 3)).toBeNull();
  });

  it("each gate, and the drafts when it is done", () => {
    expect(workflowNotice(view("REVIEW_IDEAS"), 0)).toEqual({ event: "ideas" });
    expect(workflowNotice(view("REVIEW_PLAN"), 0)).toEqual({ event: "plan" });
    expect(workflowNotice(view("REVIEW_BRIEFS"), 0)).toEqual({ event: "briefs" });
    expect(workflowNotice(view("DONE", { quality: "nothing-to-do" }), 0)).toEqual({ event: "drafts" });
  });

  it("stopped short: a failed stage first (also the Creator, which reads Needs attention), then blocked drafts, then the rest", () => {
    expect(workflowNotice(view("FAILED", { planner: "failed", brief: "idle", creator: "idle", quality: "idle" }), 0)).toEqual({ event: "failed", stage: "planner" });
    expect(workflowNotice(view("NEEDS_ATTENTION", { creator: "failed" }), 2)).toEqual({ event: "failed", stage: "creator" });
    expect(workflowNotice(view("NEEDS_ATTENTION"), 2)).toEqual({ event: "blocked" });
    expect(workflowNotice(view("NEEDS_ATTENTION", { planner: "nothing-to-do" }), 0)).toEqual({ event: "attention" });
  });

  it("nothing for a cancel (told once by the cancel), a start or a draft", () => {
    for (const s of ["CANCELLED", "SCOUTING", "PLANNING", "RUNNING", "DRAFT"] as const) expect(workflowNotice(view(s), 0), s).toBeNull();
  });
});
