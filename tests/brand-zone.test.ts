import { describe, expect, it } from "vitest";
import { canonicalZone, resolveBrandZone, zonedText } from "@/server/brand-zone";

describe("resolveBrandZone", () => {
  it("is the brand's zone when set and known, else UTC flagged unset", () => {
    expect(resolveBrandZone("Asia/Kolkata")).toEqual({ timeZone: "Asia/Kolkata", timeZoneSet: true });
    expect(resolveBrandZone(null)).toEqual({ timeZone: "UTC", timeZoneSet: false });
    expect(resolveBrandZone(undefined)).toEqual({ timeZone: "UTC", timeZoneSet: false });
    expect(resolveBrandZone("Mars/Olympus")).toEqual({ timeZone: "UTC", timeZoneSet: false });
  });

  it("treats a stored offset as not set: Postgres would read '+05:30' with the sign reversed", () => {
    expect(resolveBrandZone("+05:30")).toEqual({ timeZone: "UTC", timeZoneSet: false });
    expect(resolveBrandZone("Etc/GMT+5")).toEqual({ timeZone: "UTC", timeZoneSet: false });
  });
});

describe("canonicalZone", () => {
  // The runtime's canonical spelling of an alias (Node 22 and 24 give the older CLDR names, e.g. Asia/Calcutta).
  const canonical = (z: string) => new Intl.DateTimeFormat("en", { timeZone: z }).resolvedOptions().timeZone;

  it("is the canonical spelling of an IANA region name, whatever its case or alias", () => {
    expect(canonicalZone("Europe/Paris")).toBe("Europe/Paris");
    expect(canonicalZone("europe/paris")).toBe("Europe/Paris");
    expect(canonicalZone("AMERICA/NEW_YORK")).toBe("America/New_York");
    expect(canonicalZone("Asia/Kolkata")).toBe(canonical("Asia/Kolkata"));
    expect(canonicalZone("Asia/Calcutta")).toBe(canonical("Asia/Kolkata"));
    expect(canonicalZone("US/Eastern")).toBe("America/New_York");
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
