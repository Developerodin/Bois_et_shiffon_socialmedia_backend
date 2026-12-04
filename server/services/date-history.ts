import type { Prisma, PrismaClient } from "@prisma/client";
import type { PostDateSource, PostDateWarning } from "@/shared";

/**
 * A post's planned-date history: one append-only AuditEvent per change (`content.date.set|clear|move`), read back by
 * releaseState as `date.history`. Every writer of ContentItem.scheduledFor records here, so the history is complete:
 * the date field (setPostDate, no source), scheduling and Publish now, "I posted it", a story's Post by hand, and
 * creating a post with a date (New post, the Planner). Kept free of publishing.ts so publishing can call it.
 */
type Db = Prisma.TransactionClient | PrismaClient;

const validZone = (z: string | null | undefined): z is string => {
  if (!z) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: z });
    return true;
  } catch {
    return false;
  }
};

/** The zone a date is shown and judged in: the brand's, else the person's browser zone, else UTC. */
export const dateZone = (brandZone: string | null | undefined, clientZone: string | null | undefined) =>
  validZone(brandZone) ? brandZone : validZone(clientZone) ? clientZone : "UTC";

export const sameInstant = (a: Date | null | undefined, b: Date | null | undefined) => (a?.getTime() ?? null) === (b?.getTime() ?? null);

export async function brandDateZone(db: Db, scope: { workspaceId: string; brandId: string }, clientZone?: string | null) {
  const brand = await db.brandProfile.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { timeZone: true } });
  return dateZone(brand?.timeZone, clientZone);
}

/**
 * Records one date change. `approverId`: the person whose approval holds now (the caller knows it, or null); they get a
 * POST_DATE notice when `notify` and someone else made the change. Callers decide `notify`: setPostDate on an approved
 * or scheduled post; scheduling and Post by hand only for a future date (Publish now and "I posted it" never do, review
 * M4); creating a post never. `dedupe`: the notice's idempotency (a retried request notifies once); defaults to the row.
 */
export async function recordDateChange(db: Db, input: {
  workspaceId: string;
  brandId: string;
  userId: string | null;
  item: { id: string; title: string; status: string };
  from: Date | null;
  to: Date | null;
  op?: "set" | "clear" | "move";
  source?: PostDateSource;
  timeZone?: string;
  requestId?: string;
  warnings?: PostDateWarning[];
  attemptId?: string;
  version?: number | null;
  approverId?: string | null;
  notify?: boolean;
  dedupe?: string;
}) {
  const op = input.op ?? (input.to ? "set" : "clear");
  const timeZone = input.timeZone ?? (await brandDateZone(db, input));
  const row = await db.auditEvent.create({
    data: {
      workspaceId: input.workspaceId, brandId: input.brandId, actorUserId: input.userId, action: `content.date.${op}`, entityType: "ContentItem", entityId: input.item.id,
      metadata: {
        from: input.from?.toISOString() ?? null, to: input.to?.toISOString() ?? null, timeZone, status: input.item.status,
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ...(input.warnings ? { warnings: input.warnings } : {}),
        ...(input.source ? { source: input.source } : {}),
        ...(input.attemptId ? { attemptId: input.attemptId } : {}),
      },
    },
  });
  if (input.notify && input.approverId && input.approverId !== input.userId) {
    await db.notification.createMany({
      data: [{
        userId: input.approverId, workspaceId: input.workspaceId, brandId: input.brandId, kind: "POST_DATE", actorId: input.userId,
        data: { itemId: input.item.id, title: input.item.title, op, from: input.from?.toISOString() ?? null, to: input.to?.toISOString() ?? null, timeZone, version: input.version ?? null, ...(input.source ? { source: input.source } : {}) },
        dedupeKey: `POST_DATE:${input.approverId}:${input.item.id}:${input.dedupe ?? input.requestId ?? row.id}`,
      }],
      skipDuplicates: true,
    });
  }
  return { op, timeZone };
}
