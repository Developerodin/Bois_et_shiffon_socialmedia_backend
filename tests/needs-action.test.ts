import { describe, expect, it } from "vitest";
import { isBlocked, isOverdue, OVERDUE_STATUSES, SCHEDULED_GRACE_MS } from "@/shared";

describe("isBlocked: a post that needs fixing", () => {
  const checked = (status: string, checkOptional?: boolean) => isBlocked({ status, publishIssue: null, latest: { check: { overall: "BLOCKER" }, checkOptional } });
  it("a blocking check counts on an agent's draft at review only", () => {
    expect(checked("DRAFT_REVIEW")).toBe(true);
    for (const status of ["AWAITING_APPROVAL", "APPROVED", "SCHEDULED", "REJECTED"]) expect(checked(status), status).toBe(false);
    expect(checked("DRAFT_REVIEW", true)).toBe(false);
  });
  it("a failed publish and a blocked story still count", () => {
    expect(isBlocked({ status: "APPROVED", latest: null, publishIssue: "FAILED" })).toBe(true);
    expect(isBlocked({ status: "BLOCKED", latest: null, publishIssue: null })).toBe(true);
  });
});

describe("isOverdue: the one overdue rule (Overview, calendar filter, Today, chat)", () => {
  const now = new Date("2026-12-04T09:00:00Z");
  const at = (min: number) => new Date(now.getTime() + min * 60_000).toISOString();

  it("is a passed date on a post still to write, awaiting approval or approved, from the first minute", () => {
    for (const status of ["PLANNED", "BRIEF_READY", "DRAFT_REVIEW", "AWAITING_APPROVAL", "APPROVED"]) {
      expect(isOverdue({ status, scheduledFor: at(-1) }, now)).toBe(true);
      expect(isOverdue({ status, scheduledFor: at(0) }, now)).toBe(false);
    }
    expect([...OVERDUE_STATUSES]).toEqual(["PLANNED", "BRIEF_READY", "DRAFT_REVIEW", "AWAITING_APPROVAL", "APPROVED"]);
  });

  it("leaves out blocked (counted as blocked), published and undated posts", () => {
    for (const status of ["BLOCKED", "PUBLISHED", "REVIEWED", "CANCELLED", "REJECTED"]) expect(isOverdue({ status, scheduledFor: at(-600) }, now)).toBe(false);
    expect(isOverdue({ status: "APPROVED", scheduledFor: null }, now)).toBe(false);
  });

  it("counts a scheduled post only once it is more than 15 minutes late (its publish job never ran)", () => {
    expect(SCHEDULED_GRACE_MS).toBe(15 * 60_000);
    expect(isOverdue({ status: "SCHEDULED", scheduledFor: at(-1) }, now)).toBe(false);
    expect(isOverdue({ status: "SCHEDULED", scheduledFor: at(-15) }, now)).toBe(false);
    expect(isOverdue({ status: "SCHEDULED", scheduledFor: at(-16) }, now)).toBe(true);
    expect(isOverdue({ status: "SCHEDULED", scheduledFor: at(-600) }, now)).toBe(true);
    expect(isOverdue({ status: "SCHEDULED", scheduledFor: at(5) }, now)).toBe(false);
  });

  it("counts a by-hand story whose time passed while it is still open, as the chat's overdueCount does", () => {
    for (const status of ["APPROVED", "SCHEDULED", "BLOCKED"]) expect(isOverdue({ status, scheduledFor: at(-5 * 60), byHand: true }, now)).toBe(true);
    for (const status of ["PUBLISHED", "REVIEWED", "REJECTED", "CANCELLED"]) expect(isOverdue({ status, scheduledFor: at(-5 * 60), byHand: true }, now)).toBe(false);
  });
});
