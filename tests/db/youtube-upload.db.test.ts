import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Storage: objects in memory with an ETag; ranged reads and copies honour If-Match. Every read is recorded.
const store = vi.hoisted(() => ({ objects: new Map<string, { bytes: Buffer; etag: string }>(), reads: [] as [number, number][], copies: [] as string[], announced: 0 }));
vi.mock("@/server/storage/media", async (orig) => ({
  ...(await orig<object>()),
  presignedPut: vi.fn(async (key: string) => `https://storage.example/${key}?signed`),
  mediaHead: vi.fn(async (key: string) => {
    const o = store.objects.get(key);
    if (!o) throw new Error("NotFound");
    return { bytes: store.announced || o.bytes.length, etag: o.etag };
  }),
  getMediaRange: vi.fn(async (key: string, s: number, e: number, ifMatch?: string) => {
    const o = store.objects.get(key)!;
    if (ifMatch && ifMatch !== o.etag) throw new Error("PreconditionFailed");
    store.reads.push([s, e]);
    return new Uint8Array(o.bytes.subarray(s, e));
  }),
  copyMedia: vi.fn(async (from: string, to: string, _type: string, ifMatch: string) => {
    const o = store.objects.get(from)!;
    if (o.etag !== ifMatch) throw new Error("PreconditionFailed");
    store.copies.push(to);
    store.objects.set(to, o);
  }),
  deleteMedia: vi.fn(async (key: string) => void store.objects.delete(key)),
  signedMediaUrl: vi.fn(async (key: string) => `https://signed.example/${key}`),
}));

import { prisma } from "@/server/db/prisma";
import { createYouTubeUploadSlot, REEL_UPLOAD_KIND, verifyYouTubeUpload } from "@/server/youtube/uploads";
import { verifyUpload } from "@/server/stories/uploads";
import { createYouTubePost } from "@/server/youtube/posts";
import { PublishingError } from "@/server/services/publishing";
import { mp4 } from "../fixtures/mp4";

/** The YouTube upload path against a real database: a 2 GB cap, measured from the container, never read whole. */
let scope: { workspaceId: string; brandId: string; userId: string };

beforeAll(async () => {
  const ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-youtube-upload" } })).id;
  const brandId = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  const userId = (await prisma.user.create({ data: { email: "up@youtube-upload.test", name: "Up" } })).id;
  scope = { workspaceId: ws, brandId, userId };
});
afterEach(() => {
  store.reads = [];
  store.copies = [];
  store.announced = 0;
});

/** A slot, then the browser's PUT (into the fake storage). */
async function uploaded(file: Buffer, contentType = "video/mp4", kind?: typeof REEL_UPLOAD_KIND) {
  const slot = await createYouTubeUploadSlot(scope, { contentType, bytes: file.length, rightsConfirmed: true }, kind);
  const row = await prisma.mediaUpload.findUniqueOrThrow({ where: { id: slot.uploadId } });
  store.objects.set(row.key, { bytes: file, etag: `"${row.id}"` });
  return { slot, key: row.key };
}

describe("YouTube upload slot", () => {
  it("takes up to 2 GB of MP4 or MOV, as its own kind, and signs a PUT straight to storage", async () => {
    const slot = await createYouTubeUploadSlot(scope, { contentType: "video/quicktime", bytes: 2_000_000_000, rightsConfirmed: true });
    expect(slot.url).toMatch(/^https:\/\/storage\.example\/.+\/uploads\/[0-9a-f-]+\.mov\?signed$/);
    expect(await prisma.mediaUpload.findUniqueOrThrow({ where: { id: slot.uploadId } })).toMatchObject({ kind: "youtube", status: "PENDING", bytes: 2_000_000_000 });
    await expect(createYouTubeUploadSlot(scope, { contentType: "video/mp4", bytes: 2_000_000_001, rightsConfirmed: true })).rejects.toThrow(/2 GB/);
    await expect(createYouTubeUploadSlot(scope, { contentType: "image/png", bytes: 10, rightsConfirmed: true })).rejects.toThrow(/MP4 or MOV/);
    await expect(createYouTubeUploadSlot(scope, { contentType: "video/mp4", bytes: 10, rightsConfirmed: false as true })).rejects.toThrow(/rights/);
  });
});

describe("checking a YouTube upload", () => {
  it("measures a 40-minute landscape video from its header, keeps it and makes it a normal video", async () => {
    const file = mp4({ seconds: 2400, width: 1920, height: 1080 });
    const { slot, key } = await uploaded(file);
    const res = await verifyYouTubeUpload(scope, slot.uploadId);
    expect(res).toMatchObject({ status: "VERIFIED", durationSec: 2400, width: 1920, height: 1080, short: false });
    const row = await prisma.mediaUpload.findUniqueOrThrow({ where: { id: slot.uploadId } });
    expect(row).toMatchObject({ status: "VERIFIED", durationSec: 2400, width: 1920, height: 1080, hasAudio: true });
    expect(row.key).toMatch(new RegExp(`^${scope.workspaceId}/${scope.brandId}/[0-9a-f-]+\\.mp4$`));
    expect(store.copies).toEqual([row.key]);
    expect(store.objects.has(key)).toBe(false); // the unchecked upload is gone
    // Only small header reads and the index, never the whole file in one go.
    expect(Math.max(...store.reads.map(([s, e]) => e - s))).toBeLessThan(file.length);
    // And it can be a YouTube post.
    const post = await createYouTubePost(scope, { title: "Workshop tour", description: "A long one.", privacy: "public", madeForKids: false, tags: [], source: { kind: "upload", id: slot.uploadId } });
    const v = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: post.item.id } });
    expect(v.body).toMatchObject({ videoKey: row.key, youtube: { short: false } });
  });

  it("a vertical video of 3 minutes or less is a Short", async () => {
    const { slot } = await uploaded(mp4({ seconds: 180, width: 1080, height: 1920 }));
    expect(await verifyYouTubeUpload(scope, slot.uploadId)).toMatchObject({ status: "VERIFIED", short: true });
  });

  it("refuses a video over 60 minutes, and deletes it", async () => {
    const { slot, key } = await uploaded(mp4({ seconds: 3601, width: 1920, height: 1080 }));
    expect(await verifyYouTubeUpload(scope, slot.uploadId)).toMatchObject({ status: "REJECTED", reason: expect.stringMatching(/60 minutes/) });
    expect(store.objects.has(key)).toBe(false);
    expect(store.copies).toEqual([]);
    await expect(verifyYouTubeUpload(scope, slot.uploadId)).rejects.toThrow(PublishingError); // used once
  });

  it("refuses what it can't measure, and a file of another size than announced", async () => {
    const { slot } = await uploaded(Buffer.concat([Buffer.from("not a video at all, honestly"), Buffer.alloc(100)]));
    expect(await verifyYouTubeUpload(scope, slot.uploadId)).toMatchObject({ status: "REJECTED", code: "youtube.unreadable" });
    const other = await uploaded(mp4({ seconds: 60, width: 1920, height: 1080 }));
    store.announced = 12345;
    expect(await verifyYouTubeUpload(scope, other.slot.uploadId)).toMatchObject({ status: "REJECTED", code: "youtube.uploadSize" });
  });

  it("is never taken by the story check (which reads a file whole) nor offered as a story frame", async () => {
    const { slot } = await uploaded(mp4({ seconds: 60, width: 1920, height: 1080 }));
    await expect(verifyUpload(scope, slot.uploadId)).rejects.toThrow(/not found/i);
    expect((await prisma.mediaUpload.findUniqueOrThrow({ where: { id: slot.uploadId } })).status).toBe("PENDING");
  });
});

describe("a reel's video (kind reel): Instagram's Reel limits, checked at upload", () => {
  // Ten slots an hour per brand, shared with the YouTube uploads above.
  beforeEach(() => prisma.rateLimitBucket.deleteMany({}));
  it("takes a vertical clip of 3 s to 15 min, kept as a reel upload", async () => {
    const { slot } = await uploaded(mp4({ seconds: 15, width: 1080, height: 1920 }), "video/mp4", REEL_UPLOAD_KIND);
    expect(await verifyYouTubeUpload(scope, slot.uploadId, REEL_UPLOAD_KIND)).toMatchObject({ status: "VERIFIED", key: expect.stringMatching(/\.mp4$/) });
    expect(await prisma.mediaUpload.findUniqueOrThrow({ where: { id: slot.uploadId } })).toMatchObject({ kind: "reel", status: "VERIFIED" });
  });

  it("refuses a file over 300 MB before any upload", async () => {
    await expect(createYouTubeUploadSlot(scope, { contentType: "video/mp4", bytes: 300_000_001, rightsConfirmed: true }, REEL_UPLOAD_KIND)).rejects.toThrow(/300 MB/);
    await expect(createYouTubeUploadSlot(scope, { contentType: "image/jpeg", bytes: 10, rightsConfirmed: true }, REEL_UPLOAD_KIND)).rejects.toThrow(/MP4 or MOV/);
  });

  it.each([
    [{ seconds: 2, width: 1080, height: 1920 }, /at least 3 seconds/],
    [{ seconds: 901, width: 1080, height: 1920 }, /up to 15 minutes/],
    [{ seconds: 30, width: 3840, height: 2160 }, /1920 pixels wide/],
  ])("refuses %j and deletes it", async (clip, reason) => {
    const { slot, key } = await uploaded(mp4(clip), "video/mp4", REEL_UPLOAD_KIND);
    expect(await verifyYouTubeUpload(scope, slot.uploadId, REEL_UPLOAD_KIND)).toMatchObject({ status: "REJECTED", code: "youtube.clip", reason: expect.stringMatching(reason) });
    expect(store.objects.has(key)).toBe(false);
  });

  it("a reel upload isn't checked as a YouTube one, nor the other way round", async () => {
    const reel = await uploaded(mp4({ seconds: 15, width: 1080, height: 1920 }), "video/mp4", REEL_UPLOAD_KIND);
    await expect(verifyYouTubeUpload(scope, reel.slot.uploadId)).rejects.toThrow(/not found/i);
    const yt = await uploaded(mp4({ seconds: 15, width: 1080, height: 1920 }));
    await expect(verifyYouTubeUpload(scope, yt.slot.uploadId, REEL_UPLOAD_KIND)).rejects.toThrow(/not found/i);
  });
});
