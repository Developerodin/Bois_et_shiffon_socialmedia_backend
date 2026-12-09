import { randomUUID } from "node:crypto";
import type { AdPlatform, DataSource } from "@prisma/client";
import type { AdSettings } from "./ad-sync";
import { prisma } from "@/server/db/prisma";
import type { CampaignRead, CampaignsRead } from "./ad-window";

/**
 * AdCampaign: each ad account's campaigns with their status and budget, read in the daily or manual sync's afterRun
 * hook (never in a backfill window) and overwritten in place.
 *
 * Rules:
 * - Tried at most once per READ_EVERY_MS per account (Sync now presses don't re-read): the attempt time is kept in the
 *   source's settings (`campaignsTriedAt`) before the read, so empty, all-removed, stopped and failed reads count too.
 * - A failed or partial read writes nothing and keeps the old rows; it never touches the days' outcome
 *   (syncedThrough, lastResult, alerts). It is only logged.
 * - A complete read upserts every campaign it returned and marks REMOVED those of this account (brandId, platform,
 *   accountId) it no longer returned. They are never deleted: AdDay rows point at them. This differs from
 *   replaceAdDays (sources.ts / ad-sync.ts), where a row the provider dropped for a day is gone.
 */
export const READ_EVERY_MS = 6 * 60 * 60_000;

type Source = Pick<DataSource, "workspaceId" | "brandId" | "externalId">;

/**
 * Writes one complete campaign read in one transaction: one INSERT … ON CONFLICT over all rows, then one UPDATE
 * marking the account's missing campaigns REMOVED. Returns the rows upserted.
 * Ceiling: one statement per account, fine at hundreds to a few thousand campaigns (the reader's cap). The REMOVED
 * step binds one parameter per campaign id, so past about 32,700 campaigns in one read the transaction fails and
 * nothing is written (Google allows 10,000 an account; Meta's reader stops on time first). Upgrade: one array
 * parameter, `NOT ("campaignId" = ANY(…))`.
 */
export async function writeCampaigns(source: Source, platform: AdPlatform, campaigns: CampaignRead[], now = new Date()) {
  const rows = [...new Map(campaigns.map((c) => [c.campaignId, c])).values()];
  const col = <T>(f: (c: CampaignRead) => T) => rows.map(f);
  const [upserted] = await prisma.$transaction([
    prisma.$executeRaw`
      INSERT INTO "AdCampaign" (id, "workspaceId", "brandId", platform, "accountId", "campaignId", name, status,
        "platformStatus", "deliveryStatus", objective, budget, "budgetPeriod", "budgetShared", "startAt", "endAt", "readAt")
      SELECT u.id, ${source.workspaceId}, ${source.brandId}, ${platform}::"AdPlatform", ${source.externalId}, u.cid, u.name,
        u.status::"AdCampaignStatus", u.ps, u.ds, u.obj, u.budget, u.period::"AdBudgetPeriod", u.shared, u.start_at, u.end_at, ${now.toISOString()}::timestamp(3)
      FROM unnest(
        ${rows.map(() => randomUUID())}::text[], ${col((c) => c.campaignId)}::text[], ${col((c) => c.name.slice(0, 500))}::text[],
        ${col((c) => c.status)}::text[], ${col((c) => c.platformStatus)}::text[], ${col((c) => c.deliveryStatus)}::text[],
        ${col((c) => c.objective)}::text[], ${col((c) => c.budget)}::text[]::numeric[], ${col((c) => c.budgetPeriod)}::text[],
        ${col((c) => c.budgetShared)}::boolean[], ${col((c) => c.startAt?.toISOString() ?? null)}::text[]::timestamp(3)[],
        ${col((c) => c.endAt?.toISOString() ?? null)}::text[]::timestamp(3)[]
      ) AS u(id, cid, name, status, ps, ds, obj, budget, period, shared, start_at, end_at)
      ON CONFLICT ("brandId", platform, "accountId", "campaignId") DO UPDATE SET
        name = EXCLUDED.name, status = EXCLUDED.status, "platformStatus" = EXCLUDED."platformStatus",
        "deliveryStatus" = EXCLUDED."deliveryStatus", objective = EXCLUDED.objective, budget = EXCLUDED.budget,
        "budgetPeriod" = EXCLUDED."budgetPeriod", "budgetShared" = EXCLUDED."budgetShared", "startAt" = EXCLUDED."startAt",
        "endAt" = EXCLUDED."endAt", "readAt" = EXCLUDED."readAt"
      WHERE "AdCampaign"."workspaceId" = EXCLUDED."workspaceId"`,
    prisma.adCampaign.updateMany({
      where: {
        workspaceId: source.workspaceId,
        brandId: source.brandId,
        platform,
        accountId: source.externalId,
        campaignId: { notIn: rows.map((c) => c.campaignId) },
        status: { not: "REMOVED" },
      },
      data: { status: "REMOVED", readAt: now },
    }),
  ]);
  return upserted;
}

/**
 * The afterRun step: reads the account's campaigns unless they are fresh, and writes a complete read. Never throws
 * (a failure is logged), so the caller's next step (the alerts job) always runs.
 */
export async function refreshCampaigns(source: Source & Pick<DataSource, "id" | "settings">, platform: AdPlatform, read: () => Promise<CampaignsRead>, now = new Date()) {
  try {
    const tried = Date.parse((source.settings as AdSettings | null)?.campaignsTriedAt ?? "");
    if (now.getTime() - tried < READ_EVERY_MS) return;
    // One jsonb merge: the sync's own settings keys are left alone (recordSync merges the same way). Only while the
    // source is still this account: one switched meanwhile keeps its fresh settings, so its first read isn't put off.
    await prisma.$executeRaw`
      UPDATE "DataSource" SET "settings" = COALESCE("settings", '{}'::jsonb) || ${JSON.stringify({ campaignsTriedAt: now.toISOString() })}::jsonb
      WHERE id = ${source.id} AND "workspaceId" = ${source.workspaceId} AND "brandId" = ${source.brandId} AND "externalId" = ${source.externalId}`;
    const got = await read();
    if (!got.campaigns) {
      console.warn("[ads] campaign read stopped", platform, source.brandId, source.id, got.stoppedReason ?? null);
      return;
    }
    await writeCampaigns(source, platform, got.campaigns);
  } catch (error) {
    console.warn("[ads] campaign read failed", platform, source.brandId, source.id, error instanceof Error ? error.message : error);
  }
}

/** Key of a campaign across accounts and platforms. */
export const campaignKey = (c: { platform: string; accountId: string; campaignId: string }) => `${c.platform}|${c.accountId}|${c.campaignId}`;

/**
 * The read names of these accounts' campaigns, by campaignKey: the one source for a campaign's name where it was read
 * (AdDay.campaignName is the fallback for campaigns not read yet). Raw platform text: callers clean it to show it.
 */
export async function campaignNames(scope: { workspaceId: string; brandId: string }, accounts: { platform: AdPlatform; accountId: string }[]) {
  const out = new Map<string, string>();
  const unique = [...new Map(accounts.map((a) => [`${a.platform}|${a.accountId}`, { platform: a.platform, accountId: a.accountId }])).values()];
  if (!unique.length) return out;
  const rows = await prisma.adCampaign.findMany({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, platform: { in: [...new Set(unique.map((a) => a.platform))] }, OR: unique },
    select: { platform: true, accountId: true, campaignId: true, name: true },
  });
  for (const r of rows) out.set(campaignKey(r), r.name);
  return out;
}
