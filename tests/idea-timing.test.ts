import { describe, expect, it } from "vitest";
import { ideaTiming, opensAgain, timingUpdate } from "@/server/content/idea-timing";

const t = (over: object) => ({ timingKind: "TIMELY", windowStart: null, windowEnd: null, timingWhy: null, ...over });

describe("ideaTiming: Scout's timing, bounded per idea", () => {
  it("a timely window: from the start of its first brand-local day to the end of its last", () => {
    expect(ideaTiming(t({ windowStart: "2026-12-10", windowEnd: "2026-12-24", timingWhy: "Gifts" }), "2026-12-07", "Asia/Kolkata")).toEqual({
      timingKind: "TIMELY",
      windowStartsAt: new Date("2026-12-09T18:30:00Z"),
      windowEndsAt: new Date("2026-12-24T18:30:00Z"),
      validUntil: new Date("2026-12-24T18:30:00Z"),
      timingWhy: "Gifts",
    });
  });

  it("no first day: the window has no start", () => {
    expect(ideaTiming(t({ windowEnd: "2026-12-31" }), "2026-12-07", "UTC")).toMatchObject({ windowStartsAt: null, validUntil: new Date("2027-01-01T00:00:00Z") });
  });

  it("evergreen and unknown keep no dates, whatever the model sent", () => {
    expect(ideaTiming(t({ timingKind: "EVERGREEN", windowEnd: "2026-12-31", timingWhy: "Any time" }), "2026-12-07", "UTC")).toEqual({ timingKind: "EVERGREEN", windowStartsAt: null, windowEndsAt: null, validUntil: null, timingWhy: "Any time" });
    expect(ideaTiming(t({ timingKind: "UNKNOWN", windowEnd: "2026-12-31" }), "2026-12-07", "UTC")).toMatchObject({ timingKind: "UNKNOWN", validUntil: null });
  });

  it.each([
    ["no last day", t({})],
    ["not a day", t({ windowEnd: "24/12/2026" })],
    ["a day that doesn't exist", t({ windowEnd: "2026-02-30" })],
    ["further than a year ahead", t({ windowEnd: "2028-01-01" })],
    ["starting after it ends", t({ windowStart: "2026-12-20", windowEnd: "2026-12-10" })],
    ["an unknown kind", t({ timingKind: "SOON", windowEnd: "2026-12-10" })],
    ["fields missing (an older answer)", {}],
  ])("%s → UNKNOWN, nothing else lost", (_why, raw) => {
    expect(ideaTiming(raw, "2026-12-07", "UTC")).toMatchObject({ timingKind: "UNKNOWN", windowStartsAt: null, windowEndsAt: null, validUntil: null });
  });

  it("a field out of bounds costs only that field", () => {
    expect(ideaTiming(t({ timingKind: "EVERGREEN", windowStart: "", windowEnd: "soon", timingWhy: "Any time" }), "2026-12-07", "UTC")).toMatchObject({ timingKind: "EVERGREEN", timingWhy: "Any time" });
    expect(ideaTiming(t({ windowStart: "early December", windowEnd: "2026-12-31" }), "2026-12-07", "UTC")).toMatchObject({ timingKind: "TIMELY", windowStartsAt: null, validUntil: new Date("2027-01-01T00:00:00Z") });
    expect(ideaTiming(t({ windowEnd: "2026-12-31", timingWhy: 42 }), "2026-12-07", "UTC")).toMatchObject({ timingKind: "TIMELY", timingWhy: null });
  });

  it("the why is one line of at most 300 characters", () => {
    expect(ideaTiming(t({ timingKind: "EVERGREEN", timingWhy: `a\nb\u0007${"x".repeat(400)}` }), "2026-12-07", "UTC").timingWhy).toBe(`a b ${"x".repeat(296)}`);
  });

  it("a window that already ended is kept as given (the idea is past its window)", () => {
    expect(ideaTiming(t({ windowEnd: "2026-11-30" }), "2026-12-07", "UTC")).toMatchObject({ timingKind: "TIMELY", validUntil: new Date("2026-12-01T00:00:00Z") });
  });
});

describe("timingUpdate and opensAgain: a found-again idea's timing", () => {
  const now = new Date("2026-12-07T12:00:00Z");
  const open = ideaTiming(t({ windowEnd: "2026-12-24" }), "2026-12-07", "UTC");
  const evergreen = ideaTiming(t({ timingKind: "EVERGREEN" }), "2026-12-07", "UTC");
  const unknown = ideaTiming({}, "2026-12-07", "UTC");
  const ended = { validUntil: new Date("2026-12-01T00:00:00Z") };

  it("an unknown answer keeps the stored timing", () => {
    expect(timingUpdate({ validUntil: null }, unknown, now)).toEqual({});
    expect(timingUpdate(ended, unknown, now)).toEqual({});
  });

  it("an idea still in its window takes the new timing, evergreen included", () => {
    expect(timingUpdate({ validUntil: new Date("2026-12-20T00:00:00Z") }, evergreen, now)).toEqual(evergreen);
    expect(timingUpdate({ validUntil: null }, open, now)).toEqual(open);
  });

  it("never writes a window that has already closed: an expired idea stays put, a NEEDS_REFRESH one keeps its stored timing", () => {
    const closed = ideaTiming(t({ windowStart: "2026-11-20", windowEnd: "2026-12-06" }), "2026-12-07", "UTC");
    expect(closed.validUntil!.getTime()).toBeLessThanOrEqual(now.getTime());
    expect(timingUpdate({ validUntil: null }, closed, now)).toEqual({}); // NEEDS_REFRESH (evergreen, undated)
    expect(timingUpdate(ended, closed, now)).toEqual({}); // EXPIRED: no revival (opensAgain needs a timing)
    expect(opensAgain(timingUpdate(ended, closed, now), now)).toBe(false);
    expect(timingUpdate({ validUntil: new Date("2026-12-20T00:00:00Z") }, closed, now)).toEqual({}); // an open one isn't closed by it either
  });

  it("an idea past its window takes only a window that is open again", () => {
    expect(timingUpdate(ended, evergreen, now)).toEqual({});
    expect(timingUpdate(ended, ideaTiming(t({ windowEnd: "2026-12-06" }), "2026-12-07", "UTC"), now)).toEqual({});
    expect(timingUpdate(ended, open, now)).toEqual(open);
    expect(opensAgain(open, now)).toBe(true);
    expect(opensAgain(evergreen, now)).toBe(false);
    expect(opensAgain({}, now)).toBe(false);
  });
});
