import { CHANNEL_SPEC, type ChannelSpec, type SpecChannel } from "./channel-spec";
import { safeHttpUrl } from "./website";

/**
 * Caption and hashtag limits for post text; server/content/rules.ts, the reel plan (server/reels/plan.ts), the content
 * route's studio-reel guard (publishing.ts saveDraft), the web draft editor and the reel Review step all read these.
 * hashtagLengthMax: one hashtag's characters, with its #. How many hashtags a channel takes is CHANNEL_SPEC's
 * (hashtagLimitFor), not a number here. xMax: what the AI writer aims at and where the preview folds; people may write
 * past it (premiumNote).
 */
export const CAPTION_LIMITS = { captionMax: 2200, previewChars: 125, hashtagLengthMax: 100, pinTitleMax: 100, pinDescriptionMax: 500, threadsMax: 500, linkedinMax: 3000, xMax: 280 } as const;
/**
 * Per-channel limits of the posted text (postText: caption, AI line, hashtags), from CHANNEL_SPEC: the publish check
 * (server/services/publishing.ts) and server/content/rules.ts refuse past them. Unlisted (Facebook, a story): no limit
 * of ours; Facebook's levels are advice only (CHANNEL_SPEC text.soft). YouTube's is characters as the editor counts;
 * its real limit is 5000 bytes, which youtubeProblem checks.
 */
export const CHANNEL_TEXT_MAX = Object.fromEntries(
  Object.entries(CHANNEL_SPEC).flatMap(([channel, spec]) => (spec.text.max === null ? [] : [[channel, spec.text.max]])),
) as Partial<Record<SpecChannel, number>>;
/** The most hashtags any channel's limit allows (CHANNEL_SPEC): the limit of a channel the spec doesn't list. */
export const HASHTAGS_MOST = Math.max(...Object.values(CHANNEL_SPEC).map((spec) => spec.hashtags.max));

/**
 * A channel's hashtag limit from CHANNEL_SPEC, the one place it is held: the Quality check, saving a studio reel, the
 * reel plan, the Creator's prompt and the apps' counters read it. Past `max` is a blocker (Instagram) or advice only.
 * A channel the spec doesn't list (an app ahead of its server) is only advised against past HASHTAGS_MOST.
 */
export function hashtagLimitFor(channel: string): ChannelSpec["hashtags"] {
  return (CHANNEL_SPEC as Record<string, ChannelSpec>)[channel]?.hashtags ?? { max: HASHTAGS_MOST, over: "warn" };
}

/** The most text a draft stores (the edit and New post schemas): where a channel sets no limit of its own, this is the cap. */
export const CAPTION_STORAGE_MAX = 5000;

/**
 * How many images each channel publishes [min, max] (server/services/publishing.ts checks it when scheduling; New post
 * and the Creator keep to it), from CHANNEL_SPEC. Reels take a video instead; a story posts its frames (publishRequirements).
 */
export const CHANNEL_IMAGES = Object.fromEntries(
  Object.entries(CHANNEL_SPEC).map(([channel, spec]) => [channel, [spec.media.min, spec.media.max] as const]),
) as Record<SpecChannel, readonly [number, number]>;

/**
 * The most characters a channel's posted text (a pin's description) takes, as the draft editor and New post count it:
 * CHANNEL_SPEC's limit, else the storage cap (Facebook: never Instagram's 2,200, owner's decision 2026-12-03).
 */
export function captionMaxFor(channel: string): number {
  return (CHANNEL_TEXT_MAX as Record<string, number>)[channel] ?? CAPTION_STORAGE_MAX;
}

/**
 * X posts text past 280 only from an account with X Premium: a note for people writing, never a block; scheduling on an
 * account without it is refused (X_NEEDS_PREMIUM). Null up to 280, past the
 * hard limit (refused) and on every other channel. `length`: postedLength's. `premium`: the connected account has it, so
 * there is nothing to say (unknown or none: said).
 */
export function premiumNote(channel: string, length: number, premium?: boolean | null): string | null {
  if (premium) return null;
  const { max, soft } = CHANNEL_SPEC.X_POST.text;
  return channel === "X_POST" && length > soft!.advisory && length <= max! ? `Over ${soft!.advisory} characters needs X Premium.` : null;
}
/** The number a counter shows a posted text against: captionMaxFor, but on X without Premium its 280 until the text is past the hard limit. */
export function counterMaxFor(channel: string, length: number, premium?: boolean | null): number {
  const max = captionMaxFor(channel);
  return channel === "X_POST" && !premium && length <= max ? CAPTION_LIMITS.xMax : max;
}

// X shortens every link to 23 characters. Addresses without http:// are links too when they end in a known domain. A
// link stops at a wide letter, an emoji or a sign such as …, and where a comma starts the next one, as on X.
// ponytail: X knows every domain ending, this the common ones; a rarer one is counted letter by letter.
// X_CHAR names what a link may hold, not what it may not: ignoring case, "not \u2000 and up" leaves out k, å and ω too (K, Å and Ω have signs up there).
const X_CHAR = String.raw`[\0-\x08\x0E-\x1F!-\x9F\xA1-\u167F\u1681-\u1FFF]`;
const X_PATH = String.raw`(?:(?:/|[:?#](?=\w))(?:(?:(?!,https?://)${X_CHAR})*(?![.,;:!?)\]'"»])${X_CHAR})?)?`;
const X_LINK = new RegExp(
  String.raw`(^|[^a-z0-9@#$])https?://(?:[\w\u00C0-\u024F-]+\.)+[a-z]{2,}${X_PATH}|(^|[^\w@./-])(?:[a-z0-9-]+\.)+(?:com|net|org|info|shop|store|fr|eu|be|ch|de|it|es|nl|uk|in|co|io)(?![\w.-]*\w)${X_PATH}`,
  "giu",
);
// One emoji however it is put together (a keycap, a sign shown as one, skin tone, joined people, a flag): no \p{...}, which the phone's engine may not read.
const X_EMOJI = /[0-9#*]\uFE0F?\u20E3|[\u00A9\u00AE\u203C\u2049\u2122\u2139\u3030\u303D\u3297\u3299]\uFE0F|\u{1F3F4}[\u{E0020}-\u{E007F}]+|[\u{1F1E6}-\u{1F1FF}]{2}|[\u2190-\u2BFF\u{1F000}-\u{1FAFF}](?:[\uFE0F\u{1F3FB}-\u{1F3FF}]|\u200D[\u2190-\u2BFF\u{1F000}-\u{1FAFF}])*/gu;

/**
 * A posted text's length as its channel counts it, for every check and counter against CHANNEL_SPEC's limit: plain
 * characters, but X's own count on X (a link 23, an emoji, a wide letter such as Chinese and some signs such as … and € 2, the rest 1:
 * https://docs.x.com/fundamentals/counting-characters).
 */
export function postedLength(channel: string, text: string): number {
  if (channel !== "X_POST") return text.length;
  const plain = text.normalize("NFC").replace(X_LINK, (_, before?: string, bare?: string) => (before ?? bare ?? "") + "x".repeat(23)).replace(X_EMOJI, "xx");
  let n = 0;
  for (const ch of plain) {
    const c = ch.codePointAt(0)!;
    n += c <= 4351 || (c >= 8192 && c <= 8205) || (c >= 8208 && c <= 8223) || (c >= 8242 && c <= 8247) ? 1 : 2;
  }
  return n;
}

// A hashtag's letters: anything but spaces, punctuation and signs, so accents and emoji count. No \p{...} (see X_EMOJI).
const TAG_CHAR = String.raw`[^\s!-/:-@\[-^\x60{-~\u00A0-\u00BF\u2000-\u206F\u3000-\u303F\uFF00-\uFF0F]`;
const TAG_RUN = new RegExp(`(^|${TAG_CHAR.replace("[^", "[")})((?:#${TAG_CHAR}+)+)`, "g");
/**
 * How many different hashtags a post goes out with: those typed into its caption and its own list together, each once
 * whatever its case. A # inside a word or a link isn't one. Instagram counts both against its limit (hashtagLimitFor).
 */
export function hashtagCount(caption: string, hashtags: readonly string[] = []): number {
  const text = [caption.replace(X_LINK, (_, before?: string, bare?: string) => `${before ?? bare ?? ""}a`), ...hashtags.map((h) => `#${h.trim().replace(/^#+/, "")}`)].join(" ");
  const tags = new Set<string>();
  for (const run of text.normalize("NFC").toLowerCase().matchAll(TAG_RUN)) for (const tag of run[2]!.split("#")) if (tag) tags.add(tag);
  return tags.size;
}

/** Where a text's hashtags are, as hashtagCount reads them: each from its # to its end. A # inside a word or a link isn't one,
 * except in a link without http:// whose ending X_LINK doesn't know (boutique.example/#oak). */
export function hashtagSpans(text: string): [start: number, end: number][] {
  // Links become as many plain letters, so every position stays the text's own.
  const masked = text.replace(X_LINK, (link, before?: string, bare?: string) => (before ?? bare ?? "").padEnd(link.length, "a"));
  return [...masked.matchAll(TAG_RUN)].flatMap((run) => {
    let at = run.index + run[1]!.length;
    return run[2]!.split("#").slice(1).map((tag): [number, number] => [at, (at += tag.length + 1)]);
  });
}

/**
 * A draft's hashtags as its channel's limit (hashtagLimitFor) counts them: with the caption's where the limit is the
 * platform's own (Instagram) and the caption is posted; elsewhere the limit is advice on the list alone.
 */
export function countedHashtags(channel: string, draft: { caption?: string; hashtags: readonly string[] }): number {
  const spec = (CHANNEL_SPEC as Record<string, ChannelSpec>)[channel];
  return spec?.hashtags.over === "blocker" && !spec.notPosted.includes("caption") ? hashtagCount(draft.caption ?? "", draft.hashtags) : draft.hashtags.length;
}

/** A pin's destination as the person typed it: https only, no credentials, at most 2000 characters; kept as URL.href. Null when it isn't one. */
export function cleanPinLink(raw: string): string | null {
  const t = raw.trim();
  if (t.length > 2000) return null;
  const u = safeHttpUrl(t);
  return u && u.protocol === "https:" && !u.username && !u.password ? u.href : null;
}

/** New post drafts these with the Creator from a product photo (the server's NewPostInput), or takes the person's own words when they go to Facebook too (WrittenPostInput). */
export const AI_POST_CHANNELS = ["INSTAGRAM_POST", "INSTAGRAM_CAROUSEL"] as const;
/** New post takes these as the person writes them (the server's WrittenPostInput). LinkedIn and X are posted by hand while no account is connected (postsByHand). */
export const WRITTEN_POST_CHANNELS = ["FACEBOOK_POST", "PINTEREST_PIN", "THREADS_POST", "LINKEDIN_POST", "X_POST"] as const;
/** An Instagram post or carousel can be the person's own words too: New post sends one with the same Facebook post. */
export type WrittenPostChannel = (typeof WRITTEN_POST_CHANNELS)[number] | (typeof AI_POST_CHANNELS)[number];
/** New post takes these with a video from the brand's storage (a Studio reel or an uploaded clip): YouTube. */
export const VIDEO_POST_CHANNELS = ["YOUTUBE_VIDEO"] as const;
/** Instagram's Reel. New post takes this with its caption and a video the person uploads, then or later (the server's ReelPostInput). */
export const REEL_POST_CHANNEL = "INSTAGRAM_REEL";
/** Every channel New post makes (one request-id space: a retry finds its post whatever the channel). */
export const NEW_POST_CHANNELS = [...AI_POST_CHANNELS, REEL_POST_CHANNEL, "FACEBOOK_REEL", ...WRITTEN_POST_CHANNELS, ...VIDEO_POST_CHANNELS] as const;

/**
 * Why a written post can't be made as it stands, or null. The server refuses with this message and the web shows it
 * before sending. `photos`: how many images it carries. Text is counted trimmed, as it is saved and posted.
 */
export function writtenPostProblem(channel: WrittenPostChannel, post: { text: string; pinTitle?: string; pinLink?: string; photos: number }): string | null {
  const pin = channel === "PINTEREST_PIN";
  const text = post.text.trim();
  const max = captionMaxFor(channel);
  if (pin && !post.pinTitle?.trim()) return "Give the pin a title.";
  if (pin && post.pinTitle!.trim().length > CAPTION_LIMITS.pinTitleMax) return `The pin title takes ${CAPTION_LIMITS.pinTitleMax} characters at most.`;
  if (!text) return pin ? "Write the pin's description." : "Write the post first.";
  if (postedLength(channel, text) > max) return `${pin ? "The description" : "The text"} takes ${max} characters at most.`;
  if (pin && post.pinLink?.trim() && !cleanPinLink(post.pinLink)) return "The pin's link must be a full https:// address (no password in it, 2000 characters at most).";
  const instagram = channel === "INSTAGRAM_POST" || channel === "INSTAGRAM_CAROUSEL";
  const tags = hashtagLimitFor(channel).max;
  if (instagram && hashtagCount(text) > tags) return `Instagram takes ${tags} hashtags at most.`;
  const [min, most] = CHANNEL_IMAGES[channel];
  if (post.photos < min) return !instagram ? "Choose the pin's image." : min > 1 ? `An Instagram carousel needs at least ${min} pictures.` : "Instagram needs a picture.";
  if (post.photos > most) return `This channel takes ${most} image${most === 1 ? "" : "s"} at most.`;
  return null;
}

/**
 * Why a reel the person writes can't be made as it stands, or null: shared and counted as writtenPostProblem. Its video may
 * come later: approving, scheduling and posting each refuse a reel without one. Facebook's hashtag level is advice only.
 */
export function reelPostProblem(post: { text: string }, channel: typeof REEL_POST_CHANNEL | "FACEBOOK_REEL" = REEL_POST_CHANNEL): string | null {
  const text = post.text.trim();
  const max = captionMaxFor(channel);
  const tags = hashtagLimitFor(channel);
  if (!text) return "Write the reel's caption.";
  if (text.length > max) return `The caption takes ${max} characters at most.`;
  if (tags.over === "blocker" && hashtagCount(text) > tags.max) return `Instagram takes ${tags.max} hashtags at most.`;
  return null;
}

/**
 * YouTube's limits (developers.google.com/youtube/v3/docs/videos, checked 2026-11-30): a title of 100 characters, a
 * description of 5000 UTF-8 bytes, neither with < or >; tags 500 characters together, a comma between two counting
 * and a tag with a space counting its quotes. A Short is vertical or square and at most 3 minutes: YouTube decides that
 * from the file, so we derive it (youtubeShort) rather than ask.
 */
export const YOUTUBE_LIMITS = {
  titleMax: 100, descriptionBytesMax: 5000, tagsCharsMax: 500, tagsMax: 30, shortSecondsMax: 180,
  // A clip uploaded for YouTube (its own upload path, server/youtube/uploads.ts): 2 GB and 60 minutes. Story clips keep
  // their 100 MB / 3 minutes. Decimal GB: MediaUpload.bytes is a 32-bit Int, whose ceiling (2,147,483,647) 2 GiB passes.
  uploadBytesMax: 2_000_000_000, uploadSecondsMax: 3600, sideMin: 240, sideMax: 7680,
} as const;
export const YOUTUBE_PRIVACY = ["public", "unlisted", "private"] as const;
export type YouTubePrivacy = (typeof YOUTUBE_PRIVACY)[number];
/** A YouTube post's settings, in its body as `youtube` (sealed by the approval with the rest). */
export type YouTubeSettings = { title: string; privacy: YouTubePrivacy; madeForKids: boolean; short: boolean; tags: string[] };

/** Tags as YouTube counts them against its 500. */
export const youtubeTagsLength = (tags: readonly string[]) =>
  tags.reduce((n, t) => n + t.length + (/\s/.test(t) ? 2 : 0), 0) + Math.max(0, tags.length - 1);
const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;
/**
 * The description YouTube receives (server/integrations/youtube.ts uploads it; the Post Preview shows it): #Shorts helps
 * YouTube file a Short, so it is added at the end only when the post doesn't say it and it still fits 5000 bytes.
 */
export function youtubeDescription(description: string, short: boolean) {
  if (!short || /#shorts\b/i.test(description)) return description;
  const withTag = `${description}\n\n#Shorts`;
  return utf8Bytes(withTag) <= YOUTUBE_LIMITS.descriptionBytesMax ? withTag : description;
}
/** Whether a video of this shape and length is a Short on YouTube. */
export const youtubeShort = (v: { width: number; height: number; seconds: number }) =>
  v.width > 0 && v.height >= v.width && v.seconds > 0 && v.seconds <= YOUTUBE_LIMITS.shortSecondsMax;

/**
 * Why a YouTube post can't go out as it stands, or null. `description`: as it will be posted (the caption with the AI
 * line and hashtags, publishing.ts postText). `madeForKids` undefined: not answered yet (New post asks; YouTube
 * requires the declaration). Server (create, edit, schedule, Quality) and web (New post, the draft editor) share it.
 */
export function youtubeProblem(p: { title: string; description: string; privacy: string; madeForKids?: boolean; tags: readonly string[] }): string | null {
  const title = p.title.trim();
  if (!title) return "Give the video a title.";
  if (title.length > YOUTUBE_LIMITS.titleMax) return `The title takes ${YOUTUBE_LIMITS.titleMax} characters at most.`;
  if (/[<>]/.test(title) || /[<>]/.test(p.description)) return "YouTube doesn't accept < or > in the title or description.";
  if (!p.description.trim()) return "Write the video's description.";
  if (utf8Bytes(p.description) > YOUTUBE_LIMITS.descriptionBytesMax) return "The description is too long for YouTube (5000 bytes; accented letters and emoji count double or more).";
  if (!(YOUTUBE_PRIVACY as readonly string[]).includes(p.privacy)) return "Choose who can watch it: public, unlisted or private.";
  if (typeof p.madeForKids !== "boolean") return "Say whether the video is made for kids (YouTube requires it).";
  if (p.tags.length > YOUTUBE_LIMITS.tagsMax || youtubeTagsLength(p.tags) > YOUTUBE_LIMITS.tagsCharsMax) return `The tags take ${YOUTUBE_LIMITS.tagsCharsMax} characters at most together.`;
  if (p.tags.some((t) => !t.trim() || /[<>,]/.test(t))) return "A tag can't be empty or hold a comma, < or >.";
  return null;
}

/**
 * A clip uploaded for an Instagram Reel (its own upload kind, server/youtube/uploads.ts). Meta's Reel specifications
 * for media_type=REELS (read 2026-12-03):
 * https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media
 * MOV or MP4; 300MB maximum; 3 seconds to 15 minutes; at most 1920 columns (horizontal pixels); an aspect ratio
 * between 0.01:1 and 10:1 (9:16 recommended). Checked from the container header (mp4-probe.ts): the type, the size,
 * the length, the picture size and the tracks. Not checked, as they need the file decoded: HEVC or H.264 video
 * (progressive, closed GOP, 4:2:0), AAC audio (48 kHz at most, mono or stereo), 23 to 60 FPS, 25 Mbps video and
 * 128 kbps audio, no edit lists, the moov atom at the front. A clip that fails those is refused by Instagram when it
 * is posted, with nothing posted. 300MB is read as decimal megabytes, the stricter reading.
 */
export const REEL_LIMITS = { uploadBytesMax: 300_000_000, secondsMin: 3, secondsMax: 15 * 60, widthMax: 1920, ratioMin: 0.01, ratioMax: 10 } as const;
/** What a clip uploaded for a Reel must be (REEL_LIMITS), as measured from its container, or null. */
export function reelClipProblem(m: { durationSec: number; width: number; height: number; videoTracks: number; audioTracks: number }): string | null {
  if (m.videoTracks !== 1) return "The video needs exactly one video track.";
  if (m.audioTracks > 1) return "The video can have at most one audio track.";
  if (!(m.durationSec > 0)) return "That video's length couldn't be read.";
  if (m.durationSec < REEL_LIMITS.secondsMin) return `A reel lasts at least ${REEL_LIMITS.secondsMin} seconds.`;
  if (m.durationSec > REEL_LIMITS.secondsMax) return "A reel can be up to 15 minutes.";
  if (!(m.width > 0 && m.height > 0)) return "That video's picture size couldn't be read.";
  if (m.width > REEL_LIMITS.widthMax) return `Instagram takes reels up to ${REEL_LIMITS.widthMax} pixels wide. Export it at 1080 × 1920.`;
  const ratio = m.width / m.height;
  if (ratio < REEL_LIMITS.ratioMin || ratio > REEL_LIMITS.ratioMax) return "Instagram doesn't take a picture that shape. Export it at 9:16 (1080 × 1920).";
  return null;
}

/**
 * What Facebook takes as a Reel, from the length and picture size kept when the clip was uploaded, or null: 3 to 90
 * seconds, 9:16 (1% either way, for sizes rounded to even pixels), at least 540 × 960. Asked where a clip is used on a
 * Facebook Reel, not at the upload: the same clip can be Instagram's, whose own rule (reelClipProblem) stays. The frame
 * rate and codecs aren't read here: Facebook refuses those itself, with nothing posted.
 */
export function facebookReelProblem(m: { durationSec: number | null; width: number | null; height: number | null }): string | null {
  const { durationSec: seconds, width, height } = m;
  if (!seconds || !(seconds > 0)) return "That video's length couldn't be read.";
  if (seconds < 3) return "A Facebook Reel lasts at least 3 seconds.";
  if (seconds > 90) {
    const s = Math.ceil(seconds);
    return `This clip is ${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ""}, Facebook takes up to 90 seconds.`;
  }
  if (!width || !height) return "That video's picture size couldn't be read.";
  if (Math.abs(width / height / (9 / 16) - 1) > 0.01) return `This clip is ${width} × ${height}, Facebook takes Reels at 9:16 only. Export it at 1080 × 1920.`;
  if (width < 540 || height < 960) return `This clip is ${width} × ${height}, Facebook takes Reels of at least 540 × 960.`;
  return null;
}

/** What a clip uploaded for YouTube must be, as measured from its container (server/youtube/mp4-probe.ts), or null. */
export function youtubeClipProblem(m: { durationSec: number; width: number; height: number; videoTracks: number; audioTracks: number }): string | null {
  if (m.videoTracks !== 1) return "The video needs exactly one video track.";
  if (m.audioTracks > 1) return "The video can have at most one audio track.";
  if (!(m.durationSec > 0)) return "That video's length couldn't be read.";
  if (m.durationSec > YOUTUBE_LIMITS.uploadSecondsMax) return "Videos can be up to 60 minutes.";
  if (Math.min(m.width, m.height) < YOUTUBE_LIMITS.sideMin) return `The video is too small (at least ${YOUTUBE_LIMITS.sideMin} pixels on each side).`;
  if (Math.max(m.width, m.height) > YOUTUBE_LIMITS.sideMax) return `The video is bigger than ${YOUTUBE_LIMITS.sideMax} pixels on a side.`;
  return null;
}
