import { describe, expect, it, vi } from "vitest";
import { CAPTION_LIMITS, CAPTION_STORAGE_MAX, CHANNEL_IMAGES, CHANNEL_SPEC, CHANNEL_TEXT_MAX, captionMaxFor, HASHTAGS_MOST, hashtagLimitFor, postText } from "@/shared";
import { CHANNEL_PROVIDER, publishRequirements } from "@/server/services/publishing";
import { checkDraft } from "@/server/content/rules";
import { CREATOR_SYSTEM } from "@/server/agents/prompts/content";
import { PUBLISHERS } from "@/server/integrations/publishers";

/**
 * CHANNEL_SPEC is the one statement of what each channel posts (post editor plan PR-8). Everything that kept its own
 * copy of a limit is held to it here.
 */
const channels = Object.keys(CHANNEL_SPEC) as (keyof typeof CHANNEL_SPEC)[];

describe("CHANNEL_SPEC agrees with the limits derived from it and the code that reads them", () => {
  it("covers every channel the database knows", () => {
    expect(new Set(channels)).toEqual(new Set(Object.keys(CHANNEL_PROVIDER)));
  });

  it.each(channels)("%s: pictures, provider and video as scheduling reads them", (channel) => {
    const spec = CHANNEL_SPEC[channel];
    expect(CHANNEL_IMAGES[channel]).toEqual([spec.media.min, spec.media.max]);
    const req = publishRequirements(channel);
    expect(req.provider).toBe(spec.provider);
    expect([req.minImages, req.maxImages]).toEqual([spec.media.min, spec.media.max]);
    expect(req.needsVideo).toBe(channel === "INSTAGRAM_REEL" || channel === "FACEBOOK_REEL");
    // Only pictures carry file types; Instagram takes JPEG only.
    if (spec.media.kind !== "pictures") expect(spec.media.types).toEqual([]);
    else expect(spec.media.types).toEqual(channel.startsWith("INSTAGRAM") ? ["jpg"] : ["jpg", "png"]);
  });

  it("text limits: the caption constants are the spec's", () => {
    expect(CHANNEL_SPEC.INSTAGRAM_POST.text.max).toBe(CAPTION_LIMITS.captionMax);
    expect(CHANNEL_SPEC.THREADS_POST.text.max).toBe(CAPTION_LIMITS.threadsMax);
    expect(CHANNEL_SPEC.LINKEDIN_POST.text.max).toBe(CAPTION_LIMITS.linkedinMax);
    // X: the most a draft stores; its 280 is advice for people and the writer's limit.
    expect(CHANNEL_SPEC.X_POST.text).toEqual({ max: CAPTION_STORAGE_MAX, soft: { advisory: CAPTION_LIMITS.xMax } });
    expect(CHANNEL_SPEC.PINTEREST_PIN.text.max).toBe(CAPTION_LIMITS.pinDescriptionMax);
    expect(CHANNEL_SPEC.PINTEREST_PIN.fields.pinTitle).toBe(CAPTION_LIMITS.pinTitleMax);
    for (const [channel, max] of Object.entries(CHANNEL_TEXT_MAX)) expect(CHANNEL_SPEC[channel as keyof typeof CHANNEL_SPEC].text.max, channel).toBe(max);
  });

  it("hashtags: Instagram takes 5 (a blocker past it), elsewhere 5 is advice; every reader goes through the spec", () => {
    for (const c of channels) {
      expect(CHANNEL_SPEC[c].hashtags, c).toEqual({ max: 5, over: c.startsWith("INSTAGRAM") ? "blocker" : "warn" });
      expect(hashtagLimitFor(c)).toBe(CHANNEL_SPEC[c].hashtags);
    }
    expect(HASHTAGS_MOST).toBe(5);
    expect(hashtagLimitFor("SOMETHING_NEW")).toEqual({ max: HASHTAGS_MOST, over: "warn" });
    const tags = (n: number) => Array.from({ length: n }, (_, i) => `#t${i}`);
    const base = { hook: "", caption: "Une table en chêne. Dites-nous en commentaire.", slides: [], script: [], pinTitle: "", altText: "" };
    // The Creator is told the same number it is checked against.
    expect(CREATOR_SYSTEM).toContain(`Up to ${CHANNEL_SPEC.INSTAGRAM_POST.hashtags.max} specific hashtags, or none.`);
    for (const c of ["INSTAGRAM_POST", "INSTAGRAM_CAROUSEL", "INSTAGRAM_REEL"] as const) {
      expect(checkDraft(c, { ...base, hashtags: tags(5) }).find((x) => x.check === "Hashtags"), c).toBeUndefined();
      expect(checkDraft(c, { ...base, hashtags: tags(6) }).find((x) => x.check === "Hashtags")?.status, c).toBe("blocker");
    }
    expect(checkDraft("FACEBOOK_POST", { ...base, hashtags: tags(6) }).find((x) => x.check === "Hashtags")?.status).toBe("warn");
  });

  it("postText is the caption, the AI line and the hashtags, a blank line between", () => {
    expect(postText({ caption: " Oak. ", hashtags: ["#a", "#b"] })).toBe("Oak.\n\n#a #b");
    expect(postText({ caption: "Oak.", hashtags: [], aiDisclosure: true, language: "fr" })).toBe("Oak.\n\nCréé avec l'IA.");
  });
});

describe("the consumers count what CHANNEL_SPEC says", () => {
  const body = (caption: string) => ({ hook: "", caption, hashtags: ["#oak"], pinTitle: "Oak", altText: "Oak table" });
  /** A caption whose posted text (with "#oak") is exactly `n` characters. */
  const posted = (n: number) => `${"a".repeat(n - 14)} save it`;
  const lengthBlockers = (channel: keyof typeof CHANNEL_SPEC, n: number) =>
    checkDraft(channel, body(posted(n))).filter((r) => r.status === "blocker" && /length|description/i.test(r.check));

  it.each(channels.filter((c) => CHANNEL_SPEC[c].text.max !== null && c !== "YOUTUBE_VIDEO"))("%s: Quality blocks one past the limit, not at it", (channel) => {
    const max = CHANNEL_SPEC[channel].text.max!;
    expect(postText(body(posted(max)))).toHaveLength(max);
    expect(lengthBlockers(channel, max)).toEqual([]);
    expect(lengthBlockers(channel, max + 1)).toHaveLength(1);
    expect(CHANNEL_TEXT_MAX[channel]).toBe(max);
    expect(captionMaxFor(channel)).toBe(max);
  });

  it("Facebook has no limit of ours: advice only, never a block, never Instagram's 2,200", () => {
    expect(CHANNEL_TEXT_MAX.FACEBOOK_POST).toBeUndefined();
    const soft = CHANNEL_SPEC.FACEBOOK_POST.text.soft!;
    for (const n of [soft.advisory + 1, soft.strong! + 1]) expect(checkDraft("FACEBOOK_POST", body(posted(n))).filter((r) => r.status === "blocker")).toEqual([]);
  });

  it("the Pinterest publisher sends the posted text, title and alt text whole when within the caps", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ id: "pin-1" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("PINTEREST_API_BASE", "https://api-sandbox.pinterest.com/v5"); // fetch is stubbed: nothing is sent
    const { fields, text } = CHANNEL_SPEC.PINTEREST_PIN;
    const p = { text: "d".repeat(text.max!), title: "t".repeat(fields.pinTitle!), altText: "a".repeat(fields.altText!), link: null, imageUrl: "https://x.example/a.jpg", imageUrls: [], videoUrl: null, boardId: "b1" };
    await PUBLISHERS.PINTEREST!(p, { id: "acct", token: "tok" });
    const sent = JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as { title: string; description: string; alt_text: string };
    expect([sent.title.length, sent.description.length, sent.alt_text.length]).toEqual([fields.pinTitle, text.max, fields.altText]);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
});
