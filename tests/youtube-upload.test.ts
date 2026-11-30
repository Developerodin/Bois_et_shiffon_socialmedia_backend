import { afterEach, describe, expect, it, vi } from "vitest";
import { PUBLISHERS, PublishRefused, type PostPayload } from "@/server/integrations/publishers";
import { ProviderError } from "@/server/integrations/providers";
import { CHUNK_BYTES, uploadVideo, type YouTubeUpload } from "@/server/integrations/youtube";

afterEach(() => vi.unstubAllGlobals());

const SESSION = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=xyz";
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
const incomplete = (last?: number) => new Response(null, { status: 308, headers: last === undefined ? {} : { range: `bytes=0-${last}` } });
const refusal = (status: number, reason: string, message = "nope") => json({ error: { code: status, message, errors: [{ reason, message }] } }, status);

type Call = { method: string; url: string; headers: Headers; body?: unknown };
/** fetch answering the start with a session, then each PUT with what `puts` says (one entry per PUT, in order). */
function youtube(puts: (Response | Error)[], start: Response = json({}, 200, { location: SESSION })) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ method: init.method ?? "GET", url, headers: new Headers(init.headers), body: init.body });
    if (init.method === "POST") return start;
    const next = puts.shift();
    if (!next) throw new Error("unexpected call");
    if (next instanceof Error) throw next;
    return next;
  }));
  return calls;
}

const bytes = (n: number) => {
  const reads: [number, number][] = [];
  return { reads, video: { bytes: n, contentType: "video/mp4", read: async (s: number, e: number) => (reads.push([s, e]), new Uint8Array(e - s)) } };
};
const upload = (over: Partial<YouTubeUpload> = {}): YouTubeUpload => ({
  title: "Oak table care", description: "Three steps.", tags: ["oak"], privacy: "unlisted", madeForKids: false, short: true, syntheticMedia: false,
  video: bytes(10).video, ...over,
});

describe("YouTube upload", () => {
  it("starts a resumable session with the post's settings, then sends the file in chunks", async () => {
    const v = bytes(CHUNK_BYTES * 2 + 5);
    const calls = youtube([incomplete(CHUNK_BYTES - 1), incomplete(CHUNK_BYTES * 2 - 1), json({ id: "vid1" }, 200)]);
    const keepGoing = vi.fn(async () => {});
    const res = await uploadVideo(upload({ video: v.video, syntheticMedia: true }), "tok", keepGoing);
    expect(res).toEqual({ externalId: "vid1", externalUrl: "https://www.youtube.com/shorts/vid1" });
    const start = calls[0];
    expect(start.url).toBe("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet%2Cstatus");
    expect(start.headers.get("authorization")).toBe("Bearer tok");
    expect(start.headers.get("x-upload-content-length")).toBe(String(CHUNK_BYTES * 2 + 5));
    expect(JSON.parse(start.body as string)).toEqual({
      snippet: { title: "Oak table care", description: "Three steps.\n\n#Shorts", tags: ["oak"], categoryId: "22" },
      status: { privacyStatus: "unlisted", selfDeclaredMadeForKids: false, containsSyntheticMedia: true },
    });
    expect(calls.slice(1).map((c) => c.headers.get("content-range"))).toEqual([
      `bytes 0-${CHUNK_BYTES - 1}/${CHUNK_BYTES * 2 + 5}`,
      `bytes ${CHUNK_BYTES}-${CHUNK_BYTES * 2 - 1}/${CHUNK_BYTES * 2 + 5}`,
      `bytes ${CHUNK_BYTES * 2}-${CHUNK_BYTES * 2 + 4}/${CHUNK_BYTES * 2 + 5}`,
    ]);
    // Memory stays at one chunk: every read is a chunk's range, never the file.
    expect(v.reads.every(([s, e]) => e - s <= CHUNK_BYTES)).toBe(true);
    // The liveness check runs before every chunk.
    expect(keepGoing).toHaveBeenCalledTimes(3);
  });

  it("links a normal video to its watch page and leaves its description alone", async () => {
    const calls = youtube([json({ id: "vid2" }, 201)]);
    const res = await uploadVideo(upload({ short: false, description: "Tour of the workshop." }), "tok");
    expect(res.externalUrl).toBe("https://www.youtube.com/watch?v=vid2");
    expect(JSON.parse(calls[0].body as string).snippet.description).toBe("Tour of the workshop.");
  });

  it("resends from where YouTube says it stopped", async () => {
    const v = bytes(CHUNK_BYTES + 10);
    const calls = youtube([incomplete(99), incomplete(CHUNK_BYTES - 1), json({ id: "v" })]);
    await uploadVideo(upload({ video: v.video }), "tok");
    expect(calls.slice(1).map((c) => c.headers.get("content-range"))).toEqual([
      `bytes 0-${CHUNK_BYTES - 1}/${CHUNK_BYTES + 10}`,
      `bytes 100-${CHUNK_BYTES + 9}/${CHUNK_BYTES + 10}`,
      `bytes ${CHUNK_BYTES}-${CHUNK_BYTES + 9}/${CHUNK_BYTES + 10}`,
    ]);
  });

  it("says when YouTube's quota or the channel's limit is used up, as a refusal (nothing posted)", async () => {
    youtube([], refusal(403, "quotaExceeded"));
    await expect(uploadVideo(upload(), "tok")).rejects.toThrow(/daily upload allowance.*Nothing was posted/);
    youtube([refusal(400, "uploadLimitExceeded")]);
    await expect(uploadVideo(upload(), "tok")).rejects.toThrow(/channel has reached its upload limit/);
  });

  it("turns a refused token into a 401 refusal, so the account is marked for reconnect", async () => {
    youtube([], refusal(401, "authError", "Invalid Credentials"));
    const e = await uploadVideo(upload(), "tok").catch((x) => x);
    expect(e).toBeInstanceOf(PublishRefused);
    expect(e.message).toMatch(/^401 /);
  });

  it("refuses (nothing posted) when the session can't start or a chunk before the last fails", async () => {
    youtube([], json({}, 503));
    await expect(uploadVideo(upload(), "tok")).rejects.toBeInstanceOf(PublishRefused);
    // A 5xx mid-upload: the status query says how much it has; it fails too, so we stop (nothing exists yet).
    youtube([json({}, 500), new Error("socket hang up")]);
    await expect(uploadVideo(upload({ video: bytes(CHUNK_BYTES + 1).video }), "tok")).rejects.toBeInstanceOf(PublishRefused);
  });

  it("asks the session after the last chunk fails: done counts as published", async () => {
    youtube([new Error("timeout"), json({ id: "late" }, 200)]);
    await expect(uploadVideo(upload(), "tok")).resolves.toMatchObject({ externalId: "late" });
  });

  it("an unanswered last chunk whose session can't be asked is unknown (the person checks)", async () => {
    youtube([json({}, 502), new Error("timeout")]);
    const e = await uploadVideo(upload(), "tok").catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e).not.toBeInstanceOf(PublishRefused);
  });

  it("stops before the next chunk when the attempt is no longer ours", async () => {
    const calls = youtube([incomplete(CHUNK_BYTES - 1)]);
    let n = 0;
    const keepGoing = async () => {
      if (++n === 2) throw new Error("stopped");
    };
    await expect(uploadVideo(upload({ video: bytes(CHUNK_BYTES + 1).video }), "tok", keepGoing)).rejects.toThrow("stopped");
    expect(calls).toHaveLength(2); // the start and the first chunk only
  });

  it("never sends the token or the file to a session outside googleapis.com", async () => {
    const calls = youtube([], json({}, 200, { location: "https://evil.example/upload" }));
    await expect(uploadVideo(upload(), "tok")).rejects.toBeInstanceOf(PublishRefused);
    expect(calls).toHaveLength(1);
  });

  it("leaves #Shorts out when it wouldn't fit the description", async () => {
    const calls = youtube([json({ id: "v" })]);
    await uploadVideo(upload({ description: "a".repeat(4995) }), "tok");
    expect(JSON.parse(calls[0].body as string).snippet.description).toBe("a".repeat(4995));
  });
});

describe("PUBLISHERS.YOUTUBE", () => {
  it("uploads the payload's video and checks the attempt before each chunk", async () => {
    youtube([json({ id: "v9" })]);
    const beforePublish = vi.fn(async () => {});
    const p: PostPayload = { text: "Three steps.", title: "", altText: "", link: null, imageUrl: null, imageUrls: [], videoUrl: null, boardId: null, beforePublish, youtube: upload() };
    await expect(PUBLISHERS.YOUTUBE!(p, { id: "UC1", token: "tok" })).resolves.toMatchObject({ externalId: "v9" });
    expect(beforePublish).toHaveBeenCalledTimes(1);
  });
  it("refuses a payload without its video", async () => {
    await expect(PUBLISHERS.YOUTUBE!({ text: "", title: "", altText: "", link: null, imageUrl: null, imageUrls: [], videoUrl: null, boardId: null }, { id: "UC1", token: "t" })).rejects.toBeInstanceOf(PublishRefused);
  });
});
