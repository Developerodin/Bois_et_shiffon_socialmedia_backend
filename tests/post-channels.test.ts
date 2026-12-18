import { describe, expect, it } from "vitest";
import { CHANNEL_SPEC, channelForTick, POST_TICKS, postGroup, tickOfChannel, type SpecChannel } from "@/shared";

describe("one post, many channels", () => {
  it("each tick makes a post type with text and pictures, and that type answers to the tick", () => {
    for (const tick of POST_TICKS) for (const pictures of [0, 1, 2, 10]) {
      const channel = channelForTick(tick, pictures);
      expect(tickOfChannel(channel)).toBe(tick);
      expect(CHANNEL_SPEC[channel].media.kind).toBe("pictures");
    }
    expect([0, 1, 2].map((n) => channelForTick("instagram", n))).toEqual(["INSTAGRAM_POST", "INSTAGRAM_POST", "INSTAGRAM_CAROUSEL"]);
    expect(tickOfChannel("INSTAGRAM_REEL")).toBe("instagram");
    expect(tickOfChannel("YOUTUBE_VIDEO" satisfies SpecChannel)).toBeNull();
  });
  it("finds a post's group: the stored one, an older copy's first post, else itself", () => {
    expect(postGroup({ id: "c", brief: { group: "g", requestId: "also:g:x" } })).toBe("g");
    expect(postGroup({ id: "c", brief: { requestId: "also:a" } })).toBe("a");
    expect(postGroup({ id: "c", brief: { requestId: "6f1c2c1e-6a43-4c1b-9a3e-2f1d5b7c8a90" } })).toBe("c");
    for (const brief of [null, undefined, { group: 3 }, "x"]) expect(postGroup({ id: "c", brief })).toBe("c");
  });
});
