import type { AdPlatform, DataSource, Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { markReconnect } from "@/server/services/connections";
import { reportFault } from "@/server/services/our-faults";
import { KnownFailure, loginProblem } from "@/server/services/reconnect-needed";
import type { AdDayResult, AdWindow } from "./ad-window";
import { addDays, backfillPlan, dailyWindow, enqueueBackfill, stopReason, zoneToday, type BackfillPlan, type DayWindow, type HistoryStamp, type SyncContext, type SyncRunner } from "./sources";

/**
 * The ad-platform sync, shared by META_ADS (meta-ads-sync.ts) and GOOGLE_ADS (google-ads-sync.ts). Each platform
 * gives a `read` that returns one AdWindow; adSyncRunner does the rest:
 *
 * - Daily (and Sync now) re-reads the last `attributionDays` account days: the platform keeps attributing purchases
 *   to a day for that long (Meta 7, Google 30). Backfill walks BACKFILL_DAYS in windows, oldest first (sources.ts
 *   chains them).
 * - Writes: the client returns only days it read in full. Each run of consecutive days (at most `chunkDays`) is one
 *   transaction: delete `WHERE brandId, platform, accountId AND day BETWEEN first AND last`, then insert. A campaign
 *   the platform stopped reporting for a day is gone; a repeated or overlapping run writes the same rows. Meta also
 *   writes the funnel columns and replaces the chunk's AdSetDay rows in the same transaction (decided by platform,
 *   not by list length: an empty list still deletes); Google writes a null funnel and never touches AdSetDay.
 * - Stops: "reconnect" marks the connection for reconnect and stops retries; a disabled account or a missing
 *   permission is "permission" (the fixed text: lastResult.error only holds DATA_SYNC_ERRORS strings), written
 *   nothing; rate limits and the time cap keep what was read and return a partial window.
 * - The account's currency or zone changing at the platform (or not matching what was chosen) writes nothing and
 *   throws (retried, then failed): rows of one account must stay in one currency and one zone. Choosing the account
 *   again picks up the new ones.
 */

/** Twice the longest view (90 days), so it has a previous period from day one. */
export const BACKFILL_DAYS = 180;

/**
 * An ad source's settings. `reportsIn`: the account's zone (the same key Search Console writes). `loginCustomerId`:
 * Google only, the manager the account is reached through (absent when the login is a user of the account itself).
 */
export type AdSettings = {
  currency?: string; reportsIn?: string; loginCustomerId?: string; backfill?: BackfillPlan; campaignsTriedAt?: string;
  /** Google: the products read's last attempt (throttle only) and last complete read (google-ads-products.ts). */
  productsTriedAt?: string; productsReadAt?: string;
  /** How far back every day is read (history.ts). Google: only the new plan's start, when chosen (ad-sources.ts). */
  history?: HistoryStamp;
};
export const adSettingsOf = (s: Pick<DataSource, "settings">) => (s.settings ?? {}) as AdSettings;

/** Groups of consecutive days of at most `size` (each a range the client read in full). */
export function chunks(days: AdDayResult[], size: number): AdDayResult[][] {
  const out: AdDayResult[][] = [];
  for (const d of [...days].sort((a, b) => a.day.localeCompare(b.day))) {
    const last = out.at(-1);
    if (last && last.length < size && addDays(last[last.length - 1].day, 1) === d.day) last.push(d);
    else out.push([d]);
  }
  return out;
}

/**
 * Replaces one chunk's days for this account and platform in one transaction (AdDay, and for Meta AdSetDay too).
 * Workspace, brand and account come from the source row only, never from the platform's answer. Returns the AdDay
 * rows written. `keepMissing` (the history read): a campaign with no row in the chunk keeps the ones held of it.
 */
export async function replaceAdDays(source: Pick<DataSource, "workspaceId" | "brandId" | "externalId">, platform: AdPlatform, currency: string, chunk: AdDayResult[], opts: { keepMissing?: boolean } = {}) {
  const from = new Date(`${chunk[0].day}T00:00:00Z`);
  const to = new Date(`${chunk[chunk.length - 1].day}T00:00:00Z`);
  const rows: Prisma.AdDayCreateManyInput[] = chunk.flatMap((d) =>
    d.campaigns.map((c) => ({
      workspaceId: source.workspaceId,
      brandId: source.brandId,
      platform,
      accountId: source.externalId,
      campaignId: c.campaignId,
      campaignName: c.name.slice(0, 500),
      day: new Date(`${d.day}T00:00:00Z`),
      currency,
      spend: c.spend,
      impressions: c.impressions,
      clicks: c.clicks,
      purchases: c.purchases,
      purchaseValue: c.purchaseValue,
      // Meta's funnel (0 when the read had none); null means "not read", which Google always is.
      addsToCart: platform === "META" ? (c.addsToCart ?? 0) : null,
      paymentInfo: platform === "META" ? (c.paymentInfo ?? 0) : null,
    })),
  );
  const scope = { workspaceId: source.workspaceId, brandId: source.brandId, accountId: source.externalId, day: { gte: from, lte: to }, ...(opts.keepMissing && { campaignId: { in: [...new Set(rows.map((r) => r.campaignId))] } }) };
  const adSets: Prisma.AdSetDayCreateManyInput[] = platform === "META"
    ? chunk.flatMap((d) => (d.adSets ?? []).map((a) => ({
        workspaceId: source.workspaceId,
        brandId: source.brandId,
        accountId: source.externalId,
        campaignId: a.campaignId,
        adSetId: a.adSetId,
        adSetName: a.name.slice(0, 500),
        day: new Date(`${d.day}T00:00:00Z`),
        currency,
        spend: a.spend,
        impressions: a.impressions,
        clicks: a.clicks,
        purchases: a.purchases,
        purchaseValue: a.purchaseValue,
      })))
    : [];
  await prisma.$transaction([
    prisma.adDay.deleteMany({ where: { ...scope, platform } }),
    // Two chains writing one window insert the same rows; the later one skips them rather than hitting the unique key.
    prisma.adDay.createMany({ data: rows, skipDuplicates: true }),
    ...(platform === "META" ? [prisma.adSetDay.deleteMany({ where: scope }), prisma.adSetDay.createMany({ data: adSets, skipDuplicates: true })] : []),
  ]);
  return rows.length;
}

/**
 * One platform's sync runner. `read` fetches exactly the given window (it gets the token itself, through
 * accessToken(connection)); `label` names the platform in logs and errors ("Meta", "Google Ads").
 */
export function adSyncRunner(opts: {
  platform: AdPlatform;
  attributionDays: number;
  chunkDays: number;
  label: string;
  read: (ctx: SyncContext, settings: AdSettings, window: DayWindow) => Promise<AdWindow>;
}): SyncRunner {
  return async (ctx) => {
    const { source, connection } = ctx;
    if (!connection) throw new Error(`${source.kind} source without a connection`);
    const settings = adSettingsOf(source);
    const zone = settings.reportsIn ?? "UTC";
    const window = ctx.window ?? dailyWindow(zoneToday(zone), opts.attributionDays);

    const read = await opts.read(ctx, settings, window); // ReconnectNeeded when expired: not retried

    // Ours, and Google charges every try: returned, so neither the job nor a history window asks again today. Meta's
    // refusal of our app keeps the reason it always had.
    if (read.fault) {
      await reportFault(read.fault);
      return { count: 0, complete: false, reason: opts.platform === "META" && read.stoppedReason === "permission" ? "permission" : "failed", cause: "ours" };
    }
    // Google's has no token here (accessToken already marked the login it refused to renew): marked again only while the
    // credentials this run started with are still stored, so one reconnected meanwhile is left alone.
    if (read.stoppedReason === "reconnect") await markReconnect(connection.id, read.refusal ?? loginProblem(connection.provider), connection.encryptedCredentials ?? undefined, read.refusedToken);
    if (read.disabled) console.warn(`[ads] ${opts.label} ad account disabled`, source.brandId, source.id);
    if ((read.currency && settings.currency && read.currency !== settings.currency) || (read.timeZone && settings.reportsIn && read.timeZone !== settings.reportsIn)) {
      throw new KnownFailure(`ad account currency or time zone changed at ${opts.label}`, "ad-account-changed");
    }
    const reason = stopReason(read.stoppedReason, read.problem); // throws for reconnect and failed: nothing written

    let count = 0;
    // A permission stop (disabled account, access gone) writes nothing; rate limits and the time cap keep what was read.
    if (read.currency && read.stoppedReason !== "permission") {
      for (const chunk of chunks(read.days, opts.chunkDays)) count += await replaceAdDays(source, opts.platform, read.currency, chunk);
    }
    return { count, complete: !read.stoppedReason, reason, ...(read.problem && { cause: read.problem }), ...(ctx.window ? {} : { window }), ...(read.busy ? { busy: true as const } : {}) };
  };
}

/** The account's backfill: BACKFILL_DAYS up to yesterday in its zone, `windowDays` a window (saved as settings.backfill). */
export const adsBackfillPlan = (zone: string, windowDays: number, now = new Date()) => backfillPlan(zoneToday(zone, now), BACKFILL_DAYS, windowDays);

/**
 * Queues the account's first backfill window from its saved plan; the job chains the rest. Keyed by the source's
 * updatedAt, so choosing the account again re-runs it.
 */
export function enqueueAdsBackfill(source: Pick<DataSource, "id" | "workspaceId" | "brandId" | "kind" | "updatedAt" | "settings" | "syncedThrough">) {
  const plan = adSettingsOf(source).backfill;
  return plan ? enqueueBackfill(source, plan) : null;
}
