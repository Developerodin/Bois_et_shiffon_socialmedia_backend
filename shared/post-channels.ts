/**
 * One post on many channels (owner, 2026-12-18): the channels New post and "Add channel" tick, the post type each tick
 * makes, and how the posts made together are found again. The server (addChannel, publishing.ts) and the web (the ticks
 * and "Also on") share it. Videos, Reels and stories stay out.
 */
import { PLATFORM_CHANNELS, platformOfChannel, type PlatformKey } from "./channel-groups";
import type { WrittenPostChannel } from "./content-limits";

/** The channels a post with text and pictures can be ticked for, in the order the dialog lists them. */
export const POST_TICKS = ["instagram", "facebook", "threads", "linkedin", "x", "pinterest"] as const satisfies readonly PlatformKey[];
export type PostTick = (typeof POST_TICKS)[number];

/** The post type a tick makes: Instagram's is a carousel from two pictures on; the others have one type. */
export const channelForTick = (tick: PostTick, pictures: number): WrittenPostChannel =>
  tick === "instagram" ? (pictures > 1 ? "INSTAGRAM_CAROUSEL" : "INSTAGRAM_POST") : PLATFORM_CHANNELS[tick][0];

/** The tick a post's channel answers to, whatever its type (an Instagram Reel still fills Instagram's), or null (YouTube). */
export const tickOfChannel = (channel: string): PostTick | null => {
  const platform = platformOfChannel(channel);
  return POST_TICKS.find((t) => t === platform) ?? null;
};

/** A copy's request id starts with this (addChannel): `also:<group>:<tick>`, or `also:<first post's id>` before 2026-12-18. */
export const ALSO = "also:";

/**
 * The group a post belongs to: its brief's `group` (New post's uuid, or the first post's id), else, for a copy made
 * before groups were stored, the id inside its request id, else its own id. Posts with the same group were made
 * together. Kept on every copy, so deleting the first post leaves the others linked to each other.
 */
export function postGroup(post: { id: string; brief?: unknown }): string {
  const { group, requestId } = (post.brief ?? {}) as { group?: unknown; requestId?: unknown };
  if (typeof group === "string" && group) return group;
  return typeof requestId === "string" && requestId.startsWith(ALSO) ? requestId.slice(ALSO.length) : post.id;
}
