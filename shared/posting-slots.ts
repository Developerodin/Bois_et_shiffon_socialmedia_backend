/**
 * A brand's preferred posting days and time (Settings → Time zone), read by the Planner when it dates posts: only these
 * weekdays, at this wall-clock time in the brand zone. `days`: 0 = Sunday … 6 = Saturday, at least one; `time`: "HH:MM",
 * 24-hour. null (never set, or cleared): each channel's usual days at 09:00, as before. GET/PUT
 * .../brands/[brandId]/posting-slots; PUT takes the same shape, or null to clear.
 */
export type PostingSlots = { days: number[]; time: string };
export type PostingSlotsDto = { postingSlots: PostingSlots | null };

export const DEFAULT_POSTING_TIME = "09:00";

/** A stored or sent value as a valid PostingSlots (days sorted and deduped), or null when it isn't one. */
export function parsePostingSlots(v: unknown): PostingSlots | null {
  if (!v || typeof v !== "object") return null;
  const { days, time } = v as { days?: unknown; time?: unknown };
  if (!Array.isArray(days) || typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  if (!days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) return null;
  const clean = [...new Set(days as number[])].sort((a, b) => a - b);
  return clean.length ? { days: clean, time } : null;
}
