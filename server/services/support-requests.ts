import { prisma } from "@/server/db/prisma";

/**
 * Problems customers describe to the platform admins ("Report a problem", and the form a suspended person gets after
 * the right password or Google). The words are the customer's: no audit row, log line or error may carry them.
 */

/**
 * How long a message is kept: 90 days after it is resolved, and never more than 12 months after it was sent, whichever
 * ends first (the privacy page says so). 364, not 365: the sweep runs once a day, so a message can outlast this by a day.
 */
const KEEP_RESOLVED_DAYS = 90;
const KEEP_SENT_DAYS = 364;

/** Daily sweep: messages past either limit, and those of deleted accounts. */
export async function pruneSupportRequests(now: Date) {
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const { count } = await prisma.supportRequest.deleteMany({
    where: { OR: [{ resolvedAt: { lt: ago(KEEP_RESOLVED_DAYS) } }, { createdAt: { lt: ago(KEEP_SENT_DAYS) } }, { user: { deletedAt: { not: null } } }] },
  });
  return count;
}
