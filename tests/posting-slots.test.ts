import { describe, expect, it } from "vitest";
import { parsePostingSlots } from "@/shared";

describe("parsePostingSlots", () => {
  it("keeps valid days (sorted, deduped) and a 24-hour time", () => {
    expect(parsePostingSlots({ days: [5, 1, 5], time: "07:05" })).toEqual({ days: [1, 5], time: "07:05" });
  });
  it("refuses anything else", () => {
    for (const v of [null, "x", {}, { days: [], time: "09:00" }, { days: [7], time: "09:00" }, { days: [1.5], time: "09:00" }, { days: [1], time: "24:00" }, { days: [1], time: "9:00" }]) {
      expect(parsePostingSlots(v)).toBeNull();
    }
  });
});
