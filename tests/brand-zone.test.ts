import { describe, expect, it } from "vitest";
import { canonicalZone, resolveBrandZone, zonedText } from "@/server/brand-zone";
import { RENAMED_ZONES } from "@/shared";

describe("resolveBrandZone", () => {
  it("is the brand's zone when set and known, else UTC flagged unset", () => {
    expect(resolveBrandZone("Asia/Kolkata")).toEqual({ timeZone: "Asia/Kolkata", timeZoneSet: true });
    expect(resolveBrandZone(null)).toEqual({ timeZone: "UTC", timeZoneSet: false });
    expect(resolveBrandZone(undefined)).toEqual({ timeZone: "UTC", timeZoneSet: false });
    expect(resolveBrandZone("Mars/Olympus")).toEqual({ timeZone: "UTC", timeZoneSet: false });
  });

  it("reads a zone saved by an older name or in another case by today's name", () => {
    expect(resolveBrandZone("Asia/Calcutta")).toEqual({ timeZone: "Asia/Kolkata", timeZoneSet: true });
    expect(resolveBrandZone("europe/kiev")).toEqual({ timeZone: "Europe/Kyiv", timeZoneSet: true });
  });

  it("treats a stored offset as not set: Postgres would read '+05:30' with the sign reversed", () => {
    expect(resolveBrandZone("+05:30")).toEqual({ timeZone: "UTC", timeZoneSet: false });
    expect(resolveBrandZone("Etc/GMT+5")).toEqual({ timeZone: "UTC", timeZoneSet: false });
  });
});

describe("canonicalZone", () => {
  it("is the canonical spelling of an IANA region name, whatever its case or alias, by today's name", () => {
    expect(canonicalZone("Europe/Paris")).toBe("Europe/Paris");
    expect(canonicalZone("europe/paris")).toBe("Europe/Paris");
    expect(canonicalZone("AMERICA/NEW_YORK")).toBe("America/New_York");
    expect(canonicalZone("US/Eastern")).toBe("America/New_York");
    for (const z of ["Asia/Kolkata", "Asia/Calcutta", "asia/calcutta"]) expect(canonicalZone(z)).toBe("Asia/Kolkata");
    for (const z of ["Europe/Kyiv", "Europe/Kiev", "Europe/Uzhgorod"]) expect(canonicalZone(z)).toBe("Europe/Kyiv");
    expect(canonicalZone("Asia/Saigon")).toBe("Asia/Ho_Chi_Minh");
    expect(canonicalZone("America/Godthab")).toBe("America/Nuuk");
    expect(canonicalZone("America/Buenos_Aires")).toBe("America/Argentina/Buenos_Aires");
  });

  it("never returns an older name this runtime lists", () => {
    const out = new Set(Intl.supportedValuesOf("timeZone").map(canonicalZone));
    for (const old of Object.keys(RENAMED_ZONES)) expect(out.has(old)).toBe(false);
  });

  it("maps each older name to a name Intl takes for the same zone, and to no older name", () => {
    for (const [old, modern] of Object.entries(RENAMED_ZONES)) {
      expect(new Intl.DateTimeFormat("en", { timeZone: modern }).resolvedOptions().timeZone).toBe(old);
      expect(RENAMED_ZONES[modern]).toBeUndefined();
    }
  });

  it("is UTC for UTC and Etc/UTC", () => {
    for (const z of ["UTC", "utc", "Etc/UTC"]) expect(canonicalZone(z)).toBe("UTC");
  });

  it("is null for offsets, Etc/GMT±N and unknown names", () => {
    for (const z of ["+05:30", "-03:00", "+0530", "Etc/GMT+5", "Etc/GMT-14", "Mars/Olympus", "Z", ""]) expect(canonicalZone(z)).toBeNull();
  });
});

describe("zonedText", () => {
  it("is the wall time in the zone, named", () => {
    const at = new Date("2026-12-05T14:30:00Z");
    expect(zonedText(at, "Asia/Kolkata")).toBe("2026-12-05 20:00 Kolkata time");
    expect(zonedText(at, "America/Los_Angeles")).toBe("2026-12-05 06:30 Los Angeles time");
    expect(zonedText(at, "UTC")).toBe("2026-12-05 14:30 UTC");
  });
});
