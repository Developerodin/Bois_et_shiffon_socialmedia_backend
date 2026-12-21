import { adSettingsOf, replaceAdDays } from "./ad-sync";
import { HISTORY_WINDOW_DAYS, type HistoryStep } from "./history";
import { fetchAdWindow } from "./meta-ads";
import type { RereadStamp } from "./meta-ads-reread";
import { addDays, monthsBefore, planOf, zoneToday } from "./sources";

/**
 * Meta's step of the history read (history.ts): the ad account's days before its first BACKFILL_DAYS, campaigns and ad
 * sets, archived and deleted ones included.
 *
 * The end is a date, never an empty answer: an account can go months without spend. Meta refuses a start beyond 37
 * months ago (its error 3018); a day less keeps clear of the limit while a job waits.
 *
 * A window is one read: anything short of all its days is dropped and read again. Its days are written before the
 * stamp, so a crash in between only writes the same days again.
 *
 * Calls: 3 a window (account, campaigns, ad sets), more when an answer has several pages. About 135 jobs, 23 hours and
 * 400 calls for an account, once.
 */
export const META_HISTORY_MONTHS = 37;

export const readMetaHistory: HistoryStep = async ({ source, token, through, now, mark }) => {
  const settings = adSettingsOf(source);
  // The funnel re-read (meta-ads-reread.ts) works out its days from the stored rows: it goes first.
  const reread = (settings as { reread?: RereadStamp }).reread;
  if (reread?.account !== source.externalId || !reread.doneAt) return { stored: 0, busy: true };

  const oldest = addDays(monthsBefore(zoneToday(settings.reportsIn ?? "UTC", now), META_HISTORY_MONTHS), 1);
  // From the plan's start, not the first stored row: rows of an earlier choice can lie beyond a gap.
  const to = addDays(through ?? planOf(settings)!.start, -1);
  if (to < oldest) return { stored: 0, done: true };
  const week = addDays(to, 1 - HISTORY_WINDOW_DAYS);
  const from = week < oldest ? oldest : week;

  const read = await fetchAdWindow(token, source.externalId, from, to, { withDeleted: true });
  if (read.stoppedReason) return { stored: 0, stop: read.stoppedReason };
  // Not the account as it was chosen any more: the daily sync says so, this only waits.
  if (!read.currency || read.currency !== settings.currency || read.timeZone !== settings.reportsIn) return { stored: 0, stop: "permission" };
  await replaceAdDays(source, "META", read.currency, read.days);
  if (!(await mark(from))) return { stored: 0, ended: true };
  return { stored: read.days.length, ...(read.busy && { busy: true as const }) };
};
