import type { ContentChannel } from "@prisma/client";
import { WallTimeError, wallTime, zonedInstant } from "@/server/content/offer-checks";
import { DEFAULT_POSTING_TIME, type PostingSlots } from "@/shared";

/**
 * Posting cadence and slot assignment for the Planner (deterministic; the AI only proposes posts).
 * Weekly cadence per channel family; never two posts on the same channel on the same day.
 * A brand's preferred posting days and time (BrandProfile.postingSlots, Settings → Time zone) replace every channel's
 * days and the 09:00 slot; a channel the Planner never dates (no days here) stays undated.
 */
export const WEEKDAYS_BY_CHANNEL: Record<ContentChannel, number[]> = {
  // 0 = Sunday … 6 = Saturday
  INSTAGRAM_POST: [2, 5],
  INSTAGRAM_CAROUSEL: [3],
  INSTAGRAM_REEL: [1, 4],
  FACEBOOK_POST: [2, 6],
  FACEBOOK_REEL: [1, 4],
  FACEBOOK_STORY: [], // never planned yet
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
 * `until` (a dated campaign's window): searched to `until` (a year at most) instead of `horizonDays`; any weekday, the
 * slot is the later of 09:00 and `from`, and before `until`.
 * `prefs`: the brand's preferred days (instead of the channel's) and time (instead of 09:00), both brand-local. With
 * `until` too (owner-visible change, 2026-12-04: campaign posts used to take any weekday), a first pass takes only the
 * preferred days at the preferred time, at or after `from`; the any-weekday pass above runs only when that finds
 * nothing: no preferred day falls in the window, or every one is taken. Each call starts from `from`: the Planner passes
 * the last slot of the same campaign and channel (when later than the campaign's start), so a post dated by that
 * fallback never lands before one dated earlier on a preferred day.
 */
export function nextSlot(channel: ContentChannel, from: Date, taken: Set<string>, horizonDays = 30, until?: Date, timeZone = "UTC", prefs: PostingSlots | null = null): Date | null {
  const usual = WEEKDAYS_BY_CHANNEL[channel];
  const weekdays = prefs && usual.length ? prefs.days : usual;
  const time = prefs?.time ?? DEFAULT_POSTING_TIME;
  const days = until ? Math.min(366, Math.ceil((until.getTime() - from.getTime()) / 86_400_000) + 1) : horizonDays;
  // strictDays: only `weekdays`. Without `until` that is the cadence; with it, the preferred days' first pass.
  const passes = !until ? [true] : prefs && usual.length ? [true, false] : [false];
  for (const strictDays of passes) {
    let day = dayKey(from, timeZone);
    for (let i = 0; i <= days; i++, day = nextDay(day)) {
      // The weekday of a calendar day doesn't depend on the zone: read it from the day itself.
      if (strictDays && !weekdays.includes(new Date(`${day}T00:00:00Z`).getUTCDay())) continue;
      // A preferred time can fall in a clock change's gap on one day (02:30 on a spring-forward night): that day is skipped.
      let at: Date;
      try {
        at = zonedInstant(`${day}T${time}`, timeZone);
      } catch (e) {
        if (e instanceof WallTimeError) continue;
        throw e;
      }
      // A campaign's preferred pass keeps the preferred time exactly, so a day whose time is past `from` is skipped.
      if (until && strictDays && at < from) continue;
      const slot = new Date(Math.max(at.getTime(), until ? from.getTime() : 0));
      if (until && slot >= until) break;
      const key = `${channel}:${day}`;
      if (taken.has(key)) continue;
      taken.add(key);
      return slot;
    }
  }
  return null;
}

/** A dated post's taken key: its channel and brand-local day (as nextSlot reads them). */
export const takenKey = (channel: ContentChannel, date: Date, timeZone = "UTC") => `${channel}:${dayKey(date, timeZone)}`;
