import { PLATFORM_CHANNEL_LIST, PLATFORM_CHANNELS, PLATFORM_KEYS, isPlatformKey, platformOfChannel, type PlatformKey } from "@/shared";

/**
 * The filter by platform, for any list whose rows carry a `channels` String[] (ideas today). Built so the calendar and
 * approvals can take it up later: the query parsing and the channel expansion carry over as they are; a list keyed on
 * one `channel` column would swap `hasSome` for `in` in channelsWhere.
 *
 * Semantics: the chosen platforms combine with OR (a row with several channels matches when ANY chosen platform is on
 * it), and the caller ANDs the result with its own filters. "Unassigned" is a row on no known platform: no channels, or
 * only channels no platform has (platformOfChannel null), so every row is either on a platform or Unassigned.
 */
export type PlatformSelection = { platforms: PlatformKey[]; unassigned: boolean };
export const NO_PLATFORM_FILTER: PlatformSelection = { platforms: [], unassigned: false };

/**
 * `platforms=instagram,pinterest` and `unassigned=1` (or `true`) from a query string. An unknown platform (a made-up one,
 * or "meta", which is two platforms) is refused with the reason, never ignored: a dropped option would widen the list.
 */
export function parsePlatformSelection(platforms: string | null, unassigned: string | null): PlatformSelection | string {
  const keys = (platforms ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const bad = keys.find((k) => !isPlatformKey(k));
  if (bad !== undefined) return `platforms: unknown platform "${bad.slice(0, 40)}"; one or more of ${PLATFORM_KEYS.join(", ")}, comma-separated`;
  if (unassigned !== null && !["1", "0", "true", "false"].includes(unassigned)) return "unassigned: 1 or 0";
  // Listed in PLATFORM_KEYS order, each once, so the same selection gives the same query.
  return { platforms: PLATFORM_KEYS.filter((k) => keys.includes(k)), unassigned: unassigned === "1" || unassigned === "true" };
}

export const hasPlatformFilter = (s: PlatformSelection) => s.platforms.length > 0 || s.unassigned;

/** The channels the chosen platforms stand for (Instagram: its four formats). */
export const channelsOfPlatforms = (platforms: readonly PlatformKey[]): string[] => platforms.flatMap((p) => PLATFORM_CHANNELS[p]);

/**
 * The Prisma filter on a `channels` String[] column for a selection; {} when nothing is chosen (no constraint).
 * `channels && chosen` (hasSome) for the platforms, `NOT (channels && every known channel)` for Unassigned.
 */
export function channelsWhere(s: PlatformSelection) {
  const or: ({ channels: { hasSome: string[] } } | { NOT: { channels: { hasSome: string[] } } })[] = [];
  if (s.platforms.length) or.push({ channels: { hasSome: channelsOfPlatforms(s.platforms) } });
  if (s.unassigned) or.push({ NOT: { channels: { hasSome: [...PLATFORM_CHANNEL_LIST] } } });
  return or.length ? { OR: or } : {};
}

/** The channel → platform map as two parallel arrays, for a SQL `unnest(channels, platforms)` join (the facet counts). */
export const PLATFORM_MAP_ROWS = (() => {
  const channels = [...PLATFORM_CHANNEL_LIST];
  return { channels, platforms: channels.map((c) => platformOfChannel(c)!) };
})();

/** In-memory twin of channelsWhere, for tests and for lists already in memory: does a row's channel list match? */
export function matchesPlatforms(channels: readonly string[], s: PlatformSelection): boolean {
  if (!hasPlatformFilter(s)) return true;
  const on = new Set(channels.map(platformOfChannel).filter((p): p is PlatformKey => p !== null));
  return s.platforms.some((p) => on.has(p)) || (s.unassigned && on.size === 0);
}
