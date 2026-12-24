/**
 * Channel groups the calendar's channel filter (web cf_channel) and the calendar export (?channel=) take beside one
 * channel: Meta is every Facebook and Instagram format, Instagram its four formats and Facebook its three, so the Meta
 * calendar and the Instagram shortcut show (and export) the same posts.
 */
const INSTAGRAM = ["INSTAGRAM_POST", "INSTAGRAM_CAROUSEL", "INSTAGRAM_REEL", "INSTAGRAM_STORY"] as const;
// The post stays first: a tick on Facebook makes the first one (channelForTick).
const FACEBOOK = ["FACEBOOK_POST", "FACEBOOK_REEL", "FACEBOOK_STORY"] as const;
export const CHANNEL_GROUPS = { meta: ["FACEBOOK_POST", ...INSTAGRAM, "FACEBOOK_REEL", "FACEBOOK_STORY"], instagram: INSTAGRAM, facebook: FACEBOOK } as const;
export const isChannelGroup = (v: string): v is keyof typeof CHANNEL_GROUPS => Object.hasOwn(CHANNEL_GROUPS, v);

/** The channels a filter value stands for: a group's members, else the one channel. */
export const channelsOf = (v: string): readonly string[] => (isChannelGroup(v) ? CHANNEL_GROUPS[v] : [v]);

/** A filter value as a file-name part: "meta", "facebook-post". */
export const channelSlug = (v: string): string => v.toLowerCase().replaceAll("_", "-");

/**
 * Platforms: the networks a filter by platform offers (the Ideas panel's, and later the calendar's and approvals'),
 * each the channels published through one account. Instagram groups its formats (post, carousel, Reel, story), and
 * Facebook a Page's (post, Reel, story). There is no Meta platform: Facebook and Instagram connect and publish apart.
 * Order: the order the filter lists them in. A channel not listed here belongs to no platform (the Unassigned option).
 */
export const PLATFORM_CHANNELS = {
  instagram: INSTAGRAM,
  facebook: FACEBOOK,
  pinterest: ["PINTEREST_PIN"],
  threads: ["THREADS_POST"],
  linkedin: ["LINKEDIN_POST"],
  x: ["X_POST"],
  youtube: ["YOUTUBE_VIDEO"],
} as const satisfies Record<string, readonly string[]>;
export type PlatformKey = keyof typeof PLATFORM_CHANNELS;
export const PLATFORM_KEYS = Object.keys(PLATFORM_CHANNELS) as PlatformKey[];
/** The filter value for ideas (or posts) on no platform. */
export const UNASSIGNED_PLATFORM = "unassigned";
export const isPlatformKey = (v: string): v is PlatformKey => Object.hasOwn(PLATFORM_CHANNELS, v);
/** Every channel some platform has: a channel list with none of these is on no platform. */
export const PLATFORM_CHANNEL_LIST: readonly string[] = PLATFORM_KEYS.flatMap((k) => PLATFORM_CHANNELS[k]);
/** The platform a channel is published on, or null (unknown channel). */
export const platformOfChannel = (channel: string): PlatformKey | null => PLATFORM_KEYS.find((k) => (PLATFORM_CHANNELS[k] as readonly string[]).includes(channel)) ?? null;
