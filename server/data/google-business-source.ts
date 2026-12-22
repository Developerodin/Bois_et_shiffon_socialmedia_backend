import type { DataSource, Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { businessConnection } from "@/server/google/business";
import { resetReplySettings } from "@/server/google/review-reply-settings";
import { businessSyncEnabled } from "@/server/integrations/google-business-api";
import { enqueueSourceSync, switchSource } from "./sources";

/**
 * A brand's GOOGLE_BUSINESS data source: one live source, for the location screens use (businessConnection, the oldest
 * ACTIVE connection). No side effects on import: services/connections.ts and login-choice.ts import it, and the runner
 * (google-business-sync.ts) registers from server/jobs/runner.ts.
 *
 * - ensureBusinessSource (switch on only): makes that location the live source; any other goes OFF with its rows.
 * - turnOffBusinessSource (whatever the switch): OFF, `copySyncedAt` unset, and the location's review copy, stored
 *   numbers and reply rows deleted, in the caller's transaction. So a disconnect or another location never leaves
 *   Google content. The brand's reply settings go OFF with consent and `since` cleared (choice 23a).
 */

/** AnalyticsDay.source of a location's stored daily numbers (accountId = the location's externalId). */
export const BUSINESS_DAYS_SOURCE = "business-profile";

type Scope = { workspaceId: string; brandId: string };

/** Turns a source OFF and deletes what it copied. Safe to run twice. */
export async function turnOffBusinessSource(tx: Prisma.TransactionClient, source: Pick<DataSource, "id" | "workspaceId" | "brandId" | "externalId">) {
  await tx.$executeRaw`
    UPDATE "DataSource" SET status = 'OFF', settings = COALESCE(settings, '{}'::jsonb) - 'copySyncedAt', "updatedAt" = now()
    WHERE id = ${source.id} AND "workspaceId" = ${source.workspaceId} AND "brandId" = ${source.brandId}`;
  await tx.googleReview.deleteMany({ where: { workspaceId: source.workspaceId, brandId: source.brandId, locationId: source.externalId } });
  await tx.analyticsDay.deleteMany({ where: { workspaceId: source.workspaceId, brandId: source.brandId, source: BUSINESS_DAYS_SOURCE, accountId: source.externalId } });
  // Settings before rows: the draft job's save locks them in that order (review-drafts.ts), so the two never deadlock.
  await resetReplySettings(tx, source);
  await tx.reviewReply.deleteMany({ where: { workspaceId: source.workspaceId, brandId: source.brandId, locationId: source.externalId } });
}

/**
 * Makes the brand's oldest ACTIVE Business Profile connection its one live source (switchSource): the same connection
 * while on writes nothing; otherwise it is created or revived with empty settings (so `copySyncedAt` starts over and the
 * first walk seeds the bell), and every other live source of the kind goes OFF with its rows, in one transaction.
 * Audited when it changed. Nothing while the switch is off or the brand has no ACTIVE connection.
 */
export async function ensureBusinessSource(scope: Scope, actorUserId: string | null = null) {
  if (!businessSyncEnabled()) return null;
  const conn = await businessConnection(scope);
  if (!conn) return null;
  const where = { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "GOOGLE_BUSINESS" as const };
  return prisma.$transaction(async (tx) => {
    const isSame = (s: DataSource) => s.status !== "OFF" && s.connectionId === conn.id;
    const { source, changed, others } = await switchSource(tx, where, conn.externalAccountId, isSame, () => ({ connectionId: conn.id, label: conn.displayName, settings: {} }));
    for (const o of others) await turnOffBusinessSource(tx, o);
    if (changed) {
      await tx.auditEvent.create({
        data: {
          workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId,
          action: "google.business.sync_started", entityType: "IntegrationConnection", entityId: conn.id,
          metadata: { previous: others[0]?.externalId ?? null },
        },
      });
    }
    return { source, changed };
  });
}

/**
 * After a login saved a Business Profile connection: the source, and one run at once when it is new or restarted. Never
 * fails the login (the connection is saved already): an error is logged and the next daily sweep makes the source.
 */
export async function startBusinessSync(scope: Scope, actorUserId: string) {
  try {
    const made = await ensureBusinessSource(scope, actorUserId);
    if (made?.changed) await enqueueSourceSync(made.source, "manual", { key: `data:${made.source.id}:turn-on:${made.source.updatedAt.getTime()}` });
  } catch (e) {
    console.error("[google-business] source not started; the daily sweep tries again", scope.brandId, (e as Error)?.name ?? null, (e as { code?: string })?.code ?? null);
  }
}

/**
 * Daily sweep step "business sources", before "data": each brand with an ACTIVE Business Profile connection gets its
 * source (a phone-app connect, a reconnect, a location whose oldest connection failed). Queues nothing: the "data" step
 * runs it in the spread.
 * ponytail: one transaction per brand with a connection; at thousands of brands, skip the brands whose source already
 * matches in one query first.
 */
export async function ensureBusinessSources() {
  if (!businessSyncEnabled()) return 0;
  const brands = await prisma.integrationConnection.findMany({
    where: { provider: "GOOGLE_BUSINESS", status: "ACTIVE", brand: { status: "ACTIVE" } },
    distinct: ["brandId"],
    select: { workspaceId: true, brandId: true },
  });
  for (const b of brands) await ensureBusinessSource(b);
  return brands.length;
}

/**
 * disconnectIn's step (whatever the switch): the brand's live sources on this connection go OFF with their rows. A
 * Business Profile connection also takes its location's reply rows and the brand's reply settings (OFF, consent and
 * `since` cleared) with it, even when no source was made (the sync switch off).
 */
export async function disconnectBusinessSources(tx: Prisma.TransactionClient, input: Scope & { connectionId: string }) {
  const sources = await tx.dataSource.findMany({
    where: { workspaceId: input.workspaceId, brandId: input.brandId, kind: "GOOGLE_BUSINESS", connectionId: input.connectionId, status: { not: "OFF" } },
    select: { id: true, workspaceId: true, brandId: true, externalId: true },
  });
  for (const s of sources) await turnOffBusinessSource(tx, s);
  const conn = await tx.integrationConnection.findFirst({ where: { id: input.connectionId, workspaceId: input.workspaceId, brandId: input.brandId, provider: "GOOGLE_BUSINESS" }, select: { externalAccountId: true } });
  if (conn) {
    await resetReplySettings(tx, input);
    await tx.reviewReply.deleteMany({ where: { workspaceId: input.workspaceId, brandId: input.brandId, locationId: conn.externalAccountId } });
  }
}
