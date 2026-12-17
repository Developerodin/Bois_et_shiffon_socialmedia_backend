import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanPinLink, CHANNEL_SPEC, payloadText, platformFields, postText, publishContent, safeHttpUrl, youtubeDescription, type PublishBody, type SpecChannel } from "@/shared";
import { PUBLISHERS, type PostPayload } from "@/server/integrations/publishers";

afterEach(() => vi.unstubAllGlobals());

const CHANNELS = Object.keys(CHANNEL_SPEC) as SpecChannel[];
const SITE = "https://www.example-brand.com/shop";

/**
 * The publisher payload's text fields exactly as executePublication built them before publishContent (frozen copy of
 * the old inline expression and its helpers), so the refactor is held byte for byte on every channel.
 */
function before(channel: SpecChannel, body: PublishBody, title: string, websiteUrl: string | null) {
  const pinTitleOf = (b: { pinTitle?: string; hook?: string }, t: string) => b.pinTitle || b.hook || t;
  const pinDestination = (pinLink: unknown, site: string | null | undefined) => (typeof pinLink === "string" ? cleanPinLink(pinLink) : null) ?? safeHttpUrl(site)?.href ?? null;
  const [, max] = [CHANNEL_SPEC[channel].media.min, CHANNEL_SPEC[channel].media.max];
  const keys = body.photoKeys;
  const media = max === 0 ? [] : Array.isArray(keys) ? keys.filter((k): k is string => typeof k === "string") : [];
  return { text: { text: postText(body), title: pinTitleOf(body, title), altText: body.altText ?? "", link: pinDestination(body.pinLink, websiteUrl) }, media };
}

const LONG = "Oak, oiled by hand. ".repeat(40).trim();
const BODIES: Record<string, PublishBody> = {
  plain: { hook: "Hook line", caption: "A table for twelve.", hashtags: ["#oak", "#table"], pinTitle: "", altText: "An oak table", photoKeys: ["w/b/1.jpg", "w/b/2.jpg", "w/b/3.jpg"] },
  pin: { hook: "", caption: LONG, hashtags: ["#wood"], pinTitle: "T".repeat(140), altText: "A".repeat(600), pinLink: "https://shop.example.com/oak?x=1", photoKeys: ["w/b/pin.png"] },
  badLink: { caption: "x", hashtags: [], pinTitle: "", hook: "", pinLink: "javascript:alert(1)", photoKeys: [7, "w/b/a.jpg"] },
  aiReel: { caption: "Watch.", hashtags: [], presenter: "anna", language: "fr-FR", videoKey: "w/b/clip.mp4", photoKeys: ["w/b/cover.jpg"] },
  empty: {},
};

describe("publishContent keeps the publisher's payload unchanged", () => {
  for (const channel of CHANNELS) {
    for (const [name, body] of Object.entries(BODIES)) {
      for (const site of [SITE, null]) {
        it(`${channel} / ${name} / ${site ? "site" : "no site"}`, () => {
          const c = publishContent({ channel, body, itemTitle: "Post title", websiteUrl: site });
          const old = before(channel, body, "Post title", site);
          expect(JSON.stringify(payloadText(c))).toBe(JSON.stringify(old.text));
          expect(c.mediaKeys).toEqual(old.media);
        });
      }
    }
  }

  it("never posts creative notes: slides, script, or a hook that isn't the pin title", () => {
    const body = { hook: "HOOK-NOTE", caption: "Caption", hashtags: [], slides: ["SLIDE-NOTE"], script: ["SCRIPT-NOTE"], pinTitle: "Pin" } as PublishBody;
    for (const channel of CHANNELS) {
      const all = JSON.stringify(platformFields(publishContent({ channel, body, itemTitle: "t", websiteUrl: null })));
      expect(all).not.toMatch(/SLIDE-NOTE|SCRIPT-NOTE|HOOK-NOTE/);
    }
  });
});

/** Every request a publisher makes, with its form or JSON body read back. */
function capture() {
  const calls: { url: string; params: Record<string, string> }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const b = init?.body;
    const params = b instanceof URLSearchParams ? Object.fromEntries(b) : typeof b === "string" ? JSON.parse(b) : {};
    calls.push({ url, params });
    return new Response(JSON.stringify({ id: `id${calls.length}`, post_id: "page_post", status_code: "FINISHED", status: "FINISHED", permalink: "https://x/p" }));
  }));
  return calls;
}

/** The payload executePublication sends, with the pictures standing in for their signed links. */
function payload(channel: SpecChannel, body: PublishBody, site: string | null = SITE): PostPayload {
  const c = publishContent({ channel, body, itemTitle: "Post title", websiteUrl: site });
  const images = c.mediaKeys.map((k) => `https://signed/${k}`);
  return { ...payloadText(c), imageUrl: images[0] ?? null, imageUrls: images, videoUrl: c.videoKey ? `https://signed/${c.videoKey}` : null, boardId: "board1" };
}
const fields = (channel: SpecChannel, body: PublishBody, site: string | null = SITE) => platformFields(publishContent({ channel, body, itemTitle: "Post title", websiteUrl: site }));
const acct = { id: "acct", token: "tok" };

describe("the preview's platform fields are what the real publishers send", () => {
  it("Instagram feed: one picture, the caption and the alt text", async () => {
    const body = { ...BODIES.plain, photoKeys: ["w/b/1.jpg"] };
    const calls = capture();
    await PUBLISHERS.INSTAGRAM!(payload("INSTAGRAM_POST", body), acct);
    const f = fields("INSTAGRAM_POST", body);
    if (f.platform !== "instagram") throw new Error();
    const media = calls.find((c) => c.url.endsWith("/acct/media"))!.params;
    expect(media).toMatchObject({ image_url: "https://signed/w/b/1.jpg", caption: f.caption, alt_text: f.altText });
    expect(f.pictures).toEqual(["w/b/1.jpg"]);
  });

  it("Instagram carousel: every picture in order, one alt text each, the caption on the container", async () => {
    const calls = capture();
    await PUBLISHERS.INSTAGRAM!(payload("INSTAGRAM_CAROUSEL", BODIES.plain), acct);
    const f = fields("INSTAGRAM_CAROUSEL", BODIES.plain);
    if (f.platform !== "instagram") throw new Error();
    const posts = calls.filter((c) => c.url.endsWith("/acct/media"));
    const children = posts.filter((c) => c.params.is_carousel_item);
    expect(children.map((c) => c.params.image_url)).toEqual(f.pictures.map((k) => `https://signed/${k}`));
    expect(children.every((c) => c.params.alt_text === f.altText)).toBe(true);
    expect(posts.find((c) => c.params.media_type === "CAROUSEL")!.params.caption).toBe(f.caption);
  });

  it("Instagram reel: the approved video and the caption (AI line included), never its cover picture", async () => {
    const calls = capture();
    await PUBLISHERS.INSTAGRAM!(payload("INSTAGRAM_REEL", BODIES.aiReel), acct);
    const f = fields("INSTAGRAM_REEL", BODIES.aiReel);
    if (f.platform !== "instagram") throw new Error();
    const reel = calls.find((c) => c.params.media_type === "REELS")!.params;
    expect(reel).toMatchObject({ video_url: `https://signed/${f.videoKey}`, caption: f.caption });
    expect(f.caption).toContain("Créé avec l'IA.");
    expect(f.pictures).toEqual([]);
    expect(calls.some((c) => c.params.image_url)).toBe(false);
  });

  it("Instagram story: frames only, no caption", () => {
    const f = fields("INSTAGRAM_STORY", BODIES.plain);
    expect(f).toMatchObject({ platform: "instagram", format: "story", caption: null, altText: null, pictures: [] });
  });

  it("Facebook with a picture: the text as the photo's caption, no link", async () => {
    const calls = capture();
    await PUBLISHERS.META!(payload("FACEBOOK_POST", { ...BODIES.plain, photoKeys: ["w/b/1.jpg"] }), acct);
    const f = fields("FACEBOOK_POST", { ...BODIES.plain, photoKeys: ["w/b/1.jpg"] });
    expect(f).toMatchObject({ platform: "facebook", field: "caption", picture: "w/b/1.jpg", pictures: ["w/b/1.jpg"] });
    expect(calls[0].url).toMatch(/\/acct\/photos$/);
    expect(calls[0].params).toEqual({ url: "https://signed/w/b/1.jpg", caption: (f as { text: string }).text, access_token: "tok" });
  });

  it("Facebook with several pictures: the feed message, every picture in order", async () => {
    const body = { ...BODIES.plain, photoKeys: ["w/b/1.jpg", "w/b/2.png"] };
    const calls = capture();
    await PUBLISHERS.META!(payload("FACEBOOK_POST", body), acct);
    const f = fields("FACEBOOK_POST", body);
    expect(f).toMatchObject({ platform: "facebook", field: "message", picture: "w/b/1.jpg", pictures: ["w/b/1.jpg", "w/b/2.png"] });
    expect(calls.slice(0, 2).map((c) => c.params.url)).toEqual((f as { pictures: string[] }).pictures.map((k) => `https://signed/${k}`));
    expect(calls[2]!.url).toMatch(/\/acct\/feed$/);
    expect(calls[2]!.params.message).toBe((f as { text: string }).text);
  });

  it("Facebook text only: the feed message, no link field", async () => {
    const body = { ...BODIES.plain, photoKeys: [] };
    const calls = capture();
    await PUBLISHERS.META!(payload("FACEBOOK_POST", body), acct);
    const f = fields("FACEBOOK_POST", body);
    expect(f).toMatchObject({ platform: "facebook", field: "message", picture: null, pictures: [] });
    expect(calls[0].url).toMatch(/\/acct\/feed$/);
    expect(calls[0].params).toEqual({ message: (f as { text: string }).text, access_token: "tok" });
  });

  it("Pinterest: title, description and alt text cut as sent, the link, the picture", async () => {
    const calls = capture();
    await PUBLISHERS.PINTEREST!(payload("PINTEREST_PIN", BODIES.pin), acct);
    const f = fields("PINTEREST_PIN", BODIES.pin);
    if (f.platform !== "pinterest") throw new Error();
    const sent = calls[0].params as unknown as { title: string; description: string; alt_text: string; link?: string; media_source: { url: string } };
    expect(sent.title).toBe(f.title);
    expect(sent.description).toBe(f.description);
    expect(sent.alt_text).toBe(f.altText);
    expect(sent.link).toBe(f.link);
    expect(sent.media_source.url).toBe(`https://signed/${f.picture}`);
    expect(f.title).toHaveLength(100);
    expect(f.description).toHaveLength(500);
  });

  it("Threads: an upload that times out or breaks posted nothing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
    for (const photoKeys of [["w/b/1.jpg", "w/b/2.jpg"], ["w/b/1.jpg"]]) await expect(PUBLISHERS.THREADS!(payload("THREADS_POST", { ...BODIES.plain, photoKeys }), acct)).rejects.toThrow(/^Nothing was posted/);
  });

  it("Pinterest with several pictures: a carousel Pin, in order", async () => {
    const calls = capture();
    await PUBLISHERS.PINTEREST!(payload("PINTEREST_PIN", { ...BODIES.pin, photoKeys: ["w/b/2.jpg", "w/b/1.jpg"] }), acct);
    expect((calls[0].params as unknown as { media_source: object }).media_source).toEqual({ source_type: "multiple_image_urls", items: [{ url: "https://signed/w/b/2.jpg" }, { url: "https://signed/w/b/1.jpg" }] });
  });

  it("Pinterest without a link of its own or a website sends no link", async () => {
    const calls = capture();
    await PUBLISHERS.PINTEREST!(payload("PINTEREST_PIN", BODIES.badLink, null), acct);
    expect(fields("PINTEREST_PIN", BODIES.badLink, null)).toMatchObject({ link: null });
    expect("link" in calls[0].params).toBe(false);
  });

  it("Threads: the text, and its picture's alt text", async () => {
    const body = { ...BODIES.plain, photoKeys: ["w/b/1.jpg"] };
    const calls = capture();
    await PUBLISHERS.THREADS!(payload("THREADS_POST", body), acct);
    expect(calls[0].params).toMatchObject({ media_type: "IMAGE", image_url: "https://signed/w/b/1.jpg", alt_text: "An oak table", text: (fields("THREADS_POST", body) as { text: string }).text });
  });

  it("Threads with several pictures: a carousel of them in order, each with the alt text, the text whole", async () => {
    const body = { ...BODIES.plain, caption: LONG, photoKeys: ["w/b/1.jpg", "w/b/2.jpg"] };
    const calls = capture();
    await PUBLISHERS.THREADS!(payload("THREADS_POST", body), acct);
    const f = fields("THREADS_POST", body);
    if (f.platform !== "threads") throw new Error();
    expect(f.text.length).toBeGreaterThan(CHANNEL_SPEC.THREADS_POST.text.max!);
    const sent = calls.filter((c) => "media_type" in c.params).map((c) => c.params);
    expect(sent.slice(0, 2).map((c) => [c.media_type, c.image_url, c.is_carousel_item, c.alt_text])).toEqual(f.pictures.map((k) => ["IMAGE", `https://signed/${k}`, "true", f.altText]));
    expect(sent[2]).toMatchObject({ media_type: "CAROUSEL", text: f.text });
    expect(String(sent[2]!.children).split(",")).toHaveLength(2);
    expect("text" in sent[0]!).toBe(false);
  });

  it("Threads without a picture: a text post, no alt text", async () => {
    const body = { ...BODIES.plain, photoKeys: [] };
    const calls = capture();
    await PUBLISHERS.THREADS!(payload("THREADS_POST", body), acct);
    expect(fields("THREADS_POST", body)).toMatchObject({ platform: "threads", picture: null, altText: null });
    expect(calls[0].params).toMatchObject({ media_type: "TEXT" });
    expect("image_url" in calls[0].params).toBe(false);
  });

  it("LinkedIn and X are posted by hand: the text whole (never cut) and the first picture", () => {
    for (const [channel, platform] of [["LINKEDIN_POST", "linkedin"], ["X_POST", "x"]] as const) {
      expect(CHANNEL_SPEC[channel].provider).toBeNull();
      const body = { ...BODIES.plain, caption: LONG.repeat(10) };
      expect(fields(channel, body)).toMatchObject({ platform, text: postText(body), picture: "w/b/1.jpg", pictures: body.photoKeys });
      expect(fields(channel, { ...body, photoKeys: [] })).toMatchObject({ picture: null });
    }
  });

  it("YouTube: the title and Short flag from its settings, the posted text as the description, the video", () => {
    const body = { ...BODIES.aiReel, hook: "HOOK-NOTE", youtube: { title: "Oak, oiled by hand", privacy: "public", madeForKids: false, short: true, tags: ["oak"] } };
    // The description is the posted text (publishing.ts youtubePayload), AI line included, with #Shorts added as
    // uploadVideo adds it to a Short.
    expect(fields("YOUTUBE_VIDEO", body)).toEqual({ platform: "youtube", title: "Oak, oiled by hand", description: youtubeDescription(postText(body), true), videoKey: "w/b/clip.mp4", short: true });
    expect(youtubeDescription(postText(body), true)).toBe(`${postText(body)}\n\n#Shorts`);
    expect(postText(body)).toContain("Créé avec l'IA.");
    const long = { ...body, youtube: { ...body.youtube, short: false } };
    expect(fields("YOUTUBE_VIDEO", long)).toMatchObject({ description: postText(long), short: false });
  });

  it("YouTube's #Shorts: only on a Short, never twice, never past 5000 bytes", () => {
    expect(youtubeDescription("Oak.", false)).toBe("Oak.");
    expect(youtubeDescription("Oak. #shorts", true)).toBe("Oak. #shorts");
    const full = "é".repeat(2497);
    expect(youtubeDescription(full, true)).toBe(full);
    expect(youtubeDescription("é".repeat(2490), true)).toMatch(/#Shorts$/);
  });

  it("a channel without fields of its own gets its posted text only, never another platform's shape", () => {
    const c = { ...publishContent({ channel: "X_POST", body: BODIES.plain, itemTitle: "t", websiteUrl: null }), channel: "TIKTOK_POST" as SpecChannel };
    expect(platformFields(c)).toEqual({ platform: "other", text: postText(BODIES.plain) });
  });

  it("YouTube before it has settings: no title, not a Short; other channels carry no YouTube settings", () => {
    expect(fields("YOUTUBE_VIDEO", BODIES.aiReel)).toMatchObject({ platform: "youtube", title: "", short: false });
    expect(fields("YOUTUBE_VIDEO", { ...BODIES.aiReel, youtube: { title: 7, short: "yes" } })).toMatchObject({ title: "", short: false });
    const c = publishContent({ channel: "INSTAGRAM_REEL", body: { ...BODIES.aiReel, youtube: { title: "x", short: true } }, itemTitle: "t", websiteUrl: null });
    expect(c.youtube).toBeNull();
  });
});
