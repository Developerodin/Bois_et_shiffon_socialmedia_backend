import { describe, expect, it } from "vitest";
import { publishReadiness, REFUSE, withBoards, type ReadinessFacts } from "@/server/services/publish-readiness";

const carousel: ReadinessFacts = {
  status: "APPROVED", provider: "INSTAGRAM", providerName: "Instagram", hasDraft: true, approvalValid: true,
  requirements: { minImages: 2, maxImages: 10, needsVideo: false }, studio: false, youtube: false, story: false,
  media: ["w/b/1.jpg", "w/b/2.jpg"], mediaTypes: ["jpg"], hasVideo: false, videoVerified: true, refusingIssues: [], activeAccounts: 1,
  framesReady: false, textLength: 100, textLimit: 2200, fields: {}, pinTitleLength: 0, altTextLength: 0, youtubeProblem: null,
};
const pin: Partial<ReadinessFacts> = {
  provider: "PINTEREST", providerName: "Pinterest", requirements: { minImages: 1, maxImages: 1, needsVideo: false }, media: ["w/b/1.png"],
  mediaTypes: ["jpg", "png"], textLimit: 500, fields: { pinTitle: 100, altText: 500 },
};
const codes = (f: Partial<ReadinessFacts>) => publishReadiness({ ...carousel, ...f }).blockers.map((b) => b.code);

describe("publishReadiness", () => {
  it("is ready for an approved carousel with its pictures and an account", () => {
    expect(publishReadiness(carousel)).toEqual({ ready: true, blockers: [] });
  });
  it("a carousel with 1 of 2 pictures: add a picture, worded as scheduling refuses it", () => {
    const r = publishReadiness({ ...carousel, media: ["w/b/1.jpg"] });
    expect(r.ready).toBe(false);
    expect(r.blockers).toEqual([{ code: "addPicture", message: "A carousel needs at least 2 images", action: "addPicture" }]);
  });
  it("a single-image post with none: needs an image", () => {
    expect(publishReadiness({ ...carousel, requirements: { minImages: 1, maxImages: 1, needsVideo: false }, media: [] }).blockers[0].message).toBe(REFUSE.needsImage);
  });
  it("a PNG on Instagram and too many pictures", () => {
    expect(codes({ media: ["w/b/1.jpg", "w/b/2.png"] })).toEqual(["jpegOnly"]);
    expect(codes({ media: Array.from({ length: 11 }, (_, n) => `w/b/${n}.jpg`) })).toEqual(["tooManyPictures"]);
  });
  it("no connected account asks to connect, not an error", () => {
    const r = publishReadiness({ ...carousel, activeAccounts: 0 });
    expect(r.blockers).toEqual([{ code: "connect", message: "Connect an account for Instagram to publish this post.", action: "connect" }]);
    const broken = publishReadiness({ ...carousel, activeAccounts: 0, needsReconnect: true });
    expect(broken.blockers).toEqual([{ code: "connect", message: "Reconnect the Instagram account to publish this post.", action: "connect" }]);
    expect(publishReadiness({ ...carousel, needsReconnect: true }).blockers).toEqual(publishReadiness(carousel).blockers);
  });
  it("a Pin over its text limit says shorten", () => {
    expect(publishReadiness({ ...carousel, ...pin, textLength: 501 }).blockers).toEqual([
      { code: "textOver", message: "The text is over this channel's 500-character limit", action: "shorten" },
    ]);
  });
  it("a Pin's title and alt text are held to CHANNEL_SPEC's fields, worded as scheduling refuses them; a PNG is fine there", () => {
    expect(codes({ ...pin, pinTitleLength: 100, altTextLength: 500 })).toEqual([]);
    expect(publishReadiness({ ...carousel, ...pin, pinTitleLength: 101, altTextLength: 501 }).blockers).toEqual([
      { code: "pinTitleOver", message: REFUSE.pinTitleOver(100), action: "shorten" },
      { code: "altTextOver", message: REFUSE.altTextOver(500), action: "shorten" },
    ]);
    // Other channels have no field limits: a long title on Instagram is never posted as one.
    expect(codes({ pinTitleLength: 999, altTextLength: 999 })).toEqual([]);
  });
  it("a reel without a video, and a non-Studio reel whose clip isn't verified", () => {
    const reel = { requirements: { minImages: 0, maxImages: 0, needsVideo: true }, media: [] };
    expect(publishReadiness({ ...carousel, ...reel }).blockers).toEqual([{ code: "noVideo", message: REFUSE.reelNoVideo, action: "chooseVideo" }]);
    expect(codes({ ...reel, hasVideo: true, videoVerified: false })).toEqual(["videoUnknown"]);
    expect(codes({ ...reel, hasVideo: true, videoVerified: false, studio: true })).toEqual([]);
  });
  it("approval, product, manual, scheduled and published are reasons too, and readiness of the media still shows before approval", () => {
    expect(codes({ status: "AWAITING_APPROVAL", approvalValid: false, media: ["w/b/1.jpg"] })).toEqual(["approval", "addPicture"]);
    expect(codes({ refusingIssues: [{ message: "Oak table is out of stock" }] })).toEqual(["product"]);
    expect(publishReadiness({ ...carousel, provider: null, providerName: null })).toEqual({ ready: false, blockers: [{ code: "manual", message: REFUSE.manual, action: null }] });
    expect(codes({ status: "SCHEDULED" })).toEqual(["scheduled"]);
    expect(codes({ status: "PUBLISHED" })).toEqual(["published"]);
  });
  it("a story needs its rendered frames; YouTube its video and valid settings", () => {
    expect(codes({ story: true, framesReady: false })).toEqual(["story"]);
    expect(codes({ story: true, framesReady: true })).toEqual([]);
    expect(codes({ youtube: true, hasVideo: false })).toEqual(["youtube"]);
    expect(publishReadiness({ ...carousel, youtube: true, hasVideo: true, youtubeProblem: "Add a title" }).blockers[0].message).toBe("Add a title");
  });
});

describe("withBoards", () => {
  const ready = { ready: true, blockers: [] };
  it("blocks a Pin only when every account's boards were read and none has any", () => {
    expect(withBoards(ready, { a: [], b: [] })).toEqual({ ready: false, blockers: [{ code: "noBoard", message: REFUSE.noBoards, action: null }] });
    expect(withBoards(ready, { a: [], b: [{ id: "1" }] })).toBe(ready);
    expect(withBoards(ready, { a: [], b: null })).toBe(ready);
    expect(withBoards(ready, {})).toBe(ready);
  });
});
