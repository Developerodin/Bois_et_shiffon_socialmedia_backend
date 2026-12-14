import { cleanText } from "@/server/text";
import type { AdsPlace, AdsPlaces, AdsTargetingGroup } from "@/shared";

/**
 * What the Meta and Google targeting reads (meta-ads.ts, google-ads.ts) share: the text rule, the caps, and the merge
 * and order of groups. Pure. Everything is reduced and capped here, before the answer is cached, so a cache hit moves
 * little (server/services/ads-targeting.ts).
 */
export const MAX_GROUPS = 10;
export const MAX_PLACES = 10;
export const MAX_THEMES = 10;
export const MAX_AUDIENCES = 5;
const MAX_MERGED_NAMES = 3;

/** One campaign's groups, at most MAX_GROUPS, and how many more ad sets / ad groups the groups past them hold. */
export type CampaignTargeting = { groups: AdsTargetingGroup[]; more: number };
export type TargetingByCampaign = Record<string, CampaignTargeting>;

/** Every platform string: one line, no control or bidi characters, at most 80 characters; anything else is "". */
export const platformText = (v: unknown) => (typeof v === "string" ? cleanText(v, 80) : "");

/** A place list capped at MAX_PLACES; `other` counts the kinds we don't name. */
export const placesOf = (list: AdsPlace[], other = 0): AdsPlaces => ({ list: list.slice(0, MAX_PLACES), more: Math.max(0, list.length - MAX_PLACES), other });

/** A group with no limits; the readers fill in what they read. */
export const openGroup = (o: Partial<AdsTargetingGroup> = {}): AdsTargetingGroup => ({
  names: [], moreNames: 0, paused: false, places: placesOf([]), excluded: placesOf([]), locationMeaning: null,
  ages: null, agesExcluded: [], genders: null, suggested: null, suggestedAges: null, signals: null, otherAdGroups: false,
  ...o,
});

/** Every field but the names and the paused flag: two groups with the same key read the same to people. */
export function mergeKey(g: AdsTargetingGroup) {
  return JSON.stringify([g.names.length === 0, { ...g, names: undefined, moreNames: undefined, paused: undefined }]);
}

const byName = (a: string, b: string) => a.localeCompare(b, "en");

/**
 * Merges groups that read the same (owner Q5): their names joined, sorted, at most 3, the rest counted in
 * `moreNames`; paused only if all are. Order: the campaign group (no names) first, then running before paused, then by
 * first name. At most MAX_GROUPS; `more` counts the members (ad sets, ad groups) of the groups past them.
 */
export function mergeGroups(groups: AdsTargetingGroup[]): CampaignTargeting {
  const merged = new Map<string, { group: AdsTargetingGroup; names: string[]; paused: boolean }>();
  for (const g of groups) {
    const key = mergeKey(g);
    const hit = merged.get(key);
    if (hit) {
      hit.names.push(...g.names);
      hit.paused &&= g.paused;
    } else merged.set(key, { group: g, names: [...g.names], paused: g.paused });
  }
  const out = [...merged.values()].map(({ group, names, paused }) => {
    names.sort(byName);
    return { ...group, names: names.slice(0, MAX_MERGED_NAMES), moreNames: Math.max(0, names.length - MAX_MERGED_NAMES), paused };
  });
  // The merge key last, so the order never depends on the order the platform sent.
  const keyed = out.map((g) => ({ g, key: mergeKey(g) }));
  keyed.sort(({ g: a, key: ka }, { g: b, key: kb }) =>
    Number(a.names.length > 0) - Number(b.names.length > 0) || Number(a.paused) - Number(b.paused) || byName(a.names[0] ?? "", b.names[0] ?? "") || (ka < kb ? -1 : ka > kb ? 1 : 0));
  const members = (g: AdsTargetingGroup) => Math.max(1, g.names.length + g.moreNames);
  return { groups: keyed.slice(0, MAX_GROUPS).map((k) => k.g), more: keyed.slice(MAX_GROUPS).reduce((n, k) => n + members(k.g), 0) };
}
