/**
 * What a post goes out with, worked out once for the publisher (server/services/publishing.ts executePublication builds
 * its PostPayload from it) and the Post Preview (which renders platformFields, never the draft's own fields). Facts
 * only, from server/integrations/publishers.ts: tests/publish-content.test.ts runs the real publishers with a mocked
 * fetch and holds every field here to what they send.
 *
 * Creative notes (CHANNEL_SPEC notPosted: the hook, slide notes, a reel's script) are never part of it.
 */
import { CHANNEL_SPEC, type SpecChannel } from "./channel-spec";
import { cleanPinLink, youtubeDescription } from "./content-limits";
import { EDITABLE_STATUSES } from "./content-status";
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

/** The longest name a person can give a post, as a new post's product name and a Scout idea's title. */
export const POST_NAME_MAX = 200;

/**
 * Why a post's name (its title in the app) can't be changed, or null. The name goes out in one case: a pin with neither
 * a pin title nor a hook posts it (pinTitleOf). It isn't part of the version or its approval, so there a new name would
 * change what was approved, booked or posted.
 */
export function renameRefusal(item: { channel: string; status: string }, body: unknown): string | null {
  if (item.channel !== "PINTEREST_PIN" || !body || pinTitleOf(body, "")) return null;
  return `This pin has no title of its own, so its name is the title people see on Pinterest. ${EDITABLE_STATUSES.includes(item.status) ? "Give the pin a title and save it first, then change the name." : "The name can't change once the pin is scheduled or posted."}`;
}

/** Where a pin leads: its own link (re-checked, since the body is JSON anyone with edit rights could have shaped), else the brand's website. */
export function pinDestination(pinLink: unknown, websiteUrl: string | null | undefined): string | null {
  return (typeof pinLink === "string" ? cleanPinLink(pinLink) : null) ?? safeHttpUrl(websiteUrl)?.href ?? null;
}

export type PublishBody = PostTextBody & { hook?: string; pinTitle?: string; altText?: string; pinLink?: string; photoKeys?: unknown; videoKey?: unknown; youtube?: unknown };

/**
 * The content fields of the publisher's payload, for every channel alike (each publisher reads the ones it sends):
 * `text` the posted text (postText), `title` a Pin's title, `altText`, `link` a Pin's destination, `mediaKeys` the
 * pictures in order (approvedMedia), `videoKey` a reel's or YouTube post's video, `youtube` a YouTube post's title and
 * Short flag (body.youtube, as publishing.ts youtubePayload uploads them; null elsewhere or before it has settings).
 * Stories post their frames instead.
 */
export type PublishContent = {
  channel: SpecChannel;
  text: string;
  title: string;
  altText: string;
  link: string | null;
  mediaKeys: string[];
  videoKey: string | null;
  youtube: { title: string; short: boolean } | null;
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
    youtube: channel === "YOUTUBE_VIDEO" ? youtubeOf(body.youtube) : null,
  };
}

function youtubeOf(raw: unknown): PublishContent["youtube"] {
  const y = raw as { title?: unknown; short?: unknown } | null | undefined;
  if (!y || typeof y !== "object") return null;
  return { title: typeof y.title === "string" ? y.title : "", short: y.short === true };
}

/**
 * What the platform receives, field by field, as each publisher sends it (cut where it cuts). The preview renders these.
 * - Instagram: `caption` (none for a story), `altText` with each picture (one value for every carousel picture; none
 *   for reels and stories), pictures in order, or the reel's video.
 * - Facebook: the text as one photo's `caption`, else (no photo, or several) the feed `message`; `pictures` in order
 *   (`picture` is the first, kept for apps that read only that), never a link. A Reel (its text the `description`, and
 *   its video) and a story (no text) carry their `format`; nothing posts them yet.
 * - Pinterest: `title`, `description` and `altText` cut to CHANNEL_SPEC's caps, the `link` when there is one, `pictures` in order.
 * - Threads: the `text` whole (the publisher doesn't cut it; scheduling refuses it over 500), `pictures` in order, each
 *   with the `altText`.
 * - LinkedIn and X: nothing is cut, posted by us or by hand: the `text` whole and `pictures` in order.
 * - YouTube: the `title` and the `description` (the posted text) whole, as uploadVideo sends them (youtubeProblem
 *   refuses them over YouTube's limits), the `videoKey`, and whether it is a `short` (vertical, from the video).
 */
export type PlatformFields =
  | { platform: "instagram"; format: "feed" | "carousel" | "reel" | "story"; caption: string | null; altText: string | null; pictures: string[]; videoKey: string | null }
  | { platform: "facebook"; field: "caption" | "message" | "description"; text: string; picture: string | null; pictures: string[]; format?: "reel" | "story"; videoKey?: string | null }
  | { platform: "pinterest"; title: string; description: string; altText: string; link: string | null; picture: string | null; pictures: string[] }
  | { platform: "threads"; text: string; picture: string | null; pictures: string[]; altText: string | null }
  | { platform: "linkedin" | "x"; text: string; picture: string | null; pictures: string[] }
  | { platform: "youtube"; title: string; description: string; videoKey: string | null; short: boolean }
  | { platform: "other"; text: string };

const IG_FORMAT = { INSTAGRAM_POST: "feed", INSTAGRAM_CAROUSEL: "carousel", INSTAGRAM_REEL: "reel", INSTAGRAM_STORY: "story" } as const;
const FB_FORMAT = { FACEBOOK_REEL: "reel", FACEBOOK_STORY: "story" } as const;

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
    return { platform: "facebook", field: c.mediaKeys.length === 1 ? "caption" : "message", text: c.text, picture: c.mediaKeys[0] ?? null, pictures: c.mediaKeys };
  }
  if (c.channel in FB_FORMAT) {
    const format = FB_FORMAT[c.channel as keyof typeof FB_FORMAT];
    return { platform: "facebook", field: "description", text: format === "story" ? "" : c.text, picture: null, pictures: [], format, videoKey: c.videoKey };
  }
  if (c.channel === "PINTEREST_PIN") {
    return {
      platform: "pinterest",
      title: c.title.slice(0, spec.fields.pinTitle),
      description: c.text.slice(0, spec.text.max!),
      altText: c.altText.slice(0, spec.fields.altText),
      link: c.link,
      picture: c.mediaKeys[0] ?? null,
      pictures: c.mediaKeys,
    };
  }
  if (c.channel === "THREADS_POST") {
    const picture = c.mediaKeys[0] ?? null;
    return { platform: "threads", text: c.text, picture, pictures: c.mediaKeys, altText: picture ? c.altText : null };
  }
  if (c.channel === "YOUTUBE_VIDEO") {
    const short = c.youtube?.short ?? false;
    return { platform: "youtube", title: c.youtube?.title ?? "", description: youtubeDescription(c.text, short), videoKey: c.videoKey, short };
  }
  if (c.channel === "LINKEDIN_POST") return { platform: "linkedin", text: c.text, picture: c.mediaKeys[0] ?? null, pictures: c.mediaKeys };
  if (c.channel === "X_POST") return { platform: "x", text: c.text, picture: c.mediaKeys[0] ?? null, pictures: c.mediaKeys };
  // A channel without its own fields yet (a new one): its posted text only, never another platform's shape.
  return { platform: "other", text: c.text };
}

/** The text fields of the publisher's payload (PostPayload text, title, altText, link), straight from the content. */
export const payloadText = (c: PublishContent) => ({ text: c.text, title: c.title, altText: c.altText, link: c.link });
