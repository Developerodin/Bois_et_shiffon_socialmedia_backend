import { describe, expect, it } from "vitest";
import { CAPTION_LIMITS, CHANNEL_IMAGES, CHANNEL_SPEC, CHANNEL_TEXT_MAX, postText } from "@/shared";
import { CHANNEL_PROVIDER, publishRequirements } from "@/server/services/publishing";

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
    expect(req.needsVideo).toBe(channel === "INSTAGRAM_REEL");
    // Only pictures carry file types; Instagram takes JPEG only.
    if (spec.media.kind !== "pictures") expect(spec.media.types).toEqual([]);
    else expect(spec.media.types).toEqual(channel.startsWith("INSTAGRAM") ? ["jpg"] : ["jpg", "png"]);
  });

  it("text limits: the caption constants are the spec's", () => {
    expect(CHANNEL_SPEC.INSTAGRAM_POST.text.max).toBe(CAPTION_LIMITS.captionMax);
    expect(CHANNEL_SPEC.THREADS_POST.text.max).toBe(CAPTION_LIMITS.threadsMax);
    expect(CHANNEL_SPEC.LINKEDIN_POST.text.max).toBe(CAPTION_LIMITS.linkedinMax);
    expect(CHANNEL_SPEC.X_POST.text.max).toBe(CAPTION_LIMITS.xMax);
    expect(CHANNEL_SPEC.PINTEREST_PIN.text.max).toBe(CAPTION_LIMITS.pinDescriptionMax);
    expect(CHANNEL_SPEC.PINTEREST_PIN.fields.pinTitle).toBe(CAPTION_LIMITS.pinTitleMax);
    for (const [channel, max] of Object.entries(CHANNEL_TEXT_MAX)) expect(CHANNEL_SPEC[channel as keyof typeof CHANNEL_SPEC].text.max, channel).toBe(max);
    for (const c of channels) expect(CHANNEL_SPEC[c].hashtags).toEqual({ max: CAPTION_LIMITS.hashtagsMax, over: c.startsWith("INSTAGRAM") ? "blocker" : "warn" });
  });

  it("postText is the caption, the AI line and the hashtags, a blank line between", () => {
    expect(postText({ caption: " Oak. ", hashtags: ["#a", "#b"] })).toBe("Oak.\n\n#a #b");
    expect(postText({ caption: "Oak.", hashtags: [], aiDisclosure: true, language: "fr" })).toBe("Oak.\n\nCréé avec l'IA.");
  });
});
