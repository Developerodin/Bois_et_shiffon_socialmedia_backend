import { describe, expect, it } from "vitest";
import { IdeaAction, snoozeEnd, validUntilFor } from "@/server/content/idea-lifecycle";
import { IDEA_ACTION_FROM, IDEA_ACTIONS, IDEA_REASON_MAX, ideaActionAllowed, ideaPlannable } from "@/shared";

/** Snooze ends and validUntil follow the brand's day, not UTC's. */
describe("idea lifecycle times in the brand zone", () => {
  // 20:00 UTC on 4 Dec is already 01:30 on 5 Dec in Kolkata.
  const now = new Date("2026-12-04T20:00:00Z");

  it("snoozes to 09:00 brand time on the brand's tomorrow and next week", () => {
    expect(snoozeEnd("tomorrow", now, "Asia/Kolkata")).toEqual(new Date("2026-12-06T03:30:00Z")); // 6 Dec 09:00 IST
    expect(snoozeEnd("next_week", now, "Asia/Kolkata")).toEqual(new Date("2026-12-12T03:30:00Z"));
    expect(snoozeEnd("tomorrow", now, "UTC")).toEqual(new Date("2026-12-05T09:00:00Z"));
  });

  it("refuses today (brand-local), malformed and too-far dates", () => {
    expect(snoozeEnd("2026-12-05", now, "Asia/Kolkata")).toBe("until: a day after today");
    expect(snoozeEnd("2026-02-30", now, "UTC")).toBe("until: not a date");
    expect(snoozeEnd("2027-12-01", now, "UTC")).toMatch(/at most/);
    expect(snoozeEnd("constructor", now, "UTC")).toBe("until: not a date");
  });

  it("ends validUntil at the brand's next midnight", () => {
    expect(validUntilFor("2026-12-05", "Asia/Kolkata")).toEqual(new Date("2026-12-05T18:30:00Z"));
    expect(validUntilFor("2026-12-31", "UTC")).toEqual(new Date("2027-01-01T00:00:00Z"));
  });
});

describe("idea action rules (shared with the web)", () => {
  const now = new Date("2026-12-04T12:00:00Z");
  it("never moves a planned idea, nor one a running workflow holds", () => {
    for (const a of IDEA_ACTIONS) {
      expect(ideaActionAllowed({ status: "PLANNED", validUntil: null }, a, now), a).toBe(false);
      expect(IDEA_ACTION_FROM[a]).not.toContain("PLANNED");
    }
    expect(ideaActionAllowed({ status: "NEW", validUntil: null, inWorkflow: true }, "dismiss", now)).toBe(false);
    expect(ideaActionAllowed({ status: "NEW", validUntil: null }, "dismiss", now)).toBe(true);
  });

  it("refuses a revive past the window, from a Date or the web's ISO string; dismiss and archive still go", () => {
    for (const validUntil of [new Date("2026-12-04T11:59:59Z"), "2026-12-04T11:59:59.000Z"]) {
      for (const a of ["shortlist", "restore", "snooze"] as const) expect(ideaActionAllowed({ status: "SNOOZED", validUntil }, a, now), a).toBe(false);
      expect(ideaActionAllowed({ status: "SNOOZED", validUntil }, "archive", now)).toBe(true);
    }
    expect(ideaActionAllowed({ status: "NEW", validUntil: "2026-12-05T00:00:00.000Z" }, "shortlist", now)).toBe(true);
  });

  it("plans only a new or shortlisted idea no workflow holds, while its window is open", () => {
    expect(ideaPlannable({ status: "NEW", validUntil: null }, now)).toBe(true);
    expect(ideaPlannable({ status: "SHORTLISTED", validUntil: "2026-12-04T12:00:01.000Z" }, now)).toBe(true);
    expect(ideaPlannable({ status: "SHORTLISTED", validUntil: new Date("2026-12-04T12:00:00Z") }, now)).toBe(false); // closes at validUntil
    expect(ideaPlannable({ status: "NEW", validUntil: null, inWorkflow: true }, now)).toBe(false);
    for (const status of ["SNOOZED", "NEEDS_REFRESH", "PLANNED", "DISMISSED", "EXPIRED", "ARCHIVED"] as const) expect(ideaPlannable({ status, validUntil: null }, now), status).toBe(false);
  });

  it("puts a reason on one line: control, format and separator characters become a space", () => {
    const parsed = IdeaAction.parse({ action: "dismiss", reason: " Off\u2028brand\u200b\u202efor\nus\u0007 " });
    expect(parsed).toMatchObject({ reason: "Off brand for us" });
    expect(IdeaAction.safeParse({ action: "dismiss", reason: "x".repeat(IDEA_REASON_MAX + 1) }).success).toBe(false);
  });

  it("takes an expected status, and refuses an unknown one", () => {
    expect(IdeaAction.parse({ action: "restore", expect: "DISMISSED" })).toEqual({ action: "restore", expect: "DISMISSED" });
    expect(IdeaAction.safeParse({ action: "restore", expect: "GONE" }).success).toBe(false);
  });
});
