import { describe, expect, it } from "vitest";
import { snoozeEnd, validUntilFor } from "@/server/content/idea-lifecycle";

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
  });

  it("ends validUntil at the brand's next midnight", () => {
    expect(validUntilFor("2026-12-05", "Asia/Kolkata")).toEqual(new Date("2026-12-05T18:30:00Z"));
    expect(validUntilFor("2026-12-31", "UTC")).toEqual(new Date("2027-01-01T00:00:00Z"));
  });
});
