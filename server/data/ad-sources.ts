import type { DataSourceKind, Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { enqueueAdsBackfill, type AdSettings } from "./ad-sync";
import { DATA_SYNC_JOB } from "./sources";

type Scope = { workspaceId: string; brandId: string };

/** Drops the sources' queued backfill windows (a running one finishes; its source is then OFF or restarted). */
const dropPendingBackfill = (tx: Prisma.TransactionClient, id: string) =>
  tx.job.deleteMany({ where: { type: DATA_SYNC_JOB, status: "PENDING", idempotencyKey: { startsWith: `data:${id}:backfill:` } } });

/**
 * Saves the ad account a brand's ads of one kind come from (one per brand and kind: its other sources of the kind go
 * OFF, rows kept, their queued backfill windows dropped), and queues its first backfill window after the commit. The same account with the same connection,
 * currency, zone and manager while it's on changes nothing (a double press queues no second chain). Otherwise it
 * switches back on and re-reads the whole backfill: syncedThrough starts over, the old chain's queued windows are
 * dropped in the same transaction (so they can't advance syncedThrough past the new chain), and the backfill key
 * carries the new updatedAt. `settings` must hold the backfill plan. Returns the source's id.
 */
export async function saveAdSource(
  scope: Scope,
  input: { kind: Extract<DataSourceKind, "META_ADS" | "GOOGLE_ADS">; externalId: string; connectionId: string; label: string; settings: AdSettings },
) {
  const where = { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: input.kind };
  const label = input.label.slice(0, 200);
  const { source, restarted } = await prisma.$transaction(async (tx) => {
    const on = { ...where, externalId: { not: input.externalId }, status: { not: "OFF" as const } };
    const others = await tx.dataSource.findMany({ where: on, select: { id: true } });
    await tx.dataSource.updateMany({ where: on, data: { status: "OFF" } });
    for (const o of others) await dropPendingBackfill(tx, o.id);
    const existing = await tx.dataSource.findFirst({ where: { ...where, externalId: input.externalId } });
    const held = (existing?.settings ?? {}) as AdSettings;
    if (existing && existing.status !== "OFF" && existing.connectionId === input.connectionId && held.currency === input.settings.currency
      && held.reportsIn === input.settings.reportsIn && held.loginCustomerId === input.settings.loginCustomerId) {
      return { source: existing, restarted: false };
    }
    if (existing) await dropPendingBackfill(tx, existing.id);
    const source = await tx.dataSource.upsert({
      where: { brandId_kind_externalId: { brandId: scope.brandId, kind: input.kind, externalId: input.externalId } },
      create: { ...where, externalId: input.externalId, connectionId: input.connectionId, label, settings: input.settings },
      update: { connectionId: input.connectionId, label, settings: input.settings, status: "ACTIVE", syncedThrough: null },
    });
    return { source, restarted: true };
  });
  if (restarted) await enqueueAdsBackfill(source);
  return source.id;
}
