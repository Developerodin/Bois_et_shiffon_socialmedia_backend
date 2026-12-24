import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/db/prisma", () => ({ prisma: { workspace: { findMany: vi.fn(async () => []) } } }));

import { ContentChannel } from "@prisma/client";
import { WEEKDAYS_BY_CHANNEL } from "@/server/content/calendar";
import { FORMAT } from "@/server/content/idea-coverage";
import { changeTypes } from "@/server/content/post-type";
import { PUBLISHERS, PublishRefused } from "@/server/integrations/publishers";
import { CHANNEL_PROVIDER, publishRequirements } from "@/server/services/publishing";
import { channelsOff, offWhere, wontGoOut } from "@/server/services/x-allowed";
import { channelForTick, channelsOf, CHANNEL_SPEC, CHAT_CHANNELS, isChannelGroup, isReelChannel, platformFields, platformOfChannel, publishContent, tickOfChannel, type SpecChannel } from "@/shared";

/** Facebook Reels and stories are known by name everywhere, and nothing makes, books or posts one yet. */
const NEW = ["FACEBOOK_REEL", "FACEBOOK_STORY"] as const;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("every channel is known everywhere", () => {
  const channels = Object.values(ContentChannel);
  it("the two new names are channels, last in the database's list", () => expect(channels.slice(-2)).toEqual([...NEW]));
  it.each(channels)("%s has a provider, a platform, a name and posting days", (c) => {
    expect(CHANNEL_PROVIDER[c]).toBe(CHANNEL_SPEC[c].provider);
    expect(platformOfChannel(c)).not.toBeNull();
    expect(CHAT_CHANNELS[c]).toBeTruthy();
    expect(WEEKDAYS_BY_CHANNEL[c]).toBeDefined();
  });
  it("the new names publish through the Page's connection, have a format, and only the Reel gets a day", () => {
    for (const c of NEW) expect([CHANNEL_PROVIDER[c], platformOfChannel(c), tickOfChannel(c)]).toEqual(["META", "facebook", "facebook"]);
    expect(NEW.map((c) => FORMAT[c])).toEqual(["video", "story"]);
    expect(NEW.map((c) => WEEKDAYS_BY_CHANNEL[c])).toEqual([[1, 4], []]);
  });
});

describe("Facebook as a filter group", () => {
  it("covers the three formats, as Meta does; one format still filters alone", () => {
    expect(isChannelGroup("facebook")).toBe(true);
    expect(channelsOf("facebook")).toEqual(["FACEBOOK_POST", ...NEW]);
    expect(channelsOf("meta").slice(-2)).toEqual([...NEW]);
    expect(channelsOf("FACEBOOK_POST")).toEqual(["FACEBOOK_POST"]);
    expect(CHAT_CHANNELS.facebook).toBe("Facebook");
  });
  it("a tick on Facebook still makes a Facebook post", () => {
    for (const pictures of [0, 1, 5]) expect(channelForTick("facebook", pictures)).toBe("FACEBOOK_POST");
  });
});

describe("Reels by their own mark", () => {
  it("Instagram's and Facebook's, never YouTube's video or an unknown channel", () => {
    expect((Object.keys(CHANNEL_SPEC) as SpecChannel[]).filter(isReelChannel)).toEqual(["INSTAGRAM_REEL", "FACEBOOK_REEL"]);
    for (const c of ["", "constructor", "TIKTOK"]) expect(isReelChannel(c)).toBe(false);
  });
  it("a Reel needs its video; a story and a YouTube video aren't asked for one here", () => {
    expect(publishRequirements("FACEBOOK_REEL")).toMatchObject({ provider: "META", needsVideo: true, maxImages: 0 });
    for (const c of ["FACEBOOK_STORY", "YOUTUBE_VIDEO", "FACEBOOK_POST"] as const) expect(publishRequirements(c).needsVideo).toBe(false);
  });
  it("the preview reads a Facebook Reel's text and video, and no text for a story", () => {
    const of = (channel: SpecChannel) => platformFields(publishContent({ channel, body: { caption: "Oak.", hashtags: [], videoKey: "w/b/1.mp4", photoKeys: ["w/b/1.jpg"] }, itemTitle: "t", websiteUrl: null }));
    expect(of("FACEBOOK_REEL")).toMatchObject({ platform: "facebook", format: "reel", text: "Oak.", videoKey: "w/b/1.mp4", pictures: [] });
    expect(of("FACEBOOK_STORY")).toMatchObject({ platform: "facebook", format: "story", text: "", pictures: [] });
    expect(of("FACEBOOK_POST")).toEqual({ platform: "facebook", field: "caption", text: "Oak.", picture: "w/b/1.jpg", pictures: ["w/b/1.jpg"] });
  });
});

describe("channelsOff by channel", () => {
  it("both new names are off, whatever the provider; Facebook posts aren't", async () => {
    const off = await channelsOff("w1");
    for (const c of NEW) expect([off("META", c), off(null, c)]).toEqual([true, true]);
    expect([off("META", "FACEBOOK_POST"), off("INSTAGRAM", "INSTAGRAM_REEL")]).toEqual([false, false]);
  });
  it("asked for a provider alone, it answers as before", async () => {
    const off = await channelsOff("w1");
    expect((["META", "INSTAGRAM", "THREADS", "PINTEREST", "YOUTUBE", null] as const).map((p) => off(p))).toEqual([false, false, false, false, false, false]);
    expect([off("LINKEDIN"), off("X")]).toEqual([true, true]); // both switches are off in the tests
    vi.stubEnv("LINKEDIN_ENABLED", "true");
    for (const k of ["CLIENT_ID", "CLIENT_SECRET", "REDIRECT_URI"]) vi.stubEnv(`LINKEDIN_${k}`, "https://x");
    expect(off("LINKEDIN")).toBe(false);
  });
  it("says what is off by its own name", () => {
    expect(wontGoOut("META", "FACEBOOK_REEL")).toBe("This post won't go out at its time: posting to Facebook Reels is switched off on this server. Cancel the schedule and post it by hand.");
    expect(wontGoOut("META", "FACEBOOK_STORY")).toContain("posting to Facebook stories is switched off on this server");
    expect(offWhere("META", "FACEBOOK_REEL")).toBe("on this server");
    expect(wontGoOut("LINKEDIN")).toBe("This post won't go out at its time: posting to LinkedIn is switched off on this server. Cancel the schedule and post it by hand.");
    expect(wontGoOut("LINKEDIN", "LINKEDIN_POST")).toBe(wontGoOut("LINKEDIN"));
  });
});

describe("the META publisher's own stop", () => {
  const base = { text: "Oak.", title: "", altText: "", link: null, imageUrl: null, imageUrls: [], boardId: null };
  it.each(NEW.flatMap((c) => [[c, null], [c, "https://signed/1.mp4"]] as const))("%s with video %s: refused before anything is sent", async (channel, videoUrl) => {
    const fetch = vi.fn();
    const beforePublish = vi.fn(async () => {});
    vi.stubGlobal("fetch", fetch);
    const e = await PUBLISHERS.META!({ ...base, channel, videoUrl, beforePublish }, { id: "page1", token: "t" }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PublishRefused);
    expect((e as Error).message).toContain("Nothing was posted");
    expect([fetch, beforePublish].map((f) => f.mock.calls.length)).toEqual([0, 0]);
  });
  it("a Facebook post still goes out", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ id: "page1_9" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    expect((await PUBLISHERS.META!({ ...base, channel: "FACEBOOK_POST", videoUrl: null }, { id: "page1", token: "t" })).externalId).toBe("page1_9");
  });
});

describe("changeTypes with the new types", () => {
  it("offers neither by itself; a Reel can always become a post; a story changes to nothing", () => {
    expect(changeTypes({ channel: "FACEBOOK_POST", studio: false })).toEqual([]);
    expect(changeTypes({ channel: "FACEBOOK_REEL", studio: false })).toEqual(["FACEBOOK_POST"]);
    expect(changeTypes({ channel: "FACEBOOK_STORY", studio: false }, NEW)).toEqual([]);
  });
  it("offers the Reel when it is named, never a story", () => {
    expect(changeTypes({ channel: "FACEBOOK_POST", studio: false }, NEW)).toEqual(["FACEBOOK_REEL"]);
    expect(changeTypes({ channel: "FACEBOOK_POST", studio: true }, NEW)).toEqual([]);
    expect(changeTypes({ channel: "INSTAGRAM_POST", studio: false }, NEW)).toEqual(["INSTAGRAM_CAROUSEL", "INSTAGRAM_REEL"]);
  });
});
