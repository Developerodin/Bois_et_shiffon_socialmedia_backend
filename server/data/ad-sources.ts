import type { DataSource, DataSourceKind } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { enqueueAdsBackfill, type AdSettings } from "./ad-sync";
import { addDays, dayOf, switchSource, type HistoryStamp } from "./sources";

type Scope = { workspaceId: string; brandId: string; userId: string };

/**
 * Saves the ad account a brand's ads of one kind come from (one per brand and kind: its other sources of the kind go
 * OFF, rows kept, their queued backfill windows dropped), and queues its first backfill window after the commit. The same account with the same connection,
 * currency, zone and manager while it's on changes nothing (a double press queues no second chain). Otherwise it
 * switches back on and re-reads the whole backfill: syncedThrough starts over, the old chain's queued windows are
 * dropped in the same transaction (so they can't advance syncedThrough past the new chain), and the backfill key
 * carries the new updatedAt. How far back the days go (settings.history) is kept when the new backfill
 * joins up with them, or is the same one started over; for a new account, with days missing in between, or in another currency or zone, they count from
 * the new backfill on, and older ones are read again (Google: never). `settings` must hold the backfill plan. A change is audited with the account before it, in the
 * same transaction. Returns the source's id.
 */
export async function saveAdSource(
  scope: Scope,
  input: { kind: Extract<DataSourceKind, "META_ADS" | "GOOGLE_ADS">; externalId: string; connectionId: string; label: string; settings: AdSettings },
) {
  const where = { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: input.kind };
  const label = input.label.slice(0, 200);
  const { source, restarted } = await prisma.$transaction(async (tx) => {
    const same = (s: DataSource) => {
      const held = (s.settings ?? {}) as AdSettings;
      return s.status !== "OFF" && s.connectionId === input.connectionId && held.currency === input.settings.currency
        && held.reportsIn === input.settings.reportsIn && held.loginCustomerId === input.settings.loginCustomerId;
    };
    const { source, changed, others, existing } = await switchSource(tx, where, input.externalId, same, (existing) => {
      const held = (existing?.settings ?? {}) as AdSettings;
      const start = input.settings.backfill?.start;
      const joined = held.currency === input.settings.currency && held.reportsIn === input.settings.reportsIn
        && !!start && !!existing && (existing.syncedThrough ? dayOf(existing.syncedThrough) >= addDays(start, -1) : held.backfill?.start === start);
      const history: HistoryStamp | undefined = joined ? held.history : start ? { through: start } : undefined;
      return { connectionId: input.connectionId, label, settings: { ...input.settings, ...(history && { history }) } };
    });
    if (!changed) return { source, restarted: false };
    const before = others[0] ?? (existing && existing.status !== "OFF" ? existing : null);
    await tx.auditEvent.create({
      data: {
        workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId,
        action: "analytics.ad_account.chosen", entityType: "IntegrationConnection", entityId: input.connectionId,
        metadata: { kind: input.kind, accountId: input.externalId, name: label, previous: before && { accountId: before.externalId, name: before.label } },
      },
    });
    return { source, restarted: true };
  });
  if (restarted) await enqueueAdsBackfill(source);
  return source.id;
}
