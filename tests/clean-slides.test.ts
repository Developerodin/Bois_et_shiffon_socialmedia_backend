import { describe, expect, it } from "vitest";
import { cleanSlides } from "@/server/services/publishing";

describe("cleanSlides", () => {
  it("a carousel keeps blank notes between others (they hold their picture's place) and drops trailing blanks", () => {
    expect(cleanSlides([" One ", "", "Three", " ", ""], "INSTAGRAM_CAROUSEL")).toEqual(["One", "", "Three"]);
    expect(cleanSlides(["", " "], "INSTAGRAM_CAROUSEL")).toEqual([]);
  });
  it("other channels, or no channel, drop every blank line", () => {
    expect(cleanSlides([" One ", "", "Three", ""], "INSTAGRAM_POST")).toEqual(["One", "Three"]);
    expect(cleanSlides([" One ", "", "Three", ""])).toEqual(["One", "Three"]);
  });
});
