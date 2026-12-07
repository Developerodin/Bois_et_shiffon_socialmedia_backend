import { describe, expect, it } from "vitest";
import { ideaSignals, isEvergreenTiming } from "@/shared";

const p = (title: string) => ({ title });

describe("ideaSignals", () => {
  it("gives no signal for a plain recommended idea", () => {
    expect(ideaSignals({ decision: "RECOMMEND", timing: "before mid-December", products: [] })).toEqual([]);
  });

  it("names the catalogue products behind Strong product fit", () => {
    const [s] = ideaSignals({ decision: "RECOMMEND", timing: null, products: [p("Oak bed"), p("Bench"), p("Lamp")] });
    expect(s.key).toBe("product_fit");
    expect(s.because).toBe("Features Oak bed, Bench and 1 more from your catalogue.");
  });

  it("reads evergreen timing in English and French, case-insensitively", () => {
    expect(isEvergreenTiming("Evergreen")).toBe(true);
    expect(isEvergreenTiming("toute l'année")).toBe(true);
    expect(isEvergreenTiming("late November")).toBe(false);
    expect(isEvergreenTiming(null)).toBe(false);
  });

  it("never calls free-text timing Timely (it can't be checked against today)", () => {
    const keys = ideaSignals({ decision: "RECOMMEND", timing: "late November", products: [] }).map((s) => s.key);
    expect(keys).not.toContain("timely");
  });

  it("flags Scout's hold as needs verification, strongest signals first", () => {
    const keys = ideaSignals({ decision: "HOLD", timing: "evergreen", products: [p("Oak bed")] }).map((s) => s.key);
    expect(keys).toEqual(["product_fit", "evergreen", "needs_verification"]);
  });
});
