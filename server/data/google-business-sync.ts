import type { DataSource } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { googleAccess } from "@/server/integrations/google-ads";
import { businessSyncEnabled } from "@/server/integrations/google-business-api";
import { enqueueReviewDrafts } from "@/server/google/review-drafts";
import { settleWalkedReplies } from "@/server/google/review-replies";
import { ringLowReviews } from "@/server/notifications/reviews";
import { CredentialsUnavailable, ReconnectNeeded } from "@/server/services/reconnect-needed";
import { BusinessStop, fetchDailyMetrics, fetchReviewPage, type BusinessDay, type CopiedReview } from "./google-business";
import { BUSINESS_DAYS_SOURCE } from "./google-business-source";
import { addDays, brandTimeZone, dayDate, dayOf, DEADLINE_MS, registerSync, stopReason, zoneToday, type SyncOutcome } from "./sources";

/**
 * The GOOGLE_BUSINESS data sync: once a day per location (the sweep's two-hour spread), and Sync now.
 *
 * 1. The review copy (GoogleReview): from page 1, newest change first, until a review changed before the 28-day line,
 *    the last page, MAX_PAGES, or less than DEADLINE_MARGIN_MS of the run's deadline. Only ids, stars, times and the
 *    reply's flag and state are written (google-business.ts drops the rest); a review past the line is never written.
 *    Each page is one INSERT … ON CONFLICT … WHERE … IS DISTINCT FROM, so a re-read writes nothing. Google's moderation
 *    of our posted replies on the page updates their rows (review-replies.ts settleWalkedReplies).
 * 2. The daily numbers (AnalyticsDay source "business-profile"): one Performance call from 3 days before the last
 *    stored day (late numbers settle) or the 28-day line, to yesterday, in the brand's zone. One row per day Google
 *    returned; a day older than KEEP_DAYS is never written. A failing Performance read is logged and left for the next
 *    run: the reviews are kept and the run still counts as complete.
 * 3. The first complete walk (no `copySyncedAt`) seeds `alertedAt` on the low reviews it found, so turning on or
 *    reconnecting never rings for reviews the owner already has; `copySyncedAt` is then set.
 * 4. After a complete run (afterRun): the low-review bell (notifications/reviews.ts), from the first walk's own run on,
 *    and the review-reply draft job (google/review-drafts.ts, replies switch on only), queued even if the bell failed.
 *
 * Google's policy allows this content for at most 30 days: the daily prune (jobs/runner.ts pruneOldRows) deletes the copy
 * at 28 days by updateTime and the numbers at 28 days by day, whatever the switch.
 *
 * Calls: 1–2 reviews pages and 1 Performance call a day per location (300 a minute for the project after approval).
 * Ceiling: MAX_PAGES × 50 = 1,000 review changes in 28 days per location; past it the oldest changes aren't copied (the
 * 28-day count undercounts; the bell is newest-first, so unaffected). Upgrade path: a page-token cursor with follow-ups,
 * as Shopify orders do.
 * Errors: a refused token → ReconnectNeeded (source ERROR); a permission or rate-limit stop is returned (tomorrow
 * again); anything else is thrown as a fixed text with only Prisma's code logged, so Job.lastError never quotes a value.
 */

/** Days of reviews (by updateTime) and of numbers kept: Google allows 30, the daily prune runs once a day. */
export const KEEP_DAYS = 28;
const MAX_PAGES = 20;
const DEADLINE_MARGIN_MS = 30_000;
/** Performance numbers settle within this many days (to be set from the probe); those days are read again. */
export const LATE_DAYS = 3;
const DAY_MS = 86_400_000;

type Settings = { copySyncedAt?: string };
/** `settings.copySyncedAt` when it is an ISO time, else none (a bad value reads as empty). */
export const copySyncedAtOf = (settings: unknown) => {
  const v = (settings as Settings | null)?.copySyncedAt;
  return typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : null;
};

const at = (d: Date | null) => (d ? Prisma.sql`(${d.toISOString()}::timestamptz AT TIME ZONE 'UTC')` : Prisma.sql`NULL`);

/** Writes one page's reviews (deduped by id); a row that holds the same values is left as it is. */
async function savePage(source: DataSource, reviews: CopiedReview[]) {
  const byId = new Map(reviews.map((r) => [r.reviewId, r]));
  if (!byId.size) return 0;
  const rows = [...byId.values()].map((r) => Prisma.sql`(gen_random_uuid()::text, ${source.workspaceId}, ${source.brandId}, ${source.externalId}, ${r.reviewId},
    ${r.rating}::int, ${at(r.createTime)}, ${at(r.updateTime)}, ${r.replied}, ${at(r.replyUpdateTime)}, ${r.replyState})`);
  return prisma.$executeRaw`
    INSERT INTO "GoogleReview" (id, "workspaceId", "brandId", "locationId", "reviewId", rating, "createTime", "updateTime", replied, "replyUpdateTime", "replyState")
    VALUES ${Prisma.join(rows)}
    ON CONFLICT ("brandId", "locationId", "reviewId") DO UPDATE SET
      rating = EXCLUDED.rating, "createTime" = EXCLUDED."createTime", "updateTime" = EXCLUDED."updateTime",
      replied = EXCLUDED.replied, "replyUpdateTime" = EXCLUDED."replyUpdateTime", "replyState" = EXCLUDED."replyState"
    WHERE ("GoogleReview".rating, "GoogleReview"."updateTime", "GoogleReview".replied, "GoogleReview"."replyUpdateTime", "GoogleReview"."replyState")
      IS DISTINCT FROM (EXCLUDED.rating, EXCLUDED."updateTime", EXCLUDED.replied, EXCLUDED."replyUpdateTime", EXCLUDED."replyState")`;
}

type Walk = { count: number; complete: boolean; stop: BusinessStop | null };

/** The walk from page 1 to the 28-day line (see the module comment). */
async function walkReviews(source: DataSource, access: ReturnType<typeof googleAccess>, signal: AbortSignal, started: number, now: Date): Promise<Walk> {
  const line = now.getTime() - KEEP_DAYS * DAY_MS;
  let token: string | null = null;
  let count = 0;
  let skipped = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    if (Date.now() - started > DEADLINE_MS - DEADLINE_MARGIN_MS) return { count, complete: false, stop: null };
    let read;
    try {
      read = await fetchReviewPage(access, source.externalId, token, signal);
    } catch (e) {
      if (e instanceof BusinessStop) return { count, complete: false, stop: e };
      throw e;
    }
    skipped += read.skipped;
    const inside = read.reviews.filter((r) => r.updateTime.getTime() >= line);
    count += await savePage(source, inside);
    await settleWalkedReplies(source, inside);
    if (inside.length < read.reviews.length || !read.nextPageToken) {
      if (skipped) console.warn("[google-business] reviews left out (unreadable id or time)", source.brandId, skipped);
      return { count, complete: true, stop: null };
    }
    token = read.nextPageToken;
  }
  console.warn("[google-business] page cap reached: older review changes not copied", source.brandId, MAX_PAGES);
  return { count, complete: true, stop: null };
}

/** Stores the location's days from `max(last stored − LATE_DAYS, today − KEEP_DAYS)` to yesterday. Returns the rows written, or null when Google didn't give them. */
async function saveNumbers(source: DataSource, access: ReturnType<typeof googleAccess>, signal: AbortSignal, now: Date) {
  const zone = await brandTimeZone(source);
  const today = zoneToday(zone, now);
  const oldest = addDays(today, -KEEP_DAYS);
  const to = addDays(today, -1);
  const last = await prisma.analyticsDay.findFirst({
    where: { workspaceId: source.workspaceId, brandId: source.brandId, source: BUSINESS_DAYS_SOURCE, accountId: source.externalId },
    orderBy: { day: "desc" }, select: { day: true },
  });
  const after = last ? addDays(dayOf(last.day), -LATE_DAYS) : oldest;
  const from = after > oldest ? after : oldest;
  if (from > to) return 0;
  let days: BusinessDay[];
  try {
    days = await fetchDailyMetrics(access, source.externalId, from, to, signal);
  } catch (e) {
    if (!(e instanceof BusinessStop)) throw e;
    // A reconnect is the walk's to report (it read first); here it is only the numbers left for tomorrow.
    console.warn("[google-business] numbers not read, tried again next run", source.brandId, e.reason);
    return null;
  }
  const kept = days.filter((d) => d.day >= oldest && d.day <= to);
  await prisma.$transaction(kept.map((d) => {
    const key = { brandId: source.brandId, source: BUSINESS_DAYS_SOURCE, accountId: source.externalId, day: dayDate(d.day) };
    const row = { readAt: now, data: d.values };
    return prisma.analyticsDay.upsert({ where: { brandId_source_accountId_day: key }, create: { ...key, workspaceId: source.workspaceId, ...row }, update: row });
  }));
  return kept.length;
}

/** The first complete walk: seeds the low reviews it found as already rung, and says when the copy was first whole. */
async function seedFirstWalk(source: DataSource, now: Date): Promise<SyncOutcome["settings"]> {
  await prisma.$executeRaw`
    UPDATE "GoogleReview" SET "alertedAt" = ${at(now)}
    WHERE "workspaceId" = ${source.workspaceId} AND "brandId" = ${source.brandId} AND "locationId" = ${source.externalId}
      AND rating <= 2 AND "alertedAt" IS NULL`;
  return { set: { copySyncedAt: now.toISOString() } };
}

export async function runBusinessSync(ctx: { source: DataSource; connection: { id: string; workspaceId: string; brandId: string } | null; signal: AbortSignal }): Promise<SyncOutcome> {
  if (!businessSyncEnabled()) return { count: 0, stopChain: true };
  if (!ctx.connection) throw new ReconnectNeeded("Business Profile source has no connection");
  const { source, signal } = ctx;
  const started = Date.now();
  const now = new Date();
  const access = googleAccess(ctx.connection, "GOOGLE_BUSINESS");
  let walk: Walk;
  let numbers: number | null = 0;
  let settings: SyncOutcome["settings"];
  try {
    walk = await walkReviews(source, access, signal, started, now);
    if (walk.complete && !walk.stop) {
      numbers = await saveNumbers(source, access, signal, now);
      if (!copySyncedAtOf(source.settings)) settings = await seedFirstWalk(source, now);
    }
  } catch (e) {
    // Our own credential faults keep their type (runDataSync reports them); the rest is a fixed text.
    if (e instanceof ReconnectNeeded || e instanceof CredentialsUnavailable) throw e;
    console.error("[google-business] sync failed", source.brandId, (e as Error)?.name ?? null, (e as { code?: string })?.code ?? null);
    throw new Error("google business sync failed");
  }
  if (walk.stop) return { count: walk.count, complete: false, reason: stopReason(walk.stop.reason) };
  if (!walk.complete) return { count: walk.count, complete: false, reason: "partial" };
  const today = now.toISOString().slice(0, 10);
  // The one-day window only makes afterRun eligible. syncedThrough stays null because this kind never backfills
  // (`held` is null), so no gap logic runs.
  return { count: walk.count + (numbers ?? 0), complete: true, reason: null, window: { from: today, to: today }, ...(settings && { settings }) };
}

/**
 * The bell, once the copy was first whole: this run's new copySyncedAt (the first walk's, not saved yet) or the stored
 * one. Then the reply drafts (their own job, P1), whatever the bell did.
 */
async function afterRun(source: DataSource, outcome: SyncOutcome) {
  const since = copySyncedAtOf(outcome.settings?.set) ?? copySyncedAtOf(source.settings);
  try {
    if (since) await ringLowReviews(source, new Date(since));
  } finally {
    await enqueueReviewDrafts(source);
  }
}

registerSync("GOOGLE_BUSINESS", runBusinessSync, { afterRun });

