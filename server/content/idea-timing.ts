import type { OpportunityTimingKind } from "@prisma/client";
import { z } from "zod";
import { validUntilFor } from "@/server/content/idea-lifecycle";
import { dayStart } from "@/server/content/offer-checks";

/**
 * An idea's timing from Scout's answer: TIMELY (a window of brand-local days), EVERGREEN or UNKNOWN, bounded here per
 * idea, so one bad date costs that idea its dates (UNKNOWN), never the run. The model's schema stays loose (nullable
 * strings, strict mode); these bounds are the ones that count.
 * A window ends at the end of its last brand-local day (validUntilFor, the lifecycle's definition, which the sweep
 * compares with `validUntil <= now`); it starts at the start of its first day.
 */

/** The furthest ahead a window may end: past that the date is more likely wrong than planned. */
export const MAX_WINDOW_DAYS = 366;
const DAY_MS = 86_400_000;

const Day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d);

/**
 * Scout's timing fields, bounded field by field: a field out of bounds is dropped (null; an unknown kind is UNKNOWN), so
 * junk in a date an evergreen idea doesn't use, or a bad first day, costs only that field. Real days only; a short
 * one-line why (control characters dropped).
 */
export const ScoutTiming = z.object({
  timingKind: z.enum(["TIMELY", "EVERGREEN", "UNKNOWN"]).catch("UNKNOWN"),
  windowStart: Day.nullable().catch(null),
  windowEnd: Day.nullable().catch(null),
  timingWhy: z.preprocess((v) => (typeof v === "string" ? v.replace(/\p{Cc}+/gu, " ").trim().slice(0, 300) || null : v), z.string().nullable()).catch(null),
});

export type IdeaTiming = { timingKind: OpportunityTimingKind; windowStartsAt: Date | null; windowEndsAt: Date | null; validUntil: Date | null; timingWhy: string | null };

const UNKNOWN: IdeaTiming = { timingKind: "UNKNOWN", windowStartsAt: null, windowEndsAt: null, validUntil: null, timingWhy: null };

/**
 * The timing to store for Scout's answer (no usable kind, or for TIMELY no usable last day → UNKNOWN). TIMELY needs a
 * last day no more than MAX_WINDOW_DAYS after today and a first day (optional) not after it. A window that has already
 * ended is kept as given: the idea is then past its window, in History, and never back in To review.
 */
export function ideaTiming(raw: unknown, today: string, timeZone: string): IdeaTiming {
  const t = ScoutTiming.safeParse(raw);
  if (!t.success) return UNKNOWN;
  const { timingKind, windowStart, windowEnd, timingWhy } = t.data;
  if (timingKind !== "TIMELY") return { ...UNKNOWN, timingKind, timingWhy };
  if (!windowEnd || Date.parse(windowEnd) > Date.parse(today) + MAX_WINDOW_DAYS * DAY_MS || (windowStart && windowStart > windowEnd)) return { ...UNKNOWN, timingWhy };
  const validUntil = validUntilFor(windowEnd, timeZone);
  return { timingKind, windowStartsAt: windowStart ? dayStart(windowStart, timeZone) : null, windowEndsAt: validUntil, validUntil, timingWhy };
}

/**
 * What a found-again idea's stored timing becomes: Scout's new timing, except that an UNKNOWN answer keeps what is
 * stored, a window that has already closed is never written (a NEEDS_REFRESH or EXPIRED idea is not revived into it,
 * and an open idea isn't closed by it), and an idea whose window has passed (EXPIRED, or not yet swept) takes only a
 * window that is still open, so a vaguer answer never brings it back.
 */
export function timingUpdate(stored: { validUntil: Date | null }, next: IdeaTiming, now: Date): Partial<IdeaTiming> {
  if (next.timingKind === "UNKNOWN") return {};
  if (next.validUntil !== null && next.validUntil <= now) return {};
  const ended = stored.validUntil !== null && stored.validUntil <= now;
  if (ended && !(next.validUntil && next.validUntil > now)) return {};
  return next;
}

/** A window still open at `now`: what brings an EXPIRED idea back to To review (owner decision). */
export const opensAgain = (t: Partial<IdeaTiming>, now: Date) => t.timingKind === "TIMELY" && !!t.validUntil && t.validUntil > now;
