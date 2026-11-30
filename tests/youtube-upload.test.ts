import { afterEach, describe, expect, it, vi } from "vitest";
import { PUBLISHERS, PublishRefused, type PostPayload } from "@/server/integrations/publishers";
import { ProviderError } from "@/server/integrations/providers";
import { CHUNK_BYTES, RETRY, uploadVideo, type YouTubeUpload } from "@/server/integrations/youtube";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";

RETRY.waitsMs = [0, 0, 0]; // no real waits between retries here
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

describe("YouTube upload: long files, blips and a job lost midway", () => {
  it("sends a 2 GB file as 256 chunks, checking the attempt before each", async () => {
    const total = 256 * CHUNK_BYTES;
    const block = new Uint8Array(CHUNK_BYTES);
    let reads = 0;
    const video = { bytes: total, contentType: "video/mp4", read: async (s: number, e: number) => (reads++, block.subarray(0, e - s)) };
    let at = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit = {}) => {
      if (init.method === "POST") return json({}, 200, { location: SESSION });
      at += CHUNK_BYTES;
      return at >= total ? json({ id: "long" }) : incomplete(at - 1);
    }));
    const keepGoing = vi.fn(async () => {});
    await expect(uploadVideo(upload({ video, short: false }), "tok", keepGoing)).resolves.toMatchObject({ externalId: "long" });
    expect(keepGoing).toHaveBeenCalledTimes(256);
    expect(reads).toBe(256);
  });

  it("keeps the session before the first byte, and sends nothing when it can't be kept", async () => {
    const order: string[] = [];
    const calls = youtube([json({ id: "v" })]);
    await uploadVideo(upload({ session: { save: async (url) => void order.push(`save ${url}`) } }), "tok");
    expect(order).toEqual([`save ${SESSION}`]);
    expect(calls.map((c) => c.method)).toEqual(["POST", "PUT"]);
    const refused = youtube([json({ id: "v" })]);
    await expect(uploadVideo(upload({ session: { save: async () => { throw new Error("stopped"); } } }), "tok")).rejects.toThrow("stopped");
    expect(refused.map((c) => c.method)).toEqual(["POST"]);
  });

  it("picks a kept session up where YouTube stopped, never starting a second upload", async () => {
    const v = bytes(CHUNK_BYTES * 2 + 1);
    const calls = youtube([incomplete(CHUNK_BYTES - 1), incomplete(CHUNK_BYTES * 2 - 1), json({ id: "same" })]);
    await expect(uploadVideo(upload({ video: v.video, session: { resumeFrom: SESSION } }), "tok")).resolves.toMatchObject({ externalId: "same" });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(calls.map((c) => c.headers.get("content-range"))).toEqual([
      `bytes */${CHUNK_BYTES * 2 + 1}`,
      `bytes ${CHUNK_BYTES}-${CHUNK_BYTES * 2 - 1}/${CHUNK_BYTES * 2 + 1}`,
      `bytes ${CHUNK_BYTES * 2}-${CHUNK_BYTES * 2}/${CHUNK_BYTES * 2 + 1}`,
    ]);
  });

  it("a kept session that already finished is published without sending anything", async () => {
    const calls = youtube([json({ id: "done-before" }, 200)]);
    await expect(uploadVideo(upload({ session: { resumeFrom: SESSION } }), "tok")).resolves.toMatchObject({ externalId: "done-before" });
    expect(calls).toHaveLength(1);
  });

  it("a kept session that can't be asked is unknown, never 'nothing posted'", async () => {
    youtube([json({}, 404), json({}, 404), json({}, 404), json({}, 404)]);
    const e = await uploadVideo(upload({ session: { resumeFrom: SESSION } }), "tok").catch((x) => x);
    expect(e).toBeInstanceOf(ProviderError);
    expect(e).not.toBeInstanceOf(PublishRefused);
    await expect(uploadVideo(upload({ session: { resumeFrom: "https://evil.example/u" } }), "tok")).rejects.toBeInstanceOf(ProviderError);
  });

  it("rides out a blip: a 503 whose status can't be read at first, then can", async () => {
    const v = bytes(CHUNK_BYTES + 1);
    youtube([json({}, 503), new Error("reset"), incomplete(CHUNK_BYTES - 1), json({ id: "ok" })]);
    await expect(uploadVideo(upload({ video: v.video }), "tok")).resolves.toMatchObject({ externalId: "ok" });
  });

  it("reads a chunk again when storage fails once", async () => {
    let n = 0;
    const video = { bytes: 10, contentType: "video/mp4", read: async (s: number, e: number) => {
      if (n++ === 0) throw new Error("storage blip");
      return new Uint8Array(e - s);
    } };
    youtube([json({ id: "ok" })]);
    await expect(uploadVideo(upload({ video }), "tok")).resolves.toMatchObject({ externalId: "ok" });
  });
});

describe("YouTube upload: the access running out midway", () => {
  /** current: the token for the next call (a refresh near expiry happens behind it); renew: a forced refresh after a 401. */
  const access = (current: string[], renew: () => Promise<string>) => {
    const tokens = [...current];
    return { current: vi.fn(async () => (tokens.length > 1 ? tokens.shift()! : tokens[0]!)), renew: vi.fn(renew) };
  };
  const bearer = (c: Call) => c.headers.get("authorization");

  it("asks for the current token before each chunk, so a long upload outlives the one it started with", async () => {
    const v = bytes(CHUNK_BYTES * 2);
    const calls = youtube([incomplete(CHUNK_BYTES - 1), json({ id: "v" })]);
    const a = access(["tok1", "tok2"], async () => "never");
    await uploadVideo(upload({ video: v.video, access: a }), "tok1");
    expect(calls.map(bearer)).toEqual(["Bearer tok1", "Bearer tok1", "Bearer tok2"]);
    expect(a.renew).not.toHaveBeenCalled();
  });

  it("a pick-up asks its kept session with the token it was given: a refresh failing first can't call it 'nothing posted'", async () => {
    youtube([json({ id: "done" })]);
    const a = { current: vi.fn(async (): Promise<string> => { throw new Error("db down"); }), renew: vi.fn(async () => "x") };
    await expect(uploadVideo(upload({ session: { resumeFrom: SESSION }, access: a }), "tok1")).resolves.toMatchObject({ externalId: "done" });
    expect(a.current).not.toHaveBeenCalled();
  });

  it("the current token can't be read before a chunk (a database blip): the one in hand carries on", async () => {
    const v = bytes(CHUNK_BYTES * 2);
    const calls = youtube([incomplete(CHUNK_BYTES - 1), json({ id: "v" })]);
    const a = { current: vi.fn(async (): Promise<string> => { throw new Error("pool timeout"); }), renew: vi.fn(async () => "never") };
    await expect(uploadVideo(upload({ video: v.video, access: a }), "tok1")).resolves.toMatchObject({ externalId: "v" });
    expect(calls.map(bearer)).toEqual(["Bearer tok1", "Bearer tok1", "Bearer tok1"]);
  });

  it("the platform refuses the refresh before a chunk: a 401 refusal, nothing more sent", async () => {
    const v = bytes(CHUNK_BYTES * 2);
    const calls = youtube([incomplete(CHUNK_BYTES - 1), json({ id: "v" })]);
    const a = { current: vi.fn(async (): Promise<string> => { throw new ReconnectNeeded("refused"); }), renew: vi.fn(async () => "never") };
    const e = await uploadVideo(upload({ video: v.video, access: a }), "tok1").catch((x) => x);
    expect(e).toBeInstanceOf(PublishRefused);
    expect(e.message).toMatch(/^401 /);
    expect(calls).toHaveLength(1); // the session was started; no chunk went
  });

  it("a 401 on a chunk gets one fresh token and the same chunk again; the upload goes on", async () => {
    const v = bytes(CHUNK_BYTES * 2);
    const calls = youtube([incomplete(CHUNK_BYTES - 1), refusal(401, "authError"), json({ id: "v" })]);
    const res = await uploadVideo(upload({ video: v.video, access: access(["tok1"], async () => "tok2") }), "tok1");
    expect(res.externalId).toBe("v");
    expect(calls.slice(1).map((c) => [bearer(c), c.headers.get("content-range")])).toEqual([
      ["Bearer tok1", `bytes 0-${CHUNK_BYTES - 1}/${CHUNK_BYTES * 2}`],
      ["Bearer tok1", `bytes ${CHUNK_BYTES}-${CHUNK_BYTES * 2 - 1}/${CHUNK_BYTES * 2}`],
      ["Bearer tok2", `bytes ${CHUNK_BYTES}-${CHUNK_BYTES * 2 - 1}/${CHUNK_BYTES * 2}`],
    ]);
  });

  it("a 401 the fresh token gets too is a 401 refusal (the account is marked for reconnect)", async () => {
    youtube([refusal(401, "authError"), refusal(401, "authError")]);
    const e = await uploadVideo(upload({ access: access(["tok1"], async () => "tok2") }), "tok1").catch((x) => x);
    expect(e).toBeInstanceOf(PublishRefused);
    expect(e.message).toMatch(/^401 /);
  });

  it("a refresh the platform refuses is a 401 refusal too", async () => {
    youtube([refusal(401, "authError")]);
    const e = await uploadVideo(upload({ access: access(["tok1"], async () => { throw new ReconnectNeeded("refused"); }) }), "tok1").catch((x) => x);
    expect(e).toBeInstanceOf(PublishRefused);
    expect(e.message).toMatch(/^401 /);
  });

  it("a refresh that fails for any other reason (a database blip) leaves the account alone", async () => {
    youtube([refusal(401, "authError")]);
    const e = await uploadVideo(upload({ access: access(["tok1"], async () => { throw new Error("pool timeout"); }) }), "tok1").catch((x) => x);
    expect(e).toBeInstanceOf(PublishRefused);
    expect(e.message).not.toMatch(/^401 |access token|OAuthException/i);
  });

  it("no fresh token to be had (the refresh couldn't be made): a plain refusal, nothing posted, the account left alone", async () => {
    youtube([refusal(401, "authError")]);
    const e = await uploadVideo(upload({ access: access(["tok1"], async () => "tok1") }), "tok1").catch((x) => x);
    expect(e).toBeInstanceOf(PublishRefused);
    expect(e.message).not.toMatch(/^401 |access token|OAuthException/i);
    expect(e.message).toMatch(/Nothing was posted/);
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
