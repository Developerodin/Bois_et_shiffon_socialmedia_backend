/**
 * What each channel posts, from what server/integrations/publishers.ts actually sends (post editor plan PR-8): the
 * one source for the Quality rules (server/content/rules.ts), saving and scheduling (server/services/publishing.ts),
 * the publishers' Pinterest caps and the apps' counters and previews. Facts only: labels and help text stay in the apps.
 * tests/channel-spec.test.ts holds the rules, the derived limits and the publisher payloads to it.
 *
 * - `provider`: the publishing API that posts it (an IntegrationProvider), or null: posted by hand (none now).
 * - `handWhenUnconnected`: posted by hand while the brand has no account for it (postsByHand): LinkedIn and X.
 * - `text.max`: the posted text's limit (postText: the caption, the AI line, the hashtags, a blank line between): a
 *   Quality blocker over it and refused when scheduling. null: no limit of ours. `text.soft`: advisory levels only,
 *   never a block (Facebook, owner's decision 2026-12-03: a subtle note past `advisory`, a stronger one past `strong`;
 *   X, owner's decision 2026-12-18: past 280 a post needs X Premium, premiumNote). X's `max` is the most a draft stores.
 * - `fields`: other posted fields' limits (a Pin's title and its alt text; Pinterest refuses longer ones).
 * - `media`: what it posts besides the text: pictures (min, max, file types), a video, or a story's frames. `reel`: that
 *   video is a Reel (isReelChannel).
 * - `altText`: sent with each picture, sent once for all of a carousel's pictures, or not sent at all.
 * - `hashtags`: the most a post should carry (hashtagLimitFor). Instagram: 5, its own cap since Dec 2025, a blocker
 *   past it (owner, 2026-12-04); elsewhere 5, past which it is only advised against.
 * - `notPosted`: body fields that are creative notes for the team: versioned and approved, never posted.
 */
export type SpecChannel =
  | "INSTAGRAM_POST" | "INSTAGRAM_CAROUSEL" | "INSTAGRAM_REEL" | "INSTAGRAM_STORY" | "FACEBOOK_POST"
  | "FACEBOOK_REEL" | "FACEBOOK_STORY" | "PINTEREST_PIN" | "THREADS_POST" | "LINKEDIN_POST" | "X_POST" | "YOUTUBE_VIDEO";
export type PictureType = "jpg" | "png";
export type ChannelSpec = {
  provider: "INSTAGRAM" | "META" | "THREADS" | "PINTEREST" | "YOUTUBE" | "LINKEDIN" | "X" | null;
  handWhenUnconnected?: true;
  text: { max: number | null; soft?: { advisory: number; strong?: number } };
  fields: { pinTitle?: number; altText?: number };
  media: { kind: "pictures" | "video" | "frames"; min: number; max: number; types: readonly PictureType[]; reel?: true };
  altText: "sent" | "sentOnce" | "none";
  hashtags: { max: number; over: "blocker" | "warn" };
  notPosted: readonly ("hook" | "slides" | "script" | "caption")[];
};

const JPEG: readonly PictureType[] = ["jpg"];
const ANY: readonly PictureType[] = ["jpg", "png"];
const NOTES = ["hook", "slides", "script"] as const;
const IG_TAGS = { max: 5, over: "blocker" } as const;
const TAGS = { max: 5, over: "warn" } as const;

export const CHANNEL_SPEC: Record<SpecChannel, ChannelSpec> = {
  // publishers.ts INSTAGRAM: image_url, caption, alt_text.
  INSTAGRAM_POST: { provider: "INSTAGRAM", text: { max: 2200 }, fields: {}, media: { kind: "pictures", min: 1, max: 1, types: JPEG }, altText: "sent", hashtags: IG_TAGS, notPosted: NOTES },
  // Each child takes the one alt_text; the caption goes on the carousel container.
  INSTAGRAM_CAROUSEL: { provider: "INSTAGRAM", text: { max: 2200 }, fields: {}, media: { kind: "pictures", min: 2, max: 10, types: JPEG }, altText: "sentOnce", hashtags: IG_TAGS, notPosted: NOTES },
  // video_url and caption, share_to_feed fixed; no alt text. A non-Studio reel's picture is its calendar cover.
  INSTAGRAM_REEL: { provider: "INSTAGRAM", text: { max: 2200 }, fields: {}, media: { kind: "video", min: 0, max: 0, types: [], reel: true }, altText: "none", hashtags: IG_TAGS, notPosted: NOTES },
  // A story posts its frames only: no caption, no alt text.
  INSTAGRAM_STORY: { provider: "INSTAGRAM", text: { max: null }, fields: {}, media: { kind: "frames", min: 0, max: 0, types: [] }, altText: "none", hashtags: IG_TAGS, notPosted: [...NOTES, "caption"] },
  // publishers.ts META: a photo's caption or the feed message (text alone, or several photos: 10 is our own limit, as
  // Instagram's); no alt text, no link field. Facebook takes far more than 2,200, so its levels are advice only.
  FACEBOOK_POST: { provider: "META", text: { max: null, soft: { advisory: 2200, strong: 5000 } }, fields: {}, media: { kind: "pictures", min: 0, max: 10, types: ANY }, altText: "none", hashtags: TAGS, notPosted: NOTES },
  // Not posted yet: the server keeps both off (x-allowed.ts channelsOff). A Reel's text counts as a Facebook post's.
  FACEBOOK_REEL: { provider: "META", text: { max: null, soft: { advisory: 2200, strong: 5000 } }, fields: {}, media: { kind: "video", min: 0, max: 0, types: [], reel: true }, altText: "none", hashtags: TAGS, notPosted: NOTES },
  FACEBOOK_STORY: { provider: "META", text: { max: null }, fields: {}, media: { kind: "frames", min: 0, max: 0, types: [] }, altText: "none", hashtags: TAGS, notPosted: [...NOTES, "caption"] },
  // publishers.ts PINTEREST: title (the pin title), description (the posted text), alt_text, link; several pictures (5 at
  // most, Pinterest's own limit) make a carousel Pin.
  PINTEREST_PIN: { provider: "PINTEREST", text: { max: 500 }, fields: { pinTitle: 100, altText: 500 }, media: { kind: "pictures", min: 1, max: 5, types: ANY }, altText: "sent", hashtags: TAGS, notPosted: NOTES },
  // publishers.ts THREADS: text, and image_url with alt_text for a picture; several make a carousel, the one alt_text on
  // each (10 is our own limit, as Facebook's: Threads takes 20).
  THREADS_POST: { provider: "THREADS", text: { max: 500 }, fields: {}, media: { kind: "pictures", min: 0, max: 10, types: ANY }, altText: "sent", hashtags: TAGS, notPosted: NOTES },
  // linkedin.ts: the text as `commentary` (escaped there only, so counted as typed) and the pictures, without alt text.
  // LinkedIn takes 20 pictures (10 is our own limit).
  LINKEDIN_POST: { provider: "LINKEDIN", handWhenUnconnected: true, text: { max: 3000 }, fields: {}, media: { kind: "pictures", min: 0, max: 10, types: ANY }, altText: "none", hashtags: TAGS, notPosted: NOTES },
  // x.ts: the text and the pictures (X takes 4), without alt text. By hand without an account, as LinkedIn: the approved
  // text is copied and the pictures downloaded (content package).
  X_POST: { provider: "X", handWhenUnconnected: true, text: { max: 5000, soft: { advisory: 280 } }, fields: {}, media: { kind: "pictures", min: 0, max: 4, types: ANY }, altText: "none", hashtags: TAGS, notPosted: NOTES },
  // The description is the posted text; its real limit is 5000 bytes, which youtubeProblem checks.
  YOUTUBE_VIDEO: { provider: "YOUTUBE", text: { max: 5000 }, fields: {}, media: { kind: "video", min: 0, max: 0, types: [] }, altText: "none", hashtags: TAGS, notPosted: NOTES },
};

/** Whether a channel posts a Reel, by its own mark: a YouTube video is a video too, but has other rules. */
export const isReelChannel = (channel: string): boolean => (CHANNEL_SPEC as Record<string, ChannelSpec>)[channel]?.media?.reel === true;

/**
 * Whether a brand's posts on a channel are posted by hand: always where nothing can post them, and elsewhere only on a
 * channel with `handWhenUnconnected` and no account, working (ACTIVE) or needing a reconnect (ERROR). The server also
 * counts an account behind a switch that is off as none, so prefer its `byHand` where an answer has one.
 */
export function postsByHand(channel: SpecChannel, connections: readonly { provider: string; status: string }[]): boolean {
  const { provider, handWhenUnconnected } = CHANNEL_SPEC[channel];
  if (!provider) return true;
  return !!handWhenUnconnected && !connections.some((c) => c.provider === provider && (c.status === "ACTIVE" || c.status === "ERROR"));
}

/**
 * Whether auto-publish leaves a post that names no account to a person (owner, 2026-12-18): LinkedIn and X, even with
 * one account connected. Its posts were planned as by hand, and nobody chose to have them go out by themselves. Elsewhere such a post
 * goes out on the first account.
 */
export const autoPublishNeedsAccount = (channel: SpecChannel): boolean => !!CHANNEL_SPEC[channel].handWhenUnconnected;
