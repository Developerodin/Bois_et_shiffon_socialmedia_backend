import type { ContentChannel, Prisma } from "@prisma/client";
import { HAND_REEL } from "@/server/agents/chain";
import { facebookReelsOn } from "@/server/integrations/linkedin-api";
import { isReelChannel, PLATFORM_CHANNELS, platformOfChannel } from "@/shared";

/**
 * A post's type (Instagram: post, carousel, reel) is its ContentItem.channel, which a person may change within the
 * platform when saving a draft. Each version keeps the type it was saved as: the audit event of the save that changed
 * it carries `type: { from, to, version }`, the only record of it (a version stores no type of its own).
 */
export type TypeChange = { from: ContentChannel; to: ContentChannel; version: number };
/** Every audit action that can carry a type change: a saved draft, and an older version made the main one again. */
const TYPE_ACTIONS = ["content.edit", "content.version.main"];

export const STORIES: ContentChannel[] = ["INSTAGRAM_STORY", "FACEBOOK_STORY"];
/** A post made of frames, on either platform. */
export const isStory = (channel: string): boolean => (STORIES as string[]).includes(channel);
const NEW_TYPES: readonly string[] = ["FACEBOOK_REEL"];

/**
 * The types this post can change to: its platform's others. A story is made from frames and a Studio reel's video is
 * its plan's, so neither changes, and nothing becomes a story. Empty: no choice to offer. `offered`: the types behind a
 * switch (NEW_TYPES) that are on; left out, none. Changing away from one is always allowed: with it off, that is the way out.
 */
export function changeTypes(item: { channel: string; studio: boolean }, offered: readonly string[] = []): string[] {
  const platform = platformOfChannel(item.channel);
  if (!platform || item.studio || isStory(item.channel)) return [];
  return PLATFORM_CHANNELS[platform].filter((c) => c !== item.channel && !isStory(c) && (!NEW_TYPES.includes(c) || offered.includes(c)));
}

/** changeTypes with the switched types that are on for this workspace. */
export const changeTypesIn = (workspaceId: string, item: { channel: string; studio: boolean }) => changeTypes(item, facebookReelsOn(workspaceId) ? NEW_TYPES : []);

/** The post's type changes, oldest first, with who made each and when. */
export async function typeChanges(db: Pick<Prisma.TransactionClient, "auditEvent">, itemId: string) {
  const rows = await db.auditEvent.findMany({ where: { entityType: "ContentItem", entityId: itemId, action: { in: TYPE_ACTIONS } }, orderBy: { createdAt: "asc" }, select: { action: true, actorUserId: true, createdAt: true, metadata: true } });
  return rows
    .flatMap((r) => {
      const type = (r.metadata as { type?: TypeChange } | null)?.type;
      return type ? [{ ...type, action: r.action, by: r.actorUserId, at: r.createdAt }] : [];
    })
    .sort((a, b) => a.version - b.version);
}

/** The changes saved with a draft, newest first: the post's history (a main version chosen has a line of its own). */
export const savedTypeChanges = (changes: Awaited<ReturnType<typeof typeChanges>>) =>
  changes.filter((c) => c.action === "content.edit").reverse().map(({ version, from, to, by, at }) => ({ version, from, to, by, at: at.toISOString() }));

/** A draft saved as another type: what `channel` doesn't have comes off it (the version before keeps it). */
export function bodyForType<T extends object>(body: T, channel: string): T {
  const next = { ...body } as Record<string, unknown>;
  // A video chosen for another type was never this one's: a reel names its own again.
  for (const k of ["videoKey", "videoCarried"]) delete next[k];
  if (!isReelChannel(channel)) next.script = [];
  if (channel !== "INSTAGRAM_CAROUSEL") next.slides = [];
  return next as T;
}

/** The brief of a post that becomes `channel`: a person's reel is theirs to rewrite (HAND_REEL); another type isn't marked. */
export function briefForType(brief: unknown, channel: string): Prisma.InputJsonValue {
  const { handReel: _was, alsoFacebook: _reelOnly, ...rest } = (brief ?? {}) as { handReel?: boolean; alsoFacebook?: boolean };
  return { ...rest, ...(isReelChannel(channel) ? HAND_REEL : {}) };
}

/** The type version `n` was saved as (0: the type the post was made as), from its changes and its type now. */
export const typeOfVersion = (changes: readonly TypeChange[], n: number, now: ContentChannel): ContentChannel => changes.find((c) => c.version > n)?.from ?? now;
