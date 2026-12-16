import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Storage: a 20-byte "video" read in ranges; every read is recorded.
const store = vi.hoisted(() => ({ reads: [] as [number, number][], size: 20 as number | null }));
vi.mock("@/server/storage/media", async (orig) => ({
  ...(await orig<object>()),
  mediaSize: vi.fn(async () => {
    if (store.size === null) throw new Error("NoSuchKey");
    return store.size;
  }),
  getMediaRange: vi.fn(async (_k: string, s: number, e: number) => (store.reads.push([s, e]), Buffer.alloc(e - s))),
  signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`),
}));

import { prisma } from "@/server/db/prisma";
import { encryptCredentials } from "@/server/crypto/credentials";
import { decryptCredentials } from "@/server/crypto/credentials";
import { RETRY } from "@/server/integrations/youtube";
import { executePublication, onPublishJobLost, packageHash, PublishingError, releaseState, schedulePublication, YOUTUBE_RESUMES } from "@/server/services/publishing";

RETRY.waitsMs = [0, 0, 0];

/** A YouTube post from approval to the channel, against a real database, with Google and storage stubbed. */
let ws: string;
let brand: string;
let userId: string;
let conn: string;

beforeAll(async () => {
  vi.stubEnv("CREDENTIALS_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64"));
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-youtube-publish" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  userId = (await prisma.user.create({ data: { email: "pub@youtube-publish.test", name: "Pub" } })).id;
  conn = (await prisma.integrationConnection.create({
    data: {
      workspaceId: ws, brandId: brand, provider: "YOUTUBE", externalAccountId: "UC1", displayName: "Bois", status: "ACTIVE", scopes: [], connectedByUserId: userId,
      encryptedCredentials: encryptCredentials({ accessToken: "yt-token", refreshToken: "rt" }, 1), credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 3_600_000),
    },
  })).id;
});
afterEach(() => {
  vi.unstubAllGlobals();
  store.reads = [];
  store.size = 20;
});

const scope = () => ({ workspaceId: ws, brandId: brand });
async function approvedPost(body: object = {}) {
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "Oak", channel: "YOUTUBE_VIDEO", status: "APPROVED" } });
  const version = await prisma.contentVersion.create({
    data: {
      contentItemId: item.id, version: 1, createdBy: userId,
      body: { hook: "", caption: "Three steps.", hashtags: ["#oak"], videoKey: `${ws}/${brand}/clip.mp4`, aiDisclosure: false, youtube: { title: "Oak table care", privacy: "unlisted", madeForKids: false, short: true, tags: ["oak"] }, ...body },
    },
  });
  await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: version.id, verdict: "APPROVED", userId, packageHash: packageHash(item, version) } });
  return item.id;
}
const schedule = (itemId: string, extra: object = {}) => schedulePublication({ ...scope(), userId, itemId, version: 1, connectionId: conn, ...extra });

function google(final: () => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    if (init.method === "POST") return new Response("{}", { status: 200, headers: { location: "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=u1" } });
    return final();
  }));
  return calls;
}

describe("publishing a YouTube post", () => {
  it("uploads the approved video with the approved settings and records the Short's link", async () => {
    const itemId = await approvedPost();
    const a = await schedule(itemId);
    expect(a.target).toMatchObject({ videoKey: `${ws}/${brand}/clip.mp4`, media: [], links: [] });
    const calls = google(() => new Response(JSON.stringify({ id: "vid1" }), { status: 200 }));
    await executePublication({ attemptId: a.id });
    const done = await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } });
    expect(done).toMatchObject({ status: "PUBLISHED", externalId: "vid1", externalUrl: "https://www.youtube.com/shorts/vid1", error: null });
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: itemId } })).status).toBe("PUBLISHED");
    const meta = JSON.parse(calls[0].init.body as string);
    expect(meta.snippet).toMatchObject({ title: "Oak table care", description: "Three steps.\n\n#oak\n\n#Shorts", tags: ["oak"] });
    expect(meta.status).toEqual({ privacyStatus: "unlisted", selfDeclaredMadeForKids: false, containsSyntheticMedia: false });
    expect(new Headers(calls[0].init.headers).get("authorization")).toBe("Bearer yt-token");
    expect(store.reads).toEqual([[0, 20]]);
  });

  it("a token turned away midway is refreshed and the upload goes on; the account isn't flagged", async () => {
    vi.stubEnv("GOOGLE_CLIENT_ID", "id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "s");
    const itemId = await approvedPost();
    const a = await schedule(itemId);
    const bearers: (string | null)[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.startsWith("https://oauth2.googleapis.com/token")) return new Response(JSON.stringify({ access_token: "fresh-token", expires_in: 3599 }), { status: 200 });
      if (init.method === "POST") return new Response("{}", { status: 200, headers: { location: SESSION } });
      const auth = new Headers(init.headers).get("authorization");
      bearers.push(auth);
      return auth === "Bearer fresh-token" ? new Response(JSON.stringify({ id: "vid-fresh" }), { status: 200 }) : new Response(JSON.stringify({ error: { code: 401, message: "Invalid Credentials" } }), { status: 401 });
    }));
    try {
      await executePublication({ attemptId: a.id });
      expect(bearers).toEqual(["Bearer yt-token", "Bearer fresh-token"]);
      expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: "PUBLISHED", externalId: "vid-fresh" });
      expect(await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn } })).toMatchObject({ status: "ACTIVE" });
    } finally {
      // The account as the other tests expect it (the refresh wrote the fresh token onto it).
      await prisma.integrationConnection.update({ where: { id: conn }, data: { status: "ACTIVE", lastError: null, encryptedCredentials: encryptCredentials({ accessToken: "yt-token", refreshToken: "rt" }, 1), tokenExpiresAt: new Date(Date.now() + 3_600_000) } });
      vi.unstubAllEnvs();
      vi.stubEnv("CREDENTIALS_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64"));
    }
  });

  it("a renewed token turned away too flags the account: it is the one stored now", async () => {
    const before = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn } });
    vi.stubEnv("GOOGLE_CLIENT_ID", "id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "s");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async (url: string) =>
      String(url).includes("oauth2.googleapis.com/token")
        ? new Response(JSON.stringify({ access_token: "fresh-token", expires_in: 3600 }), { status: 200 })
        : new Response(JSON.stringify({ error: { code: 401, message: "Invalid Credentials" } }), { status: 401 })));
    const a = await schedule(await approvedPost());
    await executePublication({ attemptId: a.id });
    const after = await prisma.integrationConnection.findUniqueOrThrow({ where: { id: conn } });
    expect(after.status).toBe("ERROR");
    expect(decryptCredentials<{ accessToken: string }>(after.encryptedCredentials!).accessToken).toBe("fresh-token");
    await prisma.integrationConnection.update({ where: { id: conn }, data: { status: "ACTIVE", problem: null, lastError: null, encryptedCredentials: before.encryptedCredentials, tokenExpiresAt: before.tokenExpiresAt } });
  });

  it("takes nothing but the approved video", async () => {
    const itemId = await approvedPost();
    await expect(schedule(itemId, { videoUrl: "https://x.example/v.mp4" })).rejects.toThrow(PublishingError);
    await expect(schedule(itemId, { mediaKeys: [`${ws}/${brand}/a.jpg`] })).rejects.toThrow(/own video/);
  });

  it("refuses a post whose video isn't this brand's", async () => {
    const itemId = await approvedPost({ videoKey: "other/brand/clip.mp4" });
    await expect(schedule(itemId)).rejects.toThrow(/no video/);
  });

  it("a quota refusal fails the attempt (nothing posted) and the post can be scheduled again", async () => {
    const itemId = await approvedPost();
    const a = await schedule(itemId);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { code: 403, message: "quota", errors: [{ reason: "quotaExceeded" }] } }), { status: 403 })));
    await executePublication({ attemptId: a.id });
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: "FAILED", error: expect.stringMatching(/allowance/) });
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: itemId } })).status).toBe("APPROVED");
    expect(store.reads).toEqual([]);
  });

  it("an unconfirmed end of upload is left for a person to check", async () => {
    const itemId = await approvedPost();
    const a = await schedule(itemId);
    google(() => {
      throw new Error("socket hang up");
    });
    await executePublication({ attemptId: a.id });
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: "PENDING_VERIFY" });
  });

  it("a missing file fails before anything is sent", async () => {
    const itemId = await approvedPost();
    const a = await schedule(itemId);
    store.size = null;
    const calls = google(() => new Response("{}"));
    await executePublication({ attemptId: a.id });
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: "FAILED", error: expect.stringMatching(/couldn't be read/) });
    expect(calls).toHaveLength(0);
  });

  it("shows the approver the video and asks for no link", async () => {
    const itemId = await approvedPost();
    const state = await releaseState(scope(), itemId, new Set(["publish.execute"]));
    expect(state).toMatchObject({ videoUrl: `https://signed.example/${ws}/${brand}/clip.mp4`, requirements: { provider: "YOUTUBE", needsVideo: false, maxImages: 0 } });
    expect(state.accounts).toEqual([{ id: conn, displayName: "Bois" }]);
  });
});

const SESSION = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=u1";
/** An attempt as a crash leaves it: PUBLISHING, its job gone, with (or without) its kept session. */
async function lostMidway(youtube?: { resumes: number }) {
  const itemId = await approvedPost();
  const a = await schedule(itemId);
  await prisma.publicationAttempt.update({
    where: { id: a.id },
    data: { status: "PUBLISHING", target: { ...(a.target as object), ...(youtube ? { youtube: { session: encryptCredentials(SESSION), resumes: youtube.resumes } } : {}) } },
  });
  return { itemId, attemptId: a.id };
}
const resumeJobs = (attemptId: string) => prisma.job.findMany({ where: { type: "content.publish", payload: { path: ["attemptId"], equals: attemptId }, idempotencyKey: { contains: ":resume:" } } });

describe("a YouTube upload whose job is lost midway", () => {
  it("keeps its session on the attempt, encrypted, before sending a byte", async () => {
    const itemId = await approvedPost();
    const a = await schedule(itemId);
    let kept: unknown = null;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
      if (init.method === "POST") return new Response("{}", { status: 200, headers: { location: SESSION } });
      kept ??= (await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } })).target;
      return new Response(JSON.stringify({ id: "v" }), { status: 200 });
    }));
    await executePublication({ attemptId: a.id });
    const y = (kept as { youtube: { session: string; resumes: number } }).youtube;
    expect(y.resumes).toBe(0);
    expect(y.session).not.toContain("googleapis");
    expect(decryptCredentials<string>(y.session)).toBe(SESSION);
  });

  it("is picked up again once, from where YouTube stopped, and published from the same session", async () => {
    const { itemId, attemptId } = await lostMidway({ resumes: 0 });
    await onPublishJobLost({ attemptId });
    await onPublishJobLost({ attemptId }); // the loss handled twice: still one pick-up
    const jobs = await resumeJobs(attemptId);
    expect(jobs.map((j) => j.payload)).toEqual([{ attemptId, resume: 1 }]);
    const calls: { method?: string; range: string | null }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit = {}) => {
      calls.push({ method: init.method, range: new Headers(init.headers).get("content-range") });
      if (new Headers(init.headers).get("content-range") === "bytes */20") return new Response(null, { status: 308, headers: { range: "bytes=0-9" } });
      return new Response(JSON.stringify({ id: "resumed" }), { status: 200 });
    }));
    await executePublication({ attemptId, resume: 1 });
    expect(calls).toEqual([{ method: "PUT", range: "bytes */20" }, { method: "PUT", range: "bytes 10-19/20" }]); // no new upload
    expect(store.reads).toEqual([[10, 20]]);
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: attemptId } })).toMatchObject({ status: "PUBLISHED", externalId: "resumed" });
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: itemId } })).status).toBe("PUBLISHED");
    // A stale pick-up of the same loss does nothing.
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("must not be called"); }));
    await executePublication({ attemptId, resume: 1 });
  });

  it("the runner it was taken from can't settle it: its stop is a no-op and the pick-up's PUBLISHED sticks", async () => {
    const itemId = await approvedPost();
    const a = await schedule(itemId);
    const job = await prisma.job.create({ data: { type: "content.publish", payload: { attemptId: a.id }, status: "RUNNING", leasedBy: "w0", leasedUntil: new Date(Date.now() + 600_000) } });
    // The first runner's chunk gets no answer; meanwhile its lease is lost and the upload is picked up again (resume 1).
    // Asked, the session says half is in, so the old runner goes round again, finds its lease gone and stops.
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit = {}) => {
      if (init.method === "POST") return new Response("{}", { status: 200, headers: { location: SESSION } });
      if (new Headers(init.headers).get("content-range") === "bytes */20") return new Response(null, { status: 308, headers: { range: "bytes=0-9" } });
      await prisma.job.update({ where: { id: job.id }, data: { leasedBy: "w1" } });
      await onPublishJobLost({ attemptId: a.id });
      throw new Error("socket hang up");
    }));
    await executePublication({ attemptId: a.id }, { jobId: job.id, leasedBy: "w0" });
    const mid = await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } });
    expect(mid).toMatchObject({ status: "PUBLISHING", target: { youtube: { resumes: 1 } } });
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: itemId } })).status).toBe("SCHEDULED");
    // The pick-up finishes the upload.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ id: "resumed" }), { status: 200 })));
    await executePublication({ attemptId: a.id, resume: 1 });
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: "PUBLISHED", externalId: "resumed" });
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: itemId } })).status).toBe("PUBLISHED");
  });

  it("whose session can't be asked is left for a person to check", async () => {
    const { attemptId } = await lostMidway({ resumes: 0 });
    await onPublishJobLost({ attemptId });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    await executePublication({ attemptId, resume: 1 });
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: attemptId } })).toMatchObject({ status: "PENDING_VERIFY" });
  });

  it("past its pick-ups, is left for a person to check", async () => {
    const { attemptId } = await lostMidway({ resumes: YOUTUBE_RESUMES });
    await onPublishJobLost({ attemptId, resume: YOUTUBE_RESUMES }); // the last pick-up was lost too
    expect(await resumeJobs(attemptId)).toEqual([]);
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: attemptId } })).toMatchObject({ status: "PENDING_VERIFY" });
  });

  it("lost while its runner keeps the session (after the loss read it, before it wrote): picked up, not failed", async () => {
    const { attemptId } = await lostMidway();
    const read = prisma.publicationAttempt.findFirst.bind(prisma.publicationAttempt);
    const spy = vi.spyOn(prisma.publicationAttempt, "findFirst").mockImplementationOnce((async (args: never) => {
      const row = await read(args);
      // The runner stores the session now: updatedAt moves, so the loss's write finds no row.
      await prisma.publicationAttempt.update({ where: { id: attemptId }, data: { target: { ...(row!.target as object), youtube: { session: encryptCredentials(SESSION), resumes: 0 } } } });
      return row;
    }) as never);
    try {
      await onPublishJobLost({ attemptId });
    } finally {
      spy.mockRestore();
    }
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: attemptId } })).toMatchObject({ status: "PUBLISHING", target: { youtube: { resumes: 1 } } });
    expect((await resumeJobs(attemptId)).map((j) => j.payload)).toEqual([{ attemptId, resume: 1 }]);
  });

  it("lost before its session was kept sent nothing: failed, and the post can go again", async () => {
    const { itemId, attemptId } = await lostMidway();
    await onPublishJobLost({ attemptId });
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: attemptId } })).toMatchObject({ status: "FAILED", error: expect.stringMatching(/Nothing was posted/) });
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: itemId } })).status).toBe("APPROVED");
  });
});
