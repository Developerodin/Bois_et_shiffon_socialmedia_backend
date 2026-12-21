import { randomBytes } from "node:crypto";
import type { DataSource, Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import type { Lease } from "@/server/jobs/queue";
import { accessToken } from "@/server/services/connections";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";
import { adSettingsOf, chunks } from "./ad-sync";
import type { AdDayResult } from "./ad-window";
import { CHUNK_DAYS, fetchAdWindow, META_ATTRIBUTION_DAYS } from "./meta-ads";
import { addDays, chainStart, DATA_SYNC_JOB, dayOf, enqueueSourceSync, monthsBefore, spreadSecs, zoneToday, type DayWindow } from "./sources";

/**
 * The one-time, quiet re-read of a Meta ad account's history (ads report redesign R3): it fills the funnel columns
 * (AdDay.addsToCart, paymentInfo) and AdSetDay for the days already held, which were synced before either existed.
 *
 * Shape: the jobs are DATA_SYNC_JOB jobs keyed `data:<id>:backfill:reread:<runId>:…`, so every backfill guard sees
 * them: a re-pick or a switch-off drops the pending ones (dropPendingBackfill), daily and manual runs wait while one
 * runs (backfillRunning), and the sweep's checks find them. runDataSync hands a payload with `reread` here before its
 * backfill wait, its runningSince stamp, runSync, recordSync and every chain branch, so none of those run.
 *
 * Quiet: nothing here writes DataSource.lastResult, runningSince, status, syncedThrough, settings.backfill or
 * updatedAt. Its only DataSource write is the raw `settings.reread` stamp, which Prisma's updatedAt never sees.
 *
 * Writes, per complete chunk, in one transaction: UPDATE of the two funnel columns of stored AdDay rows and INSERT of
 * AdSetDay rows (skipDuplicates). Never a delete, never an AdDay insert, never spend: a campaign Meta returns with no
 * stored row is ignored, and a stored row Meta no longer returns stays null. The read asks both levels for every
 * status, ARCHIVED and DELETED included, so the stats of deleted objects come back.
 *
 * Meeting the daily run: the re-read ends at syncedThrough − (META_ATTRIBUTION_DAYS − 1) at its start (S − 6). The
 * daily run rewrites zoneToday − 7 .. zoneToday − 1; at sweep time S is zoneToday − 2 (daily S − 5 .. S + 1) or
 * zoneToday − 1 (daily S − 6 .. S), so the two meet or share one day, and no day is left to neither (one left out
 * would keep a null funnel for good once doneAt is stamped). A shared day is harmless: both write Meta's current
 * counts, AdSetDay inserts skip duplicates. Each also waits while the other runs (Meta's per-second load). Two jobs
 * starting in the same instant can both run: data stays safe (separate transactions, same values); only Meta's load
 * sees both. Accepted (plan "Known lows").
 *
 * Failure modes: a failed read or write is logged with our reason only and rethrown (the queue's 3 attempts), then the
 * next sweep restarts from the stamp with a new key. A rate limit or the time cap keeps the chunks read and retries the
 * rest an hour later (at most RETRIES), then the sweep restarts it. Reconnect, a missing connection or a refused
 * account stops quietly; the sweep tries again the next day. A re-pick or switch-off makes the stamp update 0 rows:
 * nothing more is written or queued.
 *
 * Calls: about 190 days in 7 windows of 28 days, each 1 account call + 4 chunks × 2 levels, so about 63 calls per
 * account, once, 10 minutes apart, after the daily spread.
 */

/** The stamp in `settings.reread`. `through`: the last day written; `doneAt` once the re-read reached `end`. */
export type RereadStamp = { id: string; account: string; start: string; end: string; through: string | null; doneAt?: string };

export const REREAD_WINDOW_DAYS = 28;
const NEXT_MS = 10 * 60_000;
const RETRY_MS = 60 * 60_000;
const RETRIES = 3;
/** Longer than the daily run's 5-minute wait (sources.ts), so the two never wake together and wait on each other forever. */
const WAIT_MS = 7 * 60_000;

/** Every key of a source's re-read jobs starts with this (and so with `data:<id>:backfill:`). */
export const rereadPrefix = (sourceId: string) => `data:${sourceId}:backfill:reread:`;
/** The oldest account day Meta gives: it refuses a start beyond 37 months ago (error 3018). A day less, as a job can wait past midnight. */
export const oldestMetaDay = (zone: string | undefined, now: Date) => addDays(monthsBefore(zoneToday(zone ?? "UTC", now), 37), 1);
const stampOf = (settings: Prisma.JsonValue | null) => (settings as { reread?: RereadStamp } | null)?.reread;
const minDay = (a: string, b: string) => (a < b ? a : b);
const maxDay = (a: string, b: string) => (a > b ? a : b);

type SweepSource = Pick<DataSource, "id" | "workspaceId" | "brandId" | "kind" | "updatedAt" | "externalId" | "syncedThrough" | "settings">;
type Payload = { reread?: string; from?: string; to?: string; end?: string; retry?: number };

function enqueueWindow(source: SweepSource, runId: string, window: DayWindow & { end: string }, key: string, runAt: Date, retry?: number) {
  return enqueueSourceSync(source, "backfill", { window, key: `${rereadPrefix(source.id)}${runId}:${key}`, runAt, reread: runId, retry });
}

/** Sets one key of the stamp, only while it is still this run's on this account and the source is on: 0 rows otherwise. */
function stampSet(tx: Prisma.TransactionClient, source: SweepSource, stamp: RereadStamp, key: "through" | "doneAt", value: string) {
  return tx.$executeRaw`
    UPDATE "DataSource" SET "settings" = jsonb_set("settings", ${`{reread,${key}}`}::text[], to_jsonb(${value}::text))
    WHERE "id" = ${source.id} AND "workspaceId" = ${source.workspaceId} AND "brandId" = ${source.brandId} AND "status" <> 'OFF'
      AND "externalId" = ${stamp.account} AND "settings"->'reread'->>'id' = ${stamp.id}`;
}

/**
 * Sweep step for one META_ADS source that is on and whose backfill is complete. Once `doneAt` is set it returns before
 * any query. Otherwise, with no re-read job pending or running: a stamp of this account carries on from its `through`
 * (a chain that died), else the first time it checks for unread days and, when there are some, stamps
 * `{ start: first AdDay day, end: syncedThrough − 6 }` and queues the first window after the daily spread; with none it
 * stamps `doneAt` so it never asks again.
 */
export async function startMetaReread(s: SweepSource, now = new Date()) {
  if (s.kind !== "META_ADS" || !s.syncedThrough) return;
  const held = stampOf(s.settings);
  const mine = held && held.account === s.externalId ? held : undefined;
  if (mine?.doneAt) return;
  const alive = await prisma.job.findFirst({
    where: { type: DATA_SYNC_JOB, status: { in: ["PENDING", "RUNNING"] }, idempotencyKey: { startsWith: rereadPrefix(s.id) } },
    select: { id: true },
  });
  if (alive) return;
  const day = now.toISOString().slice(0, 10);
  const runAt = chainStart(s.id, now.getTime());
  const oldest = oldestMetaDay(adSettingsOf(s).reportsIn, now);
  if (mine) {
    const from = maxDay(oldest, mine.through ? addDays(mine.through, 1) : mine.start);
    if (from > mine.end) return void (await stampSet(prisma, s, mine, "doneAt", now.toISOString()));
    // Keyed by the sweep's day: a FAILED or dropped job never blocks it, and a double sweep queues one.
    await enqueueWindow(s, mine.id, { from, to: minDay(addDays(from, REREAD_WINDOW_DAYS - 1), mine.end), end: mine.end }, `restart:${day}`, runAt);
    return;
  }
  const end = addDays(dayOf(s.syncedThrough), -(META_ATTRIBUTION_DAYS - 1));
  const [first] = await prisma.$queryRaw<{ first: Date | null; unread: boolean }[]>`
    SELECT MIN("day") AS "first",
           EXISTS (SELECT 1 FROM "AdDay" WHERE "workspaceId" = ${s.workspaceId} AND "brandId" = ${s.brandId} AND "platform" = 'META'
                     AND "accountId" = ${s.externalId} AND "addsToCart" IS NULL AND "day" BETWEEN ${oldest}::date AND ${end}::date) AS "unread"
    FROM "AdDay" WHERE "workspaceId" = ${s.workspaceId} AND "brandId" = ${s.brandId} AND "platform" = 'META' AND "accountId" = ${s.externalId}`;
  const start = first?.first ? maxDay(oldest, dayOf(first.first)) : null;
  const id = randomBytes(8).toString("hex");
  const stamp: RereadStamp = start && first.unread && start <= end
    ? { id, account: s.externalId, start, end, through: null }
    : { id, account: s.externalId, start: start ?? end, end, through: null, doneAt: now.toISOString() };
  // Only onto the source as the sweep read it: a re-pick in between (syncedThrough back to null) or a switch-off writes nothing.
  const written = await prisma.$executeRaw`
    UPDATE "DataSource" SET "settings" = jsonb_set(COALESCE("settings", '{}'::jsonb), '{reread}', ${JSON.stringify(stamp)}::jsonb)
    WHERE "id" = ${s.id} AND "workspaceId" = ${s.workspaceId} AND "brandId" = ${s.brandId} AND "status" <> 'OFF'
      AND "externalId" = ${s.externalId} AND "syncedThrough" = ${s.syncedThrough}::date`;
  if (!written || stamp.doneAt) return;
  await enqueueWindow(s, id, { from: stamp.start, to: minDay(addDays(stamp.start, REREAD_WINDOW_DAYS - 1), end), end }, "start", runAt);
}

/**
 * One window of the re-read (runDataSync's early branch; the payload is checked there). See the module comment.
 * The window is clamped to the stamp's [start, end] and past its `through`: the payload's days are never trusted
 * beyond that.
 */
export async function runMetaReread(p: Payload, source: DataSource, lease: Lease) {
  const stamp = stampOf(source.settings);
  if (source.kind !== "META_ADS" || !stamp || stamp.id !== p.reread || stamp.account !== source.externalId || stamp.doneAt) return;

  // Wait while any other sync of this source runs (Meta's per-second load); keyed by the time it runs at, so a duplicate
  // delivery queues one wait. 7 minutes plus a per-source second, against the daily's 5 on the minute: two jobs that
  // found each other running in the same poll wake apart, so the daily one runs first and this one then goes.
  const other = await prisma.job.findFirst({
    where: { type: DATA_SYNC_JOB, status: "RUNNING", id: { not: lease.jobId }, workspaceId: source.workspaceId, brandId: source.brandId, payload: { path: ["dataSourceId"], equals: source.id } },
    select: { id: true },
  });
  if (other) {
    const runAt = new Date(Math.ceil((Date.now() + WAIT_MS) / 60_000) * 60_000 + (spreadSecs(source.id) % 60) * 1000);
    await enqueueWindow(source, stamp.id, { from: p.from!, to: p.to!, end: p.end! }, `wait:${runAt.toISOString()}`, runAt, p.retry);
    return;
  }

  const from = maxDay(maxDay(p.from!, stamp.start), stamp.through ? addDays(stamp.through, 1) : stamp.start);
  const to = minDay(p.to!, stamp.end);
  // Nothing left in this window: a later step (or the end) is someone else's. A chain that died is the sweep's.
  if (from > to) {
    if (stamp.through && stamp.through >= stamp.end) await stampSet(prisma, source, stamp, "doneAt", new Date().toISOString());
    return;
  }

  try {
    const connection = source.connectionId
      ? await prisma.integrationConnection.findFirst({ where: { id: source.connectionId, workspaceId: source.workspaceId, brandId: source.brandId } })
      : null;
    if (!connection || connection.status === "REVOKED") return void console.warn("[data] reread stopped", source.brandId, "no_connection");
    let token: string;
    try {
      token = await accessToken(connection);
    } catch (e) {
      if (e instanceof ReconnectNeeded) return void console.warn("[data] reread stopped", source.brandId, "reconnect");
      throw e;
    }

    const read = await fetchAdWindow(token, source.externalId, from, to);
    const settings = adSettingsOf(source);
    if ((read.currency && settings.currency && read.currency !== settings.currency) || (read.timeZone && settings.reportsIn && read.timeZone !== settings.reportsIn)) {
      throw new Error("ad account currency or time zone changed at Meta");
    }
    if (read.stoppedReason === "failed") throw new Error("meta read failed");
    if (read.stoppedReason === "reconnect" || read.stoppedReason === "permission") {
      return void console.warn("[data] reread stopped", source.brandId, read.stoppedReason);
    }

    let through = stamp.through;
    for (const chunk of chunks(read.days, CHUNK_DAYS)) {
      if (!(await writeChunk(source, stamp, read.currency ?? settings.currency ?? "", chunk))) {
        return void console.warn("[data] reread stopped", source.brandId, "replaced");
      }
      through = chunk[chunk.length - 1].day;
    }

    if (!read.stoppedReason) {
      if (to >= stamp.end) {
        await stampSet(prisma, source, stamp, "doneAt", new Date().toISOString());
        return;
      }
      const next = addDays(to, 1);
      // Keyed by this job's id: a duplicate delivery queues one, and a restarted chain gets its own keys.
      await enqueueWindow(source, stamp.id, { from: next, to: minDay(addDays(next, REREAD_WINDOW_DAYS - 1), stamp.end), end: stamp.end }, `${next}:${lease.jobId}`, new Date(Date.now() + NEXT_MS));
    } else if ((p.retry ?? 0) < RETRIES) {
      // Rate limited or capped: the rest of this window from the last stamped day, in an hour; then the sweep.
      const retry = (p.retry ?? 0) + 1;
      const rest = through ? addDays(through, 1) : from;
      if (rest <= to) await enqueueWindow(source, stamp.id, { from: rest, to, end: stamp.end }, `${rest}:${lease.jobId}:r${retry}`, new Date(Date.now() + RETRY_MS), retry);
    }
  } catch (error) {
    // Our reason only, never the error object (it could carry a provider's text).
    console.warn("[data] reread failed", source.brandId, error instanceof Error ? error.message : "unknown");
    throw error;
  }
}

/**
 * One complete chunk: the stamp first (0 rows: re-picked or switched off, so nothing is written), then the funnel
 * UPDATE and the ad set INSERT, in one transaction.
 */
async function writeChunk(source: DataSource, stamp: RereadStamp, currency: string, chunk: AdDayResult[]) {
  const funnel = chunk.flatMap((d) => d.campaigns.map((c) => ({ campaign_id: c.campaignId, day: d.day, adds: c.addsToCart ?? 0, pay: c.paymentInfo ?? 0 })));
  const adSets: Prisma.AdSetDayCreateManyInput[] = chunk.flatMap((d) => (d.adSets ?? []).map((a) => ({
    workspaceId: source.workspaceId,
    brandId: source.brandId,
    accountId: stamp.account,
    campaignId: a.campaignId,
    adSetId: a.adSetId,
    adSetName: a.name.slice(0, 500),
    day: new Date(`${d.day}T00:00:00Z`),
    currency,
    spend: a.spend,
    impressions: a.impressions,
    clicks: a.clicks,
    purchases: a.purchases,
    purchaseValue: a.purchaseValue,
  })));
  return prisma.$transaction(async (tx) => {
    if (!(await stampSet(tx, source, stamp, "through", chunk[chunk.length - 1].day))) return false;
    if (funnel.length) {
      await tx.$executeRaw`
        UPDATE "AdDay" AS a SET "addsToCart" = f.adds, "paymentInfo" = f.pay
        FROM jsonb_to_recordset(${JSON.stringify(funnel)}::jsonb) AS f(campaign_id text, day date, adds int, pay int)
        WHERE a."workspaceId" = ${source.workspaceId} AND a."brandId" = ${source.brandId} AND a."platform" = 'META'
          AND a."accountId" = ${stamp.account} AND a."campaignId" = f.campaign_id AND a."day" = f.day`;
    }
    if (adSets.length) await tx.adSetDay.createMany({ data: adSets, skipDuplicates: true });
    return true;
  });
}
