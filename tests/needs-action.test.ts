import { describe, expect, it } from "vitest";
import { isOverdue, OVERDUE_STATUSES } from "@/shared";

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

  it("leaves out scheduled (a late publish is a publishing issue), blocked (counted as blocked), published and undated posts", () => {
    for (const status of ["SCHEDULED", "BLOCKED", "PUBLISHED", "REVIEWED", "CANCELLED", "REJECTED"]) expect(isOverdue({ status, scheduledFor: at(-600) }, now)).toBe(false);
    expect(isOverdue({ status: "APPROVED", scheduledFor: null }, now)).toBe(false);
  });

  it("counts a by-hand story whose time passed", () => {
    expect(isOverdue({ status: "SCHEDULED", scheduledFor: at(-5), byHand: true }, now)).toBe(true);
  });
});
