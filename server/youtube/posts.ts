import { recordDateChange } from "@/server/services/date-history";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { needsAiDisclosure, postText } from "@/server/content/post-text";
import { tellWaiting } from "@/server/notifications/post-steps";
import { itemForRequest, ownVideoKey, PublishingError, requestLockKey, saidOn, TX, withChosen } from "@/server/services/publishing";
import { NEW_POST_CHANNELS, youtubeProblem, youtubeShort, type YouTubePrivacy, type YouTubeSettings } from "@/shared";

type Scope = { workspaceId: string; brandId: string; userId: string };
/** The video a YouTube post uploads: a Studio reel's rendered MP4, or a clip uploaded through the upload slot (VERIFIED). */
export type YouTubeSource = { kind: "reel" | "upload"; id: string };
export type NewYouTubePost = {
  title: string;
  description: string;
  privacy: YouTubePrivacy;
  madeForKids: boolean;
  tags: string[];
  source: YouTubeSource;
  /** withChosen. */
  productId?: string;
  requestId?: string;
  scheduledFor?: Date;
};

type Video = { key: string; short: boolean; productIds: string[]; aiDisclosure: boolean; language?: string };

/**
 * The source's video, looked up by id within this brand only (another brand's reel or upload is "not found"). A Short
 * is what YouTube will make of it (youtubeShort): a Studio reel always is; an upload's measured shape and length
 * (verifyUpload) decide. An AI presenter or cloned voice in a reel carries its disclosure over.
 */
export async function youtubeVideo(scope: Omit<Scope, "userId">, source: YouTubeSource): Promise<Video> {
  if (source.kind === "reel") {
    const reel = await prisma.contentItem.findFirst({
      where: { id: source.id, workspaceId: scope.workspaceId, brandId: scope.brandId, studio: true },
      select: { productIds: true, versions: { orderBy: { version: "desc" }, take: 1, select: { body: true } } },
    });
    if (!reel) throw new PublishingError("Reel not found", 404, "youtube.source");
    const body = (reel.versions[0]?.body ?? {}) as { videoKey?: string; presenter?: string; voice?: string; language?: string };
    if (!body.videoKey || !ownVideoKey(scope, body.videoKey)) throw new PublishingError("This reel has no video yet. Make it in Reels first.", 400, "youtube.noVideo");
    // Always a Short: rendered 1080×1920 (render.ts), at most REEL_SCENES.max scenes of 15 s (plan.ts clipSeconds) = 90 s.
    return { key: body.videoKey, short: true, productIds: reel.productIds, aiDisclosure: needsAiDisclosure(body), ...(body.language ? { language: body.language } : {}) };
  }
  // A YouTube upload (up to 2 GB / 60 min, youtube/uploads.ts) or a story clip (100 MB / 3 min).
  const up = await prisma.mediaUpload.findFirst({ where: { id: source.id, workspaceId: scope.workspaceId, brandId: scope.brandId, status: "VERIFIED", kind: { in: ["video", "youtube"] } } });
  if (!up || !ownVideoKey(scope, up.key)) throw new PublishingError("Upload not found", 404, "youtube.source");
  return { key: up.key, short: youtubeShort({ width: up.width ?? 0, height: up.height ?? 0, seconds: up.durationSec ?? 0 }), productIds: [], aiDisclosure: false };
}

/**
 * A YouTube post from New post: the item and its first version (by the person) in one transaction, waiting for
 * approval at once, as any post a person writes (draft-author.ts). The video, the Short flag and the disclosure come from the source, never the
 * request. requestId and scheduledFor as createWrittenPost (one request-id space with the other New post channels).
 */
export async function createYouTubePost(scope: Scope, input: NewYouTubePost): Promise<{ item: { id: string }; version: number; repeated: boolean }> {
  if (input.scheduledFor && input.scheduledFor.getTime() < Date.now() - 60_000) throw new PublishingError("Pick a time in the future", 400);
  const video = await youtubeVideo(scope, input.source);
  const { productIds } = await withChosen(scope, video.productIds, input.productId);
  const youtube: YouTubeSettings = { title: input.title.trim(), privacy: input.privacy, madeForKids: input.madeForKids, short: video.short, tags: [...new Set(input.tags.map((t) => t.trim()))] };
  const body = {
    hook: "", caption: input.description.trim(), hashtags: [] as string[], slides: [] as string[], script: [] as string[], pinTitle: "", altText: "",
    videoKey: video.key, youtube, aiDisclosure: video.aiDisclosure, ...(video.language ? { language: video.language } : {}), source: input.source, productIds,
  };
  const problem = youtubeProblem({ ...youtube, description: postText(body) });
  if (problem) throw new PublishingError(problem, 400, "post.invalid");
  const kept = { ...body, said: await saidOn(prisma, scope, { channel: "YOUTUBE_VIDEO", campaignId: null, scheduledFor: input.scheduledFor ?? null, body }) };
  const made = await prisma.$transaction(async (tx) => {
    if (input.requestId) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${requestLockKey(scope, input.requestId)}))`;
      const existing = await itemForRequest(scope, input.requestId, { channel: [...NEW_POST_CHANNELS] }, tx);
      if (existing) return { item: existing, version: 0, repeated: true };
    }
    const item = await tx.contentItem.create({
      data: {
        workspaceId: scope.workspaceId, brandId: scope.brandId, title: youtube.title, channel: "YOUTUBE_VIDEO", status: "AWAITING_APPROVAL", productIds, ownerId: scope.userId,
        ...(input.scheduledFor ? { scheduledFor: input.scheduledFor } : {}),
        brief: { written: true, ...(input.requestId ? { requestId: input.requestId } : {}) },
      },
    });
    await tx.contentVersion.create({ data: { contentItemId: item.id, version: 1, body: kept as Prisma.InputJsonValue, createdBy: scope.userId } });
    await tx.auditEvent.create({
      data: { workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action: "content.create", entityType: "ContentItem", entityId: item.id, metadata: { channel: "YOUTUBE_VIDEO", source: input.source.kind, ...(input.requestId ? { requestId: input.requestId } : {}) } },
    });
    if (input.scheduledFor) await recordDateChange(tx, { workspaceId: scope.workspaceId, brandId: scope.brandId, userId: scope.userId, item, from: null, to: input.scheduledFor, source: "create" });
    return { item, version: 1, repeated: false };
  }, TX);
  await tellWaiting(scope, { id: made.item.id });
  return made;
}
