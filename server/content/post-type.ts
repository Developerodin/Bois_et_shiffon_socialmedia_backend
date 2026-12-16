import type { ContentChannel, Prisma } from "@prisma/client";
import { PLATFORM_CHANNELS, platformOfChannel } from "@/shared";

/**
 * A post's type (Instagram: post, carousel, reel) is its ContentItem.channel, which a person may change within the
 * platform when saving a draft. Each version keeps the type it was saved as: the audit event of the save that changed
 * it carries `type: { from, to, version }`, the only record of it (a version stores no type of its own).
 */
export type TypeChange = { from: ContentChannel; to: ContentChannel; version: number };
/** Every audit action that can carry a type change: a saved draft, and an older version made the main one again. */
const TYPE_ACTIONS = ["content.edit", "content.version.main"];

/**
 * The types this post can change to: its platform's others. A story is made from frames and a Studio reel's video is
 * its plan's, so neither changes, and nothing becomes a story. Empty: no choice to offer.
 */
export function changeTypes(item: { channel: string; studio: boolean }): string[] {
  const platform = platformOfChannel(item.channel);
  if (!platform || item.studio || item.channel === "INSTAGRAM_STORY") return [];
  return PLATFORM_CHANNELS[platform].filter((c) => c !== item.channel && c !== "INSTAGRAM_STORY");
}

/** The post's type changes, oldest first. */
export async function typeChanges(db: Pick<Prisma.TransactionClient, "auditEvent">, itemId: string): Promise<TypeChange[]> {
  const rows = await db.auditEvent.findMany({ where: { entityType: "ContentItem", entityId: itemId, action: { in: TYPE_ACTIONS } }, orderBy: { createdAt: "asc" }, select: { metadata: true } });
  return rows.flatMap((r) => (r.metadata as { type?: TypeChange } | null)?.type ?? []).sort((a, b) => a.version - b.version);
}

/** The type version `n` was saved as (0: the type the post was made as), from its changes and its type now. */
export const typeOfVersion = (changes: readonly TypeChange[], n: number, now: ContentChannel): ContentChannel => changes.find((c) => c.version > n)?.from ?? now;
