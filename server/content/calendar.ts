import type { ContentChannel } from "@prisma/client";
import { wallTime, zonedInstant } from "@/server/content/offer-checks";

/**
 * Posting cadence and slot assignment for the Planner (deterministic; the AI only proposes posts).
 * Weekly cadence per channel family; never two posts on the same channel on the same day.
 * ponytail: fixed cadence; make it a per-brand setting (Settings → mix rules) when a brand asks.
 */
export const WEEKDAYS_BY_CHANNEL: Record<ContentChannel, number[]> = {
  // 0 = Sunday … 6 = Saturday
  INSTAGRAM_POST: [2, 5],
  INSTAGRAM_CAROUSEL: [3],
  INSTAGRAM_REEL: [1, 4],
  FACEBOOK_POST: [2, 6],
  PINTEREST_PIN: [1, 3, 5],
  THREADS_POST: [2, 4],
  INSTAGRAM_STORY: [3, 6], // twice a week at most: the Planner proposes one now and then
  LINKEDIN_POST: [2, 4], // weekdays: LinkedIn is read at work
  X_POST: [1, 3, 5],
  YOUTUBE_VIDEO: [], // never planned: YouTube posts are made by a person from a video (New post)
};

/** The day `d` falls on in `timeZone`, "YYYY-MM-DD". */
const dayKey = (d: Date, timeZone: string) => wallTime(d, timeZone).slice(0, 10);
const nextDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * Next free day for `channel` on/after `from`'s day, within `horizonDays`, as brand-local days in `timeZone` (the
 * cadence weekday and the taken day are the brand's): the slot is 09:00 brand-local. Null if none.
 * `until` (a dated campaign's window): any weekday, the slot is the later of 09:00 and `from`, and before `until`.
 */
export function nextSlot(channel: ContentChannel, from: Date, taken: Set<string>, horizonDays = 30, until?: Date, timeZone = "UTC"): Date | null {
  let day = dayKey(from, timeZone);
  for (let i = 0; i <= horizonDays; i++, day = nextDay(day)) {
    // The weekday of a calendar day doesn't depend on the zone: read it from the day itself.
    if (!until && !WEEKDAYS_BY_CHANNEL[channel].includes(new Date(`${day}T00:00:00Z`).getUTCDay())) continue;
    const slot = new Date(Math.max(zonedInstant(`${day}T09:00`, timeZone).getTime(), until ? from.getTime() : 0));
    if (until && slot >= until) return null;
    const key = `${channel}:${day}`;
    if (taken.has(key)) continue;
    taken.add(key);
    return slot;
  }
  return null;
}

/** A dated post's taken key: its channel and brand-local day (as nextSlot reads them). */
export const takenKey = (channel: ContentChannel, date: Date, timeZone = "UTC") => `${channel}:${dayKey(date, timeZone)}`;
