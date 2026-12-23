import { describe, expect, it } from "vitest";
import { captionMaxFor, counterMaxFor, premiumNote } from "@/shared";

describe("X text over 280 on an account with X Premium", () => {
  it("has no note and counts against the full limit; without it, or unknown, both stay", () => {
    expect([premiumNote("X_POST", 281, true), counterMaxFor("X_POST", 281, true)]).toEqual([null, captionMaxFor("X_POST")]);
    for (const premium of [false, null, undefined]) {
      expect([premiumNote("X_POST", 281, premium), counterMaxFor("X_POST", 281, premium)]).toEqual(["Over 280 characters needs X Premium.", 280]);
    }
  });
});
