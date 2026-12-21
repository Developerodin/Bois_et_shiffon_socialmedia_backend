import type { DataSource } from "@prisma/client";
import { SEARCH_CONSOLE_ZONE } from "@/shared";
import { prisma } from "@/server/db/prisma";
import { HISTORY_WINDOW_DAYS, type HistoryStep } from "./history";
import { fetchSearchWindow, firstSearchDay, SearchConsoleError, type SearchWindow } from "./search-console";
import { QUERY_RETENTION_DAYS, replaceDays } from "./search-sync";
import { addDays, dayDate, monthsBefore, zoneToday } from "./sources";

/**
 * Search Console's step of the history read (history.ts): back to the 16 months Google keeps, queries back to the
 * QUERY_RETENTION_DAYS housekeeping leaves.
 *
 * What is left to read is worked out from the stored days each time (unreadDays: a read day always has a SITE row), so
 * a site chosen again, which starts over, only reads the days it doesn't hold. A day stored before queries were read
 * gets its queries only; its site and page rows stay as they are.
 *
 * Calls: a window is 2 plus 3 a day (1 a day past the queries' keep, 2 a day for queries alone). A site with 90 days:
 * about 58 jobs, 10 hours and 1,150 calls, once.
 */
export const HISTORY_MONTHS = 16;
/** The daily run reads the newest 3 days again, so they are its own. */
const DAILY_DAYS = 3;

/**
 * The newest run of days still to read, newest first, at most a window and all of one sort: no SITE row, or
 * (`queriesOnly`) stored with searches shown but older than the site's first query day.
 */
async function unreadDays(source: DataSource, newest: string, oldest: string, queriesFrom: string): Promise<{ days: string[]; queriesOnly: boolean }> {
  const rows = await prisma.$queryRaw<{ day: string; held: boolean }[]>`
    SELECT to_char(g.day, 'YYYY-MM-DD') AS day, s.id IS NOT NULL AS held
    FROM generate_series(${dayDate(oldest)}::date, ${dayDate(newest)}::date, '1 day') AS g(day)
    LEFT JOIN "SearchDay" s ON s."brandId" = ${source.brandId} AND s."siteUrl" = ${source.externalId} AND s.dimension = 'SITE' AND s.day = g.day::date
    WHERE s.id IS NULL OR (s.impressions > 0 AND g.day >= ${dayDate(queriesFrom)}::date AND g.day < COALESCE((
      SELECT min(q.day) FROM "SearchQueryDay" q WHERE q."brandId" = ${source.brandId} AND q."siteUrl" = ${source.externalId} AND q.dimension = 'QUERY'
    ), 'infinity'::date))
    ORDER BY g.day DESC LIMIT ${HISTORY_WINDOW_DAYS}`;
  const queriesOnly = !!rows[0]?.held;
  const end = rows.findIndex((r, i) => r.held !== queriesOnly || r.day !== addDays(rows[0].day, -i));
  return { days: rows.slice(0, end < 0 ? undefined : end).map((r) => r.day), queriesOnly };
}

export const readSearchHistory: HistoryStep = async ({ source, token, held, through, now, mark }) => {
  const today = zoneToday(SEARCH_CONSOLE_ZONE, now);
  const oldest = monthsBefore(today, HISTORY_MONTHS);
  const queriesFrom = addDays(today, 1 - QUERY_RETENTION_DAYS);
  const { days, queriesOnly } = await unreadDays(source, addDays(through ?? held, through ? -1 : -DAILY_DAYS), oldest, queriesFrom);
  if (!days.length) return { stored: 0, done: true };

  let from = days[days.length - 1];
  let read: SearchWindow;
  try {
    if (!queriesOnly) {
      // Asked each time, not kept: what Google holds moves on daily, and a day it no longer has must not be stored as a 0.
      const first = await firstSearchDay(token, source.externalId, { from: oldest, to: days[0] });
      if (!first) return { stored: 0, done: true }; // a young site: nothing older at Google
      if (first > from) from = first;
    }
    read = await fetchSearchWindow(token, source.externalId, from, days[0], { queriesFrom, queriesOnly });
  } catch (e) {
    if (e instanceof SearchConsoleError) return { stored: 0, stop: e.reason };
    throw e;
  }
  let stored = 0;
  for (const d of [...read.days].reverse()) {
    if (!d.complete) break;
    const written = await prisma.$transaction(async (tx) => {
      if (!(await mark({ through: d.day }, tx))) return false;
      await replaceDays(tx, source, [d], { queriesOnly });
      return true;
    }, { timeout: 30_000 });
    if (!written) return { stored, ended: true };
    stored++;
  }
  return { stored, stop: read.stoppedReason };
};
