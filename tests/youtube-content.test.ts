import { describe, expect, it } from "vitest";
import { checkDraft } from "@/server/content/rules";
import { youtubeProblem, youtubeShort, youtubeTagsLength } from "@/shared";

const ok = { title: "Oak table care", description: "Three steps.", privacy: "unlisted", madeForKids: false, tags: ["oak", "table care"] };

describe("youtubeProblem", () => {
  it("passes a complete post", () => expect(youtubeProblem(ok)).toBeNull());
  it("needs a title of 100 characters at most", () => {
    expect(youtubeProblem({ ...ok, title: "  " })).toMatch(/title/);
    expect(youtubeProblem({ ...ok, title: "x".repeat(101) })).toMatch(/100/);
    expect(youtubeProblem({ ...ok, title: "x".repeat(100) })).toBeNull();
  });
  it("refuses < and > anywhere YouTube refuses them", () => {
    expect(youtubeProblem({ ...ok, title: "a <b>" })).toMatch(/< or >/);
    expect(youtubeProblem({ ...ok, description: "1 > 0" })).toMatch(/< or >/);
  });
  it("counts the description in UTF-8 bytes", () => {
    expect(youtubeProblem({ ...ok, description: "a".repeat(5000) })).toBeNull();
    expect(youtubeProblem({ ...ok, description: "é".repeat(2501) })).toMatch(/5000 bytes/);
  });
  it("needs a privacy and an answer on made for kids", () => {
    expect(youtubeProblem({ ...ok, privacy: "friends" })).toMatch(/public, unlisted or private/);
    expect(youtubeProblem({ ...ok, madeForKids: undefined })).toMatch(/made for kids/);
  });
  it("counts tags as YouTube does: quotes around a spaced tag, commas between", () => {
    expect(youtubeTagsLength(["Foo-Baz"])).toBe(7);
    expect(youtubeTagsLength(["Foo Baz"])).toBe(9);
    expect(youtubeTagsLength(["a", "b c"])).toBe(1 + 1 + 5);
    expect(youtubeProblem({ ...ok, tags: ["x".repeat(250), "y".repeat(250)] })).toMatch(/500/);
    expect(youtubeProblem({ ...ok, tags: ["a,b"] })).toMatch(/comma/);
  });
});

describe("youtubeShort", () => {
  it("is vertical or square and at most 3 minutes", () => {
    expect(youtubeShort({ width: 1080, height: 1920, seconds: 45 })).toBe(true);
    expect(youtubeShort({ width: 1080, height: 1080, seconds: 180 })).toBe(true);
    expect(youtubeShort({ width: 1920, height: 1080, seconds: 45 })).toBe(false);
    expect(youtubeShort({ width: 1080, height: 1920, seconds: 181 })).toBe(false);
  });
});

describe("Quality rules for a YouTube post", () => {
  const body = { hook: "", caption: "Three steps to keep an oak table like new. Save this for later: https://shop.example/oak", hashtags: [], altText: "", videoKey: "w/b/v.mp4", youtube: { title: "Oak table care", privacy: "public" as const, madeForKids: false, short: true, tags: [] } };
  const checks = (b: object) => checkDraft("YOUTUBE_VIDEO", { ...body, ...b }).map((r) => `${r.status}:${r.check}`);

  it("asks for no alt text and doesn't flag the description's links", () => {
    const c = checks({});
    expect(c).not.toContain("warn:Alt text");
    expect(c.some((x) => x.endsWith("Link in the post"))).toBe(false);
    expect(c).toContain("warn:Visual check");
  });
  it("blocks on YouTube's own limits, not Instagram's 2200", () => {
    expect(checks({ caption: "a".repeat(3000) })).not.toContain("blocker:Caption length");
    expect(checks({ caption: "a".repeat(5001) })).toContain("blocker:YouTube");
    expect(checks({ youtube: { ...body.youtube, title: "" } })).toContain("blocker:YouTube");
    expect(checks({ videoKey: undefined })).toContain("blocker:Video");
  });
  it("counts the AI line in the description", () => {
    const near = "a".repeat(4990);
    expect(checks({ caption: near })).not.toContain("blocker:YouTube");
    expect(checks({ caption: near, aiDisclosure: true, language: "en" })).toContain("blocker:YouTube");
  });
});

describe("a YouTube post's link, posted by hand", async () => {
  const { postLinkFor } = await import("@/server/services/manual-post");
  it.each([
    ["https://www.youtube.com/shorts/abcDEF12345", "https://www.youtube.com/shorts/abcDEF12345"],
    ["https://youtu.be/abcDEF12345?si=x", "https://youtu.be/abcDEF12345"],
    ["https://www.youtube.com/watch?v=abcDEF12345&t=3", "https://youtu.be/abcDEF12345"],
    ["https://m.youtube.com/watch?v=abcDEF12345", "https://youtu.be/abcDEF12345"],
  ])("keeps %s as %s", (url, out) => expect(postLinkFor("YOUTUBE_VIDEO", url)).toBe(out));
  it.each([
    "https://www.youtube.com/@boischiffons",
    "https://www.youtube.com/boischiffons",
    "https://youtu.be/shorts/abcDEF12345",
    "https://www.youtube.com/watch?v=<x>",
    "http://youtu.be/abcDEF12345",
    "https://evil.example/shorts/abcDEF12345",
  ])("refuses %s", (url) => expect(postLinkFor("YOUTUBE_VIDEO", url)).toBeNull());
});
