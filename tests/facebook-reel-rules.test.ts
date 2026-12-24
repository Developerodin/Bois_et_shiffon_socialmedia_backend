import { describe, expect, it } from "vitest";
import { bodyForType, briefForType } from "@/server/content/post-type";
import { checkDraft } from "@/server/content/rules";
import { postLinkFor } from "@/server/services/manual-post";
import { publishReadiness, type ReadinessFacts } from "@/server/services/publish-readiness";
import { facebookReelProblem, reelPostProblem } from "@/shared";

/** What a Facebook Reel's clip, caption, checks and link must be, beside Instagram's own rules, which stay. */
const clip = (more: object = {}) => ({ durationSec: 20, width: 1080, height: 1920, ...more });

describe("facebookReelProblem", () => {
  it("takes 3 to 90 seconds, both ends included", () => {
    for (const durationSec of [3, 20, 90]) expect(facebookReelProblem(clip({ durationSec })), String(durationSec)).toBeNull();
    expect(facebookReelProblem(clip({ durationSec: 2.9 }))).toMatch(/at least 3 seconds/);
    expect(facebookReelProblem(clip({ durationSec: 90.1 }))).toMatch(/^This clip is 1 min 31 s\b.*up to 90 seconds/);
    expect(facebookReelProblem(clip({ durationSec: 130 }))).toMatch(/^This clip is 2 min 10 s\b/);
    expect(facebookReelProblem(clip({ durationSec: 120 }))).toMatch(/^This clip is 2 min\b(?! 0)/);
  });
  it("takes 9:16 within 1%, at least 540 x 960", () => {
    for (const [width, height] of [[540, 960], [608, 1080], [1080, 1920], [1088, 1920], [2160, 3840]]) expect(facebookReelProblem(clip({ width, height })), `${width}x${height}`).toBeNull();
    for (const [width, height] of [[1080, 1080], [1920, 1080], [1080, 1350], [1100, 1920], [1060, 1920]]) expect(facebookReelProblem(clip({ width, height })), `${width}x${height}`).toMatch(/9:16/);
    expect(facebookReelProblem(clip({ width: 360, height: 640 }))).toMatch(/540 × 960/);
  });
  it("a clip whose length or size was never read isn't taken", () => {
    for (const more of [{ durationSec: 0 }, { durationSec: NaN }]) expect(facebookReelProblem(clip(more))).toMatch(/length couldn't be read/);
    for (const more of [{ width: 0 }, { height: 0 }]) expect(facebookReelProblem(clip(more))).toMatch(/size couldn't be read/);
  });
});

describe("a Facebook Reel's caption", () => {
  it("takes more than Instagram's 2,200 characters and 5 hashtags; Instagram's limits stay", () => {
    const long = "a".repeat(3000), tags = "#a #b #c #d #e #f";
    expect([reelPostProblem({ text: long }, "FACEBOOK_REEL"), reelPostProblem({ text: tags }, "FACEBOOK_REEL")]).toEqual([null, null]);
    expect(reelPostProblem({ text: "a".repeat(5001) }, "FACEBOOK_REEL")).toBe("The caption takes 5000 characters at most.");
    expect(reelPostProblem({ text: " " }, "FACEBOOK_REEL")).toBe("Write the reel's caption.");
    expect(reelPostProblem({ text: tags })).toBe("Instagram takes 5 hashtags at most.");
    expect(reelPostProblem({ text: tags }, "INSTAGRAM_REEL")).toBe("Instagram takes 5 hashtags at most.");
  });
});

describe("the Quality rules treat both Reels alike", () => {
  const draft = { hook: "", caption: "Oak table. Come and see it.", hashtags: [] };
  const checks = (channel: "INSTAGRAM_REEL" | "FACEBOOK_REEL", more: object) => checkDraft(channel, { ...draft, ...more }, undefined, { studio: false }).filter((r) => ["Reel script", "Video", "Visual check"].includes(r.check));
  it.each([["without a video", {}, ["Reel script", "Video"]], ["with one", { videoKey: "w/b/1.mp4" }, ["Visual check"]]] as const)("%s", (_n, more, named) => {
    expect(checks("FACEBOOK_REEL", more).map((r) => r.check)).toEqual(named);
    expect(checks("FACEBOOK_REEL", more)).toEqual(checks("INSTAGRAM_REEL", more));
  });
});

describe("a post that becomes a Facebook Reel", () => {
  it("keeps its script and is marked as the person's; a post isn't", () => {
    expect(bodyForType({ script: ["One"], slides: ["a"], videoKey: "x" }, "FACEBOOK_REEL")).toEqual({ script: ["One"], slides: [] });
    expect(briefForType({ goal: "g" }, "FACEBOOK_REEL")).toEqual({ goal: "g", handReel: true });
    expect(briefForType({ goal: "g", handReel: true }, "FACEBOOK_POST")).toEqual({ goal: "g" });
  });
});

describe("the link of a Facebook Reel posted by hand", () => {
  it("is a Reel's address on Facebook", () => {
    for (const u of ["https://www.facebook.com/reel/1234567890", "https://facebook.com/share/r/1AbC/", "https://www.facebook.com/oakshop/reels/1234567890", "https://m.facebook.com/oakshop/videos/1234567890/"]) expect(postLinkFor("FACEBOOK_REEL", u), u).toBe(u);
    for (const u of ["https://www.facebook.com/oakshop", "https://www.facebook.com/oakshop/posts/123", "https://www.facebook.com/share/p/1AbC", "https://www.instagram.com/reel/abc", "https://facebook.com.evil.test/reel/1234567890", "http://www.facebook.com/reel/1234567890"]) expect(postLinkFor("FACEBOOK_REEL", u), u).toBeNull();
  });
});

describe("readiness names an unfit clip in its own words", () => {
  const reel: ReadinessFacts = {
    status: "APPROVED", provider: "META", providerName: "Facebook", hasDraft: true, approvalValid: true,
    requirements: { minImages: 0, maxImages: 0, needsVideo: true }, studio: false, youtube: false, story: false,
    media: [], mediaTypes: [], hasVideo: true, videoVerified: true, refusingIssues: [], activeAccounts: 1,
    framesReady: false, textLength: 100, fields: {}, pinTitleLength: 0, altTextLength: 0, youtubeProblem: null,
  };
  it("beside the clip that isn't a checked upload", () => {
    expect(publishReadiness(reel)).toEqual({ ready: true, blockers: [] });
    expect(publishReadiness({ ...reel, videoUnfit: "Too long." }).blockers).toEqual([{ code: "videoUnfit", message: "Too long.", action: "chooseVideo" }]);
    expect(publishReadiness({ ...reel, videoVerified: false }).blockers.map((b) => b.code)).toEqual(["videoUnknown"]);
  });
});
