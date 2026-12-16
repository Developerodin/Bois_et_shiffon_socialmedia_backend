import { describe, expect, it } from "vitest";
import { changeTypes, typeOfVersion } from "@/server/content/post-type";

describe("changeTypes: the types a post can change to", () => {
  it("an Instagram post, carousel or reel: the other two", () => {
    expect(changeTypes({ channel: "INSTAGRAM_POST", studio: false })).toEqual(["INSTAGRAM_CAROUSEL", "INSTAGRAM_REEL"]);
    expect(changeTypes({ channel: "INSTAGRAM_CAROUSEL", studio: false })).toEqual(["INSTAGRAM_POST", "INSTAGRAM_REEL"]);
    expect(changeTypes({ channel: "INSTAGRAM_REEL", studio: false })).toEqual(["INSTAGRAM_POST", "INSTAGRAM_CAROUSEL"]);
  });
  it("none for a Studio reel, a story, or a platform with one type", () => {
    expect(changeTypes({ channel: "INSTAGRAM_REEL", studio: true })).toEqual([]);
    for (const channel of ["INSTAGRAM_STORY", "FACEBOOK_POST", "YOUTUBE_VIDEO", "PINTEREST_PIN", "X_POST", "UNKNOWN"]) expect(changeTypes({ channel, studio: false })).toEqual([]);
  });
});

describe("typeOfVersion: each version keeps its type", () => {
  // Made as a post, a carousel from v3, a reel from v5.
  const changes = [{ from: "INSTAGRAM_POST", to: "INSTAGRAM_CAROUSEL", version: 3 }, { from: "INSTAGRAM_CAROUSEL", to: "INSTAGRAM_REEL", version: 5 }] as const;
  it.each([[0, "INSTAGRAM_POST"], [2, "INSTAGRAM_POST"], [3, "INSTAGRAM_CAROUSEL"], [4, "INSTAGRAM_CAROUSEL"], [5, "INSTAGRAM_REEL"], [9, "INSTAGRAM_REEL"]])("v%i is %s", (v, type) =>
    expect(typeOfVersion(changes, v, "INSTAGRAM_REEL")).toBe(type));
  it("a post never changed has the type it has now", () => expect(typeOfVersion([], 1, "FACEBOOK_POST")).toBe("FACEBOOK_POST"));
});
