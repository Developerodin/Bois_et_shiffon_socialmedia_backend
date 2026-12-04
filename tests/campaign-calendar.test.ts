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
  it("uses the preferred time in a campaign window", () => {
    expect(nextSlot("INSTAGRAM_POST", new Date("2026-12-01T00:00:00Z"), new Set(), 30, new Date("2026-12-10T00:00:00Z"), "UTC", prefs)?.toISOString()).toBe("2026-12-01T18:30:00.000Z");
  });
});

describe("nextSlot with a preferred time in a clock change's gap", () => {
  it("skips the day the time doesn't exist instead of failing the plan", () => {
    // Paris springs forward on Sunday 2027-03-28: 02:30 doesn't exist that day; the next Sunday has it.
    const prefs = { days: [0], time: "02:30" };
    expect(nextSlot("INSTAGRAM_POST", new Date("2027-03-25T00:00:00Z"), new Set(), 30, undefined, "Europe/Paris", prefs)?.toISOString()).toBe("2027-04-04T00:30:00.000Z");
  });
});
