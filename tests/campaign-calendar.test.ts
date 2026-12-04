import { describe, expect, it } from "vitest";
import { nextSlot, takenKey } from "@/server/content/calendar";

describe("nextSlot with a campaign window (until)", () => {
  const from = new Date("2026-11-29T14:00:00Z"); // a Sunday: no channel's cadence day
  const until = new Date("2026-11-29T20:00:00Z");

  it("gives a Sunday 14:00–20:00 window a 14:00 slot on any channel", () => {
    for (const channel of ["INSTAGRAM_POST", "PINTEREST_PIN", "THREADS_POST"] as const) {
      expect(nextSlot(channel, from, new Set(), 30, until)?.toISOString()).toBe("2026-11-29T14:00:00.000Z");
    }
  });

  it("gives no slot at or after until", () => {
    expect(nextSlot("INSTAGRAM_POST", from, new Set(), 30, from)).toBeNull();
    expect(nextSlot("INSTAGRAM_POST", new Date("2026-11-28T08:00:00Z"), new Set(), 30, new Date("2026-11-28T09:00:00Z"))).toBeNull();
  });

  it("gives none when that channel's day is taken", () => {
    const taken = new Set([takenKey("INSTAGRAM_POST", from)]);
    expect(nextSlot("INSTAGRAM_POST", from, taken, 30, until)).toBeNull();
    expect(nextSlot("FACEBOOK_POST", from, taken, 30, until)).not.toBeNull();
  });

  it("uses 09:00 on later days, and the cadence without until", () => {
    const taken = new Set([takenKey("INSTAGRAM_POST", from)]);
    expect(nextSlot("INSTAGRAM_POST", from, taken, 30, new Date("2026-12-01T00:00:00Z"))?.toISOString()).toBe("2026-11-30T09:00:00.000Z");
    expect(nextSlot("INSTAGRAM_POST", from, new Set())?.toISOString()).toBe("2026-12-01T09:00:00.000Z"); // Tuesday
  });
});

describe("nextSlot in the brand's zone", () => {
  it("gives 09:00 brand-local on the brand-local cadence day", () => {
    // Monday 2026-11-30 20:00 UTC is already Tuesday 01:30 in Kolkata: Tuesday is an INSTAGRAM_POST day there.
    const from = new Date("2026-11-30T20:00:00Z");
    expect(nextSlot("INSTAGRAM_POST", from, new Set(), 30, undefined, "Asia/Kolkata")?.toISOString()).toBe("2026-12-01T03:30:00.000Z");
    // In UTC the same instant is Monday: the next Tuesday 09:00 UTC.
    expect(nextSlot("INSTAGRAM_POST", from, new Set())?.toISOString()).toBe("2026-12-01T09:00:00.000Z");
  });

  it("follows the zone's offset across a DST change", () => {
    // Paris: Tuesday 2026-03-24 09:00 is 08:00 UTC (CET); Tuesday 2026-03-31 09:00 is 07:00 UTC (CEST).
    expect(nextSlot("INSTAGRAM_POST", new Date("2026-03-23T12:00:00Z"), new Set(), 30, undefined, "Europe/Paris")?.toISOString()).toBe("2026-03-24T08:00:00.000Z");
    expect(nextSlot("INSTAGRAM_POST", new Date("2026-03-30T12:00:00Z"), new Set(), 30, undefined, "Europe/Paris")?.toISOString()).toBe("2026-03-31T07:00:00.000Z");
  });

  it("keys taken days by the brand-local day", () => {
    const zone = "America/Los_Angeles";
    // A post at Tuesday 2026-12-01 06:00 UTC is Monday 22:00 in Los Angeles: it takes Monday, not Tuesday.
    const taken = new Set([takenKey("INSTAGRAM_POST", new Date("2026-12-01T06:00:00Z"), zone)]);
    expect(taken.has("INSTAGRAM_POST:2026-11-30")).toBe(true);
    expect(nextSlot("INSTAGRAM_POST", new Date("2026-11-30T20:00:00Z"), taken, 30, undefined, zone)?.toISOString()).toBe("2026-12-01T17:00:00.000Z");
  });

  it("keeps a campaign window's later-of 09:00 and from, brand-local", () => {
    const from = new Date("2026-11-29T14:00:00Z"); // Sunday 19:30 in Kolkata
    expect(nextSlot("INSTAGRAM_POST", from, new Set(), 30, new Date("2026-11-29T16:00:00Z"), "Asia/Kolkata")?.toISOString()).toBe("2026-11-29T14:00:00.000Z");
  });
});

describe("nextSlot with the brand's preferred posting days and time", () => {
  const prefs = { days: [0], time: "18:30" }; // Sundays at 18:30
  it("dates on the preferred days at the preferred brand-local time, whatever the channel's usual days", () => {
    // 2026-12-01 is a Tuesday: the next Sunday is 2026-12-06; 18:30 in Paris (UTC+1) is 17:30 UTC.
    expect(nextSlot("INSTAGRAM_POST", new Date("2026-12-01T00:00:00Z"), new Set(), 30, undefined, "Europe/Paris", prefs)?.toISOString()).toBe("2026-12-06T17:30:00.000Z");
    expect(nextSlot("PINTEREST_PIN", new Date("2026-12-01T00:00:00Z"), new Set(), 30, undefined, "UTC", prefs)?.toISOString()).toBe("2026-12-06T18:30:00.000Z");
  });
  it("still skips a taken day and leaves a never-dated channel undated", () => {
    const taken = new Set([takenKey("INSTAGRAM_POST", new Date("2026-12-06T12:00:00Z"))]);
    expect(nextSlot("INSTAGRAM_POST", new Date("2026-12-01T00:00:00Z"), taken, 30, undefined, "UTC", prefs)?.toISOString()).toBe("2026-12-13T18:30:00.000Z");
    expect(nextSlot("YOUTUBE_VIDEO", new Date("2026-12-01T00:00:00Z"), new Set(), 30, undefined, "UTC", prefs)).toBeNull();
  });
  it("uses the preferred day and time in a campaign window, and any day at the preferred time when none falls in it", () => {
    expect(nextSlot("INSTAGRAM_POST", new Date("2026-12-01T00:00:00Z"), new Set(), 30, new Date("2026-12-10T00:00:00Z"), "UTC", prefs)?.toISOString()).toBe("2026-12-06T18:30:00.000Z");
    expect(nextSlot("INSTAGRAM_POST", new Date("2026-12-01T00:00:00Z"), new Set(), 30, new Date("2026-12-04T00:00:00Z"), "UTC", prefs)?.toISOString()).toBe("2026-12-01T18:30:00.000Z");
  });
});

describe("nextSlot with a preferred time in a clock change's gap", () => {
  it("skips the day the time doesn't exist instead of failing the plan", () => {
    // Paris springs forward on Sunday 2027-03-28: 02:30 doesn't exist that day; the next Sunday has it.
    const prefs = { days: [0], time: "02:30" };
    expect(nextSlot("INSTAGRAM_POST", new Date("2027-03-25T00:00:00Z"), new Set(), 30, undefined, "Europe/Paris", prefs)?.toISOString()).toBe("2027-04-04T00:30:00.000Z");
  });
});

describe("nextSlot in a campaign window with the brand's preferred days and time", () => {
  const prefs = { days: [2, 4], time: "18:30" }; // Tuesday and Thursday 18:30

  it("a 10-day campaign from a Sunday takes the first preferred day at the preferred time", () => {
    const from = new Date("2026-11-29T10:00:00Z"); // Sunday
    const until = new Date("2026-12-09T10:00:00Z");
    const taken = new Set<string>();
    expect(nextSlot("INSTAGRAM_POST", from, taken, 30, until, "UTC", prefs)?.toISOString()).toBe("2026-12-01T18:30:00.000Z"); // Tuesday
    expect(nextSlot("INSTAGRAM_POST", from, taken, 30, until, "UTC", prefs)?.toISOString()).toBe("2026-12-03T18:30:00.000Z"); // Thursday
    expect(nextSlot("INSTAGRAM_POST", from, taken, 30, until, "UTC", prefs)?.toISOString()).toBe("2026-12-08T18:30:00.000Z"); // next Tuesday
  });

  it("in the brand's zone", () => {
    // Tuesday 18:30 in Kolkata is 13:00 UTC.
    const from = new Date("2026-11-29T10:00:00Z");
    expect(nextSlot("INSTAGRAM_POST", from, new Set(), 30, new Date("2026-12-09T10:00:00Z"), "Asia/Kolkata", prefs)?.toISOString()).toBe("2026-12-01T13:00:00.000Z");
  });

  it("skips a preferred day whose time is already past from", () => {
    const from = new Date("2026-12-01T19:00:00Z"); // Tuesday, after 18:30
    expect(nextSlot("INSTAGRAM_POST", from, new Set(), 30, new Date("2026-12-09T00:00:00Z"), "UTC", prefs)?.toISOString()).toBe("2026-12-03T18:30:00.000Z");
  });

  it("falls back to any weekday at the preferred time when no preferred day is in the window", () => {
    const from = new Date("2026-11-28T10:00:00Z"); // Saturday; window ends Monday night
    expect(nextSlot("INSTAGRAM_POST", from, new Set(), 30, new Date("2026-11-30T23:00:00Z"), "UTC", prefs)?.toISOString()).toBe("2026-11-28T18:30:00.000Z");
    // and from, when that's later than the preferred time
    const late = new Date("2026-11-28T20:00:00Z");
    expect(nextSlot("INSTAGRAM_POST", late, new Set(), 30, new Date("2026-11-28T23:00:00Z"), "UTC", prefs)?.toISOString()).toBe("2026-11-28T20:00:00.000Z");
  });

  it("skips a preferred day whose time falls in a DST gap", () => {
    // Paris springs forward on Sunday 2026-03-29: 02:30 does not exist that day.
    const p = { days: [0, 2], time: "02:30" };
    const from = new Date("2026-03-28T12:00:00Z");
    expect(nextSlot("INSTAGRAM_POST", from, new Set(), 30, new Date("2026-04-05T00:00:00Z"), "Europe/Paris", p)?.toISOString()).toBe("2026-03-31T00:30:00.000Z");
  });
});

describe("nextSlot over a campaign window longer than the horizon", () => {
  it("searches the whole window for a preferred day, not only 30 days", () => {
    const prefs = { days: [3], time: "10:00" }; // Wednesdays
    const from = new Date("2026-12-01T12:00:00Z");
    const taken = new Set<string>();
    // Take every Wednesday in the first 30 days: the next preferred one is past the 30-day horizon but in the window.
    for (const d of ["2026-12-02", "2026-12-09", "2026-12-16", "2026-12-23", "2026-12-30"]) taken.add(`INSTAGRAM_POST:${d}`);
    expect(nextSlot("INSTAGRAM_POST", from, taken, 30, new Date("2027-02-01T00:00:00Z"), "UTC", prefs)?.toISOString()).toBe("2027-01-06T10:00:00.000Z");
  });
  it("falls back to any day when every preferred day in the window is taken", () => {
    const prefs = { days: [3], time: "10:00" };
    const taken = new Set(["INSTAGRAM_POST:2026-12-02"]);
    expect(nextSlot("INSTAGRAM_POST", new Date("2026-12-01T12:00:00Z"), taken, 30, new Date("2026-12-05T00:00:00Z"), "UTC", prefs)?.toISOString()).toBe("2026-12-01T12:00:00.000Z");
  });
});
