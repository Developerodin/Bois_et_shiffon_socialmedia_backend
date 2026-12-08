/**
 * What a post goes out with, worked out once for the publisher (server/services/publishing.ts executePublication builds
 * its PostPayload from it) and the Post Preview (which renders platformFields, never the draft's own fields). Facts
 * only, from server/integrations/publishers.ts: tests/publish-content.test.ts runs the real publishers with a mocked
 * fetch and holds every field here to what they send.
 *
 * Creative notes (CHANNEL_SPEC notPosted: the hook, slide notes, a reel's script) are never part of it.
 */
import { CHANNEL_SPEC, type SpecChannel } from "./channel-spec";
import { cleanPinLink } from "./content-limits";
import { postText, type PostTextBody } from "./post-text";
import { safeHttpUrl } from "./website";

/**
 * The pictures an approved version posts: its photoKeys, in their order, on a channel that takes pictures; none on a
 * channel that takes a video or frames (a non-Studio reel's photoKeys are its calendar cover, never posted). Scheduling,
 * posting, Move and auto-publish all post this one list, so what goes out is exactly what the approver saw.
 */
export function approvedMedia(channel: string, body: unknown): string[] {
  const spec = CHANNEL_SPEC[channel as SpecChannel];
  if (!spec || spec.media.max === 0) return [];
  const keys = (body as { photoKeys?: unknown } | null | undefined)?.photoKeys;
  return Array.isArray(keys) ? keys.filter((k): k is string => typeof k === "string") : [];
}

/** A Pin's posted title: its pin title, else its hook, else the post's title (scheduling holds it to CHANNEL_SPEC). */
export const pinTitleOf = (body: { pinTitle?: string; hook?: string }, title: string) => body.pinTitle || body.hook || title;

/** Where a pin leads: its own link (re-checked, since the body is JSON anyone with edit rights could have shaped), else the brand's website. */
export function pinDestination(pinLink: unknown, websiteUrl: string | null | undefined): string | null {
  return (typeof pinLink === "string" ? cleanPinLink(pinLink) : null) ?? safeHttpUrl(websiteUrl)?.href ?? null;
}

export type PublishBody = PostTextBody & { hook?: string; pinTitle?: string; altText?: string; pinLink?: string; photoKeys?: unknown; videoKey?: unknown };

/**
 * The content fields of the publisher's payload, for every channel alike (each publisher reads the ones it sends):
 * `text` the posted text (postText), `title` a Pin's title, `altText`, `link` a Pin's destination, `mediaKeys` the
 * pictures in order (approvedMedia), `videoKey` a reel's or YouTube post's video. Stories post their frames instead.
 */
export type PublishContent = {
  channel: SpecChannel;
  text: string;
  title: string;
  altText: string;
  link: string | null;
  mediaKeys: string[];
  videoKey: string | null;
};

export function publishContent(input: { channel: SpecChannel; body: PublishBody; itemTitle: string; websiteUrl: string | null | undefined }): PublishContent {
  const { channel, body } = input;
  const video = CHANNEL_SPEC[channel].media.kind === "video" && typeof body.videoKey === "string" ? body.videoKey : null;
  return {
    channel,
    text: postText(body),
    title: pinTitleOf(body, input.itemTitle),
    altText: body.altText ?? "",
    link: pinDestination(body.pinLink, input.websiteUrl),
    mediaKeys: approvedMedia(channel, body),
    videoKey: video,
  };
}

/**
 * What the platform receives, field by field, as each publisher sends it (cut where it cuts). The preview renders these.
 * - Instagram: `caption` (none for a story), `altText` with each picture (one value for every carousel picture; none
 *   for reels and stories), pictures in order, or the reel's video.
 * - Facebook: the text as the photo's `caption` or the feed `message`, at most one picture, never a link.
 * - Pinterest: `title`, `description` and `altText` cut to CHANNEL_SPEC's caps, the `link` when there is one, one picture.
 * Threads, LinkedIn, X and YouTube: `text` only for now (their previews come in a later branch).
 */
export type PlatformFields =
  | { platform: "instagram"; format: "feed" | "carousel" | "reel" | "story"; caption: string | null; altText: string | null; pictures: string[]; videoKey: string | null }
  | { platform: "facebook"; field: "caption" | "message"; text: string; picture: string | null }
  | { platform: "pinterest"; title: string; description: string; altText: string; link: string | null; picture: string | null }
  | { platform: "other"; text: string };

const IG_FORMAT = { INSTAGRAM_POST: "feed", INSTAGRAM_CAROUSEL: "carousel", INSTAGRAM_REEL: "reel", INSTAGRAM_STORY: "story" } as const;

export function platformFields(c: PublishContent): PlatformFields {
  const spec = CHANNEL_SPEC[c.channel];
  if (c.channel in IG_FORMAT) {
    const format = IG_FORMAT[c.channel as keyof typeof IG_FORMAT];
    // The publisher: a video makes a reel, more than one picture a carousel, else a single picture.
    return {
      platform: "instagram",
      format,
      caption: format === "story" ? null : c.text,
      altText: spec.altText === "none" ? null : c.altText,
      pictures: format === "reel" || format === "story" ? [] : c.mediaKeys,
      videoKey: format === "reel" ? c.videoKey : null,
    };
  }
  if (c.channel === "FACEBOOK_POST") {
    const picture = c.mediaKeys[0] ?? null;
    return { platform: "facebook", field: picture ? "caption" : "message", text: c.text, picture };
  }
  if (c.channel === "PINTEREST_PIN") {
    return {
      platform: "pinterest",
      title: c.title.slice(0, spec.fields.pinTitle),
      description: c.text.slice(0, spec.text.max!),
      altText: c.altText.slice(0, spec.fields.altText),
      link: c.link,
      picture: c.mediaKeys[0] ?? null,
    };
  }
  return { platform: "other", text: c.text };
}

/** The text fields of the publisher's payload (PostPayload text, title, altText, link), straight from the content. */
export const payloadText = (c: PublishContent) => ({ text: c.text, title: c.title, altText: c.altText, link: c.link });
