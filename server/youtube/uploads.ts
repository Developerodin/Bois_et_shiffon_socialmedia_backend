import { randomUUID } from "node:crypto";
import { prisma } from "@/server/db/prisma";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { PublishingError } from "@/server/services/publishing";
import { copyMedia, deleteMedia, getMediaRange, mediaHead, mediaKey, presignedPut, signedMediaUrl } from "@/server/storage/media";
import { probeMp4, ProbeRefused } from "@/server/youtube/mp4-probe";
import { REEL_LIMITS, reelClipProblem, YOUTUBE_LIMITS, youtubeClipProblem, youtubeShort } from "@/shared";

/**
 * A clip uploaded for YouTube: up to 2 GB and 60 minutes, apart from the story upload (100 MB / 3 min, read whole and
 * checked with ffprobe). The browser PUTs the file straight to storage on a presigned URL (one PUT: S3 takes up to 5 GB
 * that way); the check never reads the file into memory: HEAD for its size, the container header for its length and
 * picture (mp4-probe.ts), then a server-side copy to its final key, all pinned to the ETag that was checked, so a file
 * swapped after the check fails the copy instead of slipping through.
 * Rows are `kind: "youtube"`: the story picker, story frames and task attachments take only "photo" and "video", and
 * the story check refuses them (it reads a file whole).
 * ponytail: one PUT has no resume; a dropped 2 GB upload starts over. S3 multipart (presigned parts) if that bites.
 */
type Scope = { workspaceId: string; brandId: string; userId: string };
const TYPES: Record<string, string> = { "video/mp4": "mp4", "video/quicktime": "mov" };
/** S3 checks the signature when the PUT starts, so this only bounds when it may start; a 2 GB upload may run longer. */
const PUT_SECONDS = 3600;
const SLOTS_PER_HOUR = 10;
export const YOUTUBE_UPLOAD_KIND = "youtube";
/**
 * The same path for a non-Studio Reel's video, with Instagram's Reel rule (REEL_LIMITS, shared/content-limits.ts)
 * instead of YouTube's: a "reel" row is the only kind a Reel's draft can name (publishing.ts clipProblem).
 * A Facebook Reel's clip comes this way too; Facebook's own rule (facebookReelProblem) is asked where the clip is used.
 */
export const REEL_UPLOAD_KIND = "reel";
type Kind = typeof YOUTUBE_UPLOAD_KIND | typeof REEL_UPLOAD_KIND;
const RULE: Record<Kind, { bytesMax: number; tooLarge: string; problem: typeof youtubeClipProblem }> = {
  youtube: { bytesMax: YOUTUBE_LIMITS.uploadBytesMax, tooLarge: "That video is too large (up to 2 GB).", problem: youtubeClipProblem },
  reel: { bytesMax: REEL_LIMITS.uploadBytesMax, tooLarge: "That video is too large for a reel (up to 300 MB).", problem: reelClipProblem },
};

export async function createYouTubeUploadSlot(scope: Scope, input: { contentType: string; bytes: number; rightsConfirmed: true }, kind: Kind = YOUTUBE_UPLOAD_KIND) {
  const { workspaceId, brandId, userId } = scope;
  if (input.rightsConfirmed !== true) throw new PublishingError("Confirm you have the rights to post this video.", 400, "youtube.rights");
  const ext = TYPES[input.contentType];
  if (!ext) throw new PublishingError("Videos can be MP4 or MOV.", 400, "youtube.type");
  if (!Number.isInteger(input.bytes) || input.bytes <= 0) throw new PublishingError("The file is empty.", 400, "youtube.type");
  if (input.bytes > RULE[kind].bytesMax) throw new PublishingError(RULE[kind].tooLarge, 413, "youtube.tooLarge");
  if (!(await hitRateLimit(`youtube-upload:${brandId}`, SLOTS_PER_HOUR, 3_600_000)).allowed) {
    throw new PublishingError("Too many uploads this hour. Try again later.", 429, "youtube.uploadLimit");
  }
  const file = `${randomUUID()}.${ext}`;
  // mediaKey validates the tenant segments and the name; the uploads/ folder keeps unchecked files apart.
  const key = mediaKey(scope, file).replace(/[^/]+$/, `uploads/${file}`);
  const url = await presignedPut(key, input.contentType, input.bytes, PUT_SECONDS);
  const row = await prisma.mediaUpload.create({
    data: { workspaceId, brandId, key, kind, status: "PENDING", bytes: input.bytes, rightsConfirmedBy: userId, rightsConfirmedAt: new Date(), createdBy: userId },
  });
  return { uploadId: row.id, url, headers: { "Content-Type": input.contentType } };
}

class Reject extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}
/** `key`: where the checked clip is kept, which a reel's draft names (saveDraft's videoKey). */
type Verified = { status: "VERIFIED"; key: string; durationSec: number; width: number; height: number; short: boolean; previewUrl: string };
type Rejected = { status: "REJECTED"; reason: string; code: string };

/** The browser has finished its PUT: measure the file and keep it, or refuse it (and delete it). */
export async function verifyYouTubeUpload(scope: Scope, uploadId: string, kind: Kind = YOUTUBE_UPLOAD_KIND): Promise<Verified | Rejected> {
  const { workspaceId, brandId } = scope;
  const claimed = await prisma.mediaUpload.updateMany({
    where: { id: uploadId, workspaceId, brandId, kind, status: "PENDING" },
    data: { status: "REJECTED", reason: "checking" },
  });
  if (claimed.count !== 1) {
    const exists = await prisma.mediaUpload.findFirst({ where: { id: uploadId, workspaceId, brandId, kind }, select: { id: true } });
    if (!exists) throw new PublishingError("Upload not found.", 404, "youtube.upload");
    throw new PublishingError("That upload was already used.", 409, "youtube.uploadState");
  }
  const row = await prisma.mediaUpload.findFirstOrThrow({ where: { id: uploadId, workspaceId, brandId } });
  const ext = row.key.split(".").pop()!;
  let finalKey: string | undefined;
  try {
    const head = await mediaHead(row.key).catch(() => {
      throw new Reject("The video didn't arrive. Upload it again.", "youtube.uploadMissing");
    });
    if (head.bytes !== row.bytes) throw new Reject("The video isn't the size that was announced.", "youtube.uploadSize");
    const meta = await probeMp4(head.bytes, (s, e) => getMediaRange(row.key, s, e, head.etag)).catch((e: unknown) => {
      throw e instanceof ProbeRefused ? new Reject(e.message, "youtube.unreadable") : e;
    });
    const problem = RULE[kind].problem(meta);
    if (problem) throw new Reject(problem, "youtube.clip");
    finalKey = mediaKey(scope, `${randomUUID()}.${ext}`);
    await copyMedia(row.key, finalKey, ext === "mov" ? "video/quicktime" : "video/mp4", head.etag);
    await deleteMedia(row.key).catch(() => {});
    await prisma.mediaUpload.update({
      where: { id: row.id },
      data: { status: "VERIFIED", key: finalKey, reason: null, width: meta.width, height: meta.height, durationSec: meta.durationSec, hasAudio: meta.audioTracks > 0 },
    });
    return {
      status: "VERIFIED", key: finalKey, durationSec: meta.durationSec, width: meta.width, height: meta.height,
      short: youtubeShort({ width: meta.width, height: meta.height, seconds: meta.durationSec }), previewUrl: await signedMediaUrl(finalKey),
    };
  } catch (e) {
    const reject = e instanceof Reject ? e : new Reject("That video couldn't be checked. Try again.", "youtube.uploadCheck");
    if (!(e instanceof Reject)) console.error("[youtube] upload check failed", e instanceof Error ? e.message : e);
    await deleteMedia(row.key).catch(() => {});
    if (finalKey) await deleteMedia(finalKey).catch(() => {}); // copied but the row update failed: no orphan
    await prisma.mediaUpload.update({ where: { id: row.id }, data: { status: "REJECTED", reason: reject.message } });
    return { status: "REJECTED", reason: reject.message, code: reject.code };
  }
}
