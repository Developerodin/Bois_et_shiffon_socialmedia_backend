import type { DataSyncResult } from "@/shared";
import { prisma } from "@/server/db/prisma";
import { adSettingsOf, replaceAdDays } from "./ad-sync";
import { HISTORY_WINDOW_DAYS, type HistoryStep } from "./history";
import { fetchAdWindow, META_ATTRIBUTION_DAYS } from "./meta-ads";
import { oldestMetaDay, rereadPrefix, type RereadStamp } from "./meta-ads-reread";
import { addDays, DATA_SYNC_JOB, dayOf, planOf } from "./sources";

/** Tries on this many days, then a week Meta refuses is left out. Long on purpose: a week left out isn't asked for again. */
const SKIP_AFTER_DAYS = 7;
/** The daily sync worked this lately: once a day, and a late run. */
const DAILY_OK_MS = 36 * 3_600_000;

/**
 * Meta's step of the history read (history.ts): the ad account's days, campaigns and ad sets, back to the day it was
 * created or the oldest Meta gives (oldestMetaDay).
 *
 * The days already held come first: the first sync used to leave out archived and deleted campaigns, so each held day
 * is read again in full. A campaign Meta gives no more keeps the days held of it: they can't be read twice. An account chosen since then starts below its first sync (saveAdSource's stamp).
 *
 * The end is a date, never an empty answer: an account can go months without spend. A refusal of the dates themselves
 * before the first held day ends it too, or it would be asked again every day for ever.
 *
 * A window is one read: anything short of all its days is dropped and read again. Its days are written before the
 * stamp, so a crash in between only writes the same days again.
 *
 * A week refused on SKIP_AFTER_DAYS days no longer holds up the older ones. A day counts only while the daily sync,
 * which asks Meta the same way, works: an outage fails both. Meta being busy or our app being paused never counts.
 * Among the held days nothing is touched: they stay as they are and stay covered. Older than those it is a hole, kept
 * in the stamp (`skipped`): the pages name it, and nothing is compared with it.
 *
 * Calls: 3 a window (account, campaigns, ad sets), more when an answer has several pages. About 160 jobs, 27 hours and
 * 480 calls for an account, once.
 */
export const readMetaHistory: HistoryStep = async ({ source, token, held, through, now, mark }) => {
  const settings = adSettingsOf(source);
  // The funnel re-read (meta-ads-reread.ts) works on the same days: it goes first while it has a job. One that ran out
  // of tries has none, so it never holds this up for good.
  if (!(settings as { reread?: RereadStamp }).reread?.doneAt) {
    const reread = await prisma.job.findFirst({
      where: { type: DATA_SYNC_JOB, status: { in: ["PENDING", "RUNNING"] }, brandId: source.brandId, idempotencyKey: { startsWith: rereadPrefix(source.id) } },
      select: { id: true },
    });
    if (reread) return { stored: 0, busy: true };
  }

  const plan = planOf(settings)!;
  // Kept in the stamp from the first window on: the days held stay covered while they are read again.
  let start = settings.history?.start;
  if (!through) {
    const first = await prisma.adDay.findFirst({
      where: { workspaceId: source.workspaceId, brandId: source.brandId, platform: "META", accountId: source.externalId }, orderBy: { day: "asc" }, select: { day: true },
    });
    start = first && dayOf(first.day) < plan.start ? dayOf(first.day) : plan.start;
  }

  const oldest = oldestMetaDay(settings.reportsIn, now);
  // The daily run reads the newest days itself; the two meet as the re-read's do (meta-ads-reread.ts).
  const to = through ? addDays(through, -1) : addDays(held, 1 - META_ATTRIBUTION_DAYS);
  if (to < oldest) return { stored: 0, done: true };
  const week = addDays(to, 1 - HISTORY_WINDOW_DAYS);
  const from = week < oldest ? oldest : week;

  const read = await fetchAdWindow(token, source.externalId, from, to, { created: true });
  if (read.refusedDates && to < (start ?? plan.start)) return { stored: 0, done: true };
  const okAt = (source.lastResult as DataSyncResult | null)?.okAt;
  const dailyOk = !!okAt && now.getTime() - Date.parse(okAt) < DAILY_OK_MS;
  if (read.stoppedReason === "failed" && read.currency && dailyOk && read.problem !== "provider-busy" && read.problem !== "ours") {
    const on = now.toISOString().slice(0, 10);
    const last = settings.history?.failed;
    const days = last?.through !== (through ?? "") ? 1 : last.on === on ? last.days : last.days + 1;
    if (days < SKIP_AFTER_DAYS) {
      await mark({ failed: { through: through ?? "", days, on } });
      return { stored: 0, stop: "failed" };
    }
    const first = start ?? plan.start;
    const older = to < first;
    // A window that reaches below the held days ends at the first of them; the days before it are asked for on their own.
    const next = !older && from < first ? first : from;
    const skipped = older ? [...(settings.history?.skipped ?? []), { from, to }] : undefined;
    console.warn("[ads] history week skipped", source.brandId, source.externalId, from, to);
    return (await mark({ through: next, ...(start && { start }), ...(skipped && { skipped }) })) ? { stored: 0 } : { stored: 0, ended: true };
  }
  if (read.stoppedReason) return { stored: 0, stop: read.stoppedReason };
  // Not the account as it was chosen any more: the daily sync says so, this only waits.
  if (!read.currency || read.currency !== settings.currency || read.timeZone !== settings.reportsIn) return { stored: 0, stop: "permission" };
  if (read.days.length) {
    await replaceAdDays(source, "META", read.currency, read.days, { keepMissing: true });
    if (!(await mark({ through: read.days[0].day, ...(start && { start }) }))) return { stored: 0, ended: true };
  }
  // Fewer days than asked for: the account was created after `from`.
  if (read.days[0]?.day !== from) return { stored: read.days.length, done: true };
  return { stored: read.days.length, ...(read.busy && { busy: true as const }) };
};
