import type { RequestStatus } from "@/shared";
import { memberRole } from "@/server/auth/permissions";
import { hitRateLimit, limitKey } from "@/server/auth/rate-limit";
import { canReportSuspension } from "@/server/auth/suspended-report";
import { prisma } from "@/server/db/prisma";
import { AccountFlowError } from "@/server/services/accounts";
import { nameLookup, PAGE } from "@/server/services/platform-admin";
import { errorLabel } from "@/server/text";

/**
 * Problems customers describe to the platform admins ("Report a problem", and the form a suspended person gets after
 * the right password or Google). The words are the customer's: no audit row, log line or error may carry them.
 */

/**
 * How long a message is kept: 90 days after it is resolved, and never more than 12 months after it was sent, whichever
 * ends first (the privacy page says so). One day less here: the sweep runs once a day, so a message can outlast these by a day.
 */
const KEEP_RESOLVED_DAYS = 89;
const KEEP_SENT_DAYS = 364;

/** Daily sweep: messages past either limit, and those of deleted accounts. */
export async function pruneSupportRequests(now: Date) {
  const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
  const { count } = await prisma.supportRequest.deleteMany({
    where: { OR: [{ resolvedAt: { lt: ago(KEEP_RESOLVED_DAYS) } }, { createdAt: { lt: ago(KEEP_SENT_DAYS) } }, { user: { deletedAt: { not: null } } }] },
  });
  return count;
}

/**
 * Saves a message (already cleaned). The same open message from the same person is saved once, however often it is sent:
 * the lock makes two sends at once take turns. `ip`: only for the suspended form, as a shared office could reach its
 * limit. ponytail: many accounts at 10 a day each could still flood the list; limit by workspace if that happens.
 */
export async function createSupportRequest(input: { userId: string; message: string; page?: string | null; workspaceId?: string | null; ip?: string }) {
  const { userId, message, page } = input;
  const workspaceId = input.workspaceId && (await memberRole(input.workspaceId, userId)) ? input.workspaceId : null;
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`support:${userId}`}))`;
    if (await tx.supportRequest.findFirst({ where: { userId, message, resolvedAt: null }, select: { id: true } })) return;
    const hit = async (key: string, limit: number, hours: number) => (await hitRateLimit(key, limit, hours * 3_600_000, 1, tx, true)).allowed;
    // Throwing undoes a hit already counted here.
    if (input.ip && !(await hit(limitKey("support:ip", input.ip), 30, 1))) throw new AccountFlowError("You've sent several messages already. Try again in an hour.", 429);
    if (!(await hit(limitKey("support:user", userId), 10, 24))) throw new AccountFlowError("You've sent several messages already. Try again tomorrow.", 429);
    await tx.supportRequest.create({ data: { userId, workspaceId, page, message } });
  });
}

/** One page for the platform admins. The caller records the reading (recordRequestsView). */
export async function listSupportRequests(status: RequestStatus, page: number) {
  const open = status === "open";
  const where = { resolvedAt: open ? null : { not: null } };
  const [total, found] = await Promise.all([
    prisma.supportRequest.count({ where }),
    prisma.supportRequest.findMany({
      where,
      orderBy: [open ? { createdAt: "desc" } : { resolvedAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * PAGE,
      take: PAGE,
      include: { user: { select: { id: true, name: true, email: true, status: true, deletedAt: true, isPlatformAdmin: true } }, workspace: { select: { id: true, name: true } } },
    }),
  ]);
  const names = await nameLookup(found.map((r) => ({ userId: r.resolvedByUserId })));
  return {
    total,
    hasMore: total > page * PAGE,
    rows: found.map(({ id, createdAt, message, page, user, workspace, resolvedAt, resolvedByUserId }) => ({
      id, createdAt, message, page, workspace, resolvedAt,
      person: { id: user.id, name: user.name, email: user.email, status: user.status },
      canReactivate: canReportSuspension(user),
      resolvedBy: names({ userId: resolvedByUserId }).who,
    })),
  };
}

/** For the number in the console's menu. Undefined when it can't be counted: the console must still open. */
export async function openRequestCount() {
  try {
    return await prisma.supportRequest.count({ where: { resolvedAt: null } });
  } catch (error) {
    console.error("[support] open requests not counted:", errorLabel(error));
    return undefined;
  }
}

/** Once: of two admins at the same moment, one gets the 409. The change and its log row are one transaction. */
export async function resolveSupportRequest(adminId: string, id: string) {
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.supportRequest.updateMany({ where: { id, resolvedAt: null }, data: { resolvedAt: new Date(), resolvedByUserId: adminId } });
    if (count !== 1) {
      // Refused already; this read only picks the sentence.
      throw (await tx.supportRequest.count({ where: { id } })) ? new AccountFlowError("Another admin already resolved this.", 409) : new AccountFlowError("This request no longer exists.", 404);
    }
    await tx.auditEvent.create({ data: { actorUserId: adminId, action: "platform.request_resolved", entityType: "SupportRequest", entityId: id } });
  });
}
