import { prisma } from "@/server/db/prisma";
import { BUSINESS_DAYS_SOURCE } from "./google-business-source";
import { KEEP_DAYS } from "./google-business-sync";

/**
 * The morning check after the Business Profile sync is switched on (scripts/check-google-business.ts), read-only:
 * every count under "kept too long" must be 0 (Google's 30-day rule; the daily prune keeps them at 28 and 29 days), and
 * each source should show a recent okAt and a copySyncedAt. Counts and ids only: no review id, name or text.
 */
export async function businessMorningCheck(now = new Date()) {
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const [reviews, days, alerts, audits, sources] = await Promise.all([
    prisma.googleReview.count({ where: { updateTime: { lt: ago(KEEP_DAYS) } } }),
    prisma.analyticsDay.count({ where: { source: BUSINESS_DAYS_SOURCE, day: { lt: new Date(`${ago(KEEP_DAYS).toISOString().slice(0, 10)}T00:00:00Z`) } } }),
    prisma.notification.count({ where: { kind: "REVIEW_ALERT", createdAt: { lt: ago(KEEP_DAYS + 1) } } }),
    prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM "AuditEvent" WHERE action = 'google.review.replied'
        AND "createdAt" < (${ago(KEEP_DAYS + 1).toISOString()}::timestamptz AT TIME ZONE 'UTC') AND (metadata ? 'reviewId' OR metadata ? 'comment')`,
    prisma.dataSource.findMany({ where: { kind: "GOOGLE_BUSINESS", status: { not: "OFF" } }, select: { id: true, brandId: true, status: true, lastResult: true, settings: true } }),
  ]);
  return {
    keptTooLong: { reviews, days, alerts, audits: audits[0]?.n ?? 0 },
    sources: sources.map((s) => {
      const last = (s.lastResult ?? {}) as { okAt?: string | null; reason?: string | null };
      return { id: s.id, brandId: s.brandId, status: s.status, okAt: last.okAt ?? null, reason: last.reason ?? null, copySyncedAt: (s.settings as { copySyncedAt?: string } | null)?.copySyncedAt ?? null };
    }),
  };
}
