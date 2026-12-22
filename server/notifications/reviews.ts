import type { DataSource } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { REVIEW_ALERT_KEYS } from "@/server/auth/permissions";
import { prisma } from "@/server/db/prisma";
import { businessSyncEnabled } from "@/server/integrations/google-business-api";
import { alertRecipients } from "@/server/notifications/ads";

/**
 * The low-review bell: GOOGLE_BUSINESS's afterRun (sources.ts runs it after a complete daily or manual run only, never
 * while the sync switch is off). A review that arrives at, or changes to, 1–2 stars rings once for the workspace's
 * owners (REVIEW_ALERT_KEYS, checked again when the bell reads it), once per review while its GoogleReview row lives
 * (`alertedAt`). The notice holds Google's review id, the stars and `changed`: no name, no text. Notices are deleted at
 * 29 days (pruneNotifications), as the copy is at 28 (Google allows 30).
 *
 * In one transaction, on this source's location only:
 * 1. Silent: a low unrung row whose updateTime is not after max(copySyncedAt, now − SILENT_DAYS) is marked as rung, so
 *    it never rings later on a reply or a re-read: one the first walk saw (it seeds them; this catches its seconds) or
 *    one left unrung for over two weeks (a gap while the bell wasn't running).
 * 2. Ring: the remaining low unrung rows are marked and returned. `changed`: updateTime is over a minute after
 *    createTime (an edit or a reply moved it). Whether a reply moves updateTime is for the probe to confirm; the text is
 *    true either way ("is now 2 stars").
 * 3. One notice per recipient and row (dedupe key REVIEW_ALERT:<user>:<row>, skipDuplicates). No recipients (an archived
 *    brand, nobody with the keys) still marks the rows.
 *
 * Retries and races: a row is marked in the same statement that picks it (alertedAt IS NULL), so a second run or worker
 * finds nothing; the dedupe key covers a replayed transaction. 4 → 1 rings once; 1 → 5 → 1 rings once (alertedAt
 * stays). Known low: a review edited down again after its row was pruned (28 days unchanged) may ring a second time.
 * Ceiling: one location's low rows in 28 days, a handful; one createMany per run.
 */

/** Unrung low reviews older than this (or than the first complete walk) are marked silently, never rung. */
export const SILENT_DAYS = 14;
const DAY_MS = 86_400_000;

/** What a REVIEW_ALERT notice stores: Google's id and stars, and whether the review had changed since it was written. */
export type ReviewAlertData = { reviewId: string; rating: number; changed: boolean };

const utc = (d: Date) => Prisma.sql`(${d.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

/**
 * Rings the bell for this source's new low reviews (see the module comment). `since`: when the copy was first whole
 * (copySyncedAt). Returns how many reviews rang. A failure is thrown as a fixed text (sources.ts logs it; the sync
 * stays complete).
 */
export async function ringLowReviews(source: DataSource, since: Date, now = new Date()): Promise<number> {
  if (!businessSyncEnabled()) return 0;
  const line = new Date(Math.max(since.getTime(), now.getTime() - SILENT_DAYS * DAY_MS));
  const where = Prisma.sql`"workspaceId" = ${source.workspaceId} AND "brandId" = ${source.brandId} AND "locationId" = ${source.externalId}
      AND rating <= 2 AND "alertedAt" IS NULL`;
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE "GoogleReview" SET "alertedAt" = ${utc(now)} WHERE ${where} AND "updateTime" <= ${utc(line)}`;
      const rung = await tx.$queryRaw<{ id: string; reviewId: string; rating: number; changed: boolean }[]>`
        UPDATE "GoogleReview" SET "alertedAt" = ${utc(now)} WHERE ${where}
        RETURNING id, "reviewId", rating, ("updateTime" > "createTime" + interval '1 minute') AS changed`;
      if (!rung.length) return 0;
      const to = await alertRecipients(source, REVIEW_ALERT_KEYS, tx);
      if (to.length) {
        await tx.notification.createMany({
          data: rung.flatMap((r) => to.map((userId) => {
            const data: ReviewAlertData = { reviewId: r.reviewId, rating: r.rating, changed: r.changed };
            return { kind: "REVIEW_ALERT" as const, workspaceId: source.workspaceId, brandId: source.brandId, userId, data, dedupeKey: `REVIEW_ALERT:${userId}:${r.id}` };
          })),
          skipDuplicates: true,
        });
      }
      return rung.length;
    });
  } catch (e) {
    // Only Prisma's code: a thrown message could quote a value.
    console.error("[google-business] review bell failed", source.brandId, (e as { code?: string })?.code ?? null);
    throw new Error("google business review bell failed");
  }
}
