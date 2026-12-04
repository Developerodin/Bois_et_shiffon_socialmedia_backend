import { describe, expect, it } from "vitest";
import { resolveBrandZone, zonedText } from "@/server/brand-zone";

describe("resolveBrandZone", () => {
  it("is the brand's zone when set and known, else UTC flagged unset", () => {
    expect(resolveBrandZone("Asia/Kolkata")).toEqual({ timeZone: "Asia/Kolkata", timeZoneSet: true });
    expect(resolveBrandZone(null)).toEqual({ timeZone: "UTC", timeZoneSet: false });
    expect(resolveBrandZone(undefined)).toEqual({ timeZone: "UTC", timeZoneSet: false });
    expect(resolveBrandZone("Mars/Olympus")).toEqual({ timeZone: "UTC", timeZoneSet: false });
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
