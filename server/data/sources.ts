import type { SyncStop } from "./sync-stop";
import type { HistoryStep } from "./history";
import type { DataSource, IntegrationConnection, Prisma } from "@prisma/client";
import { z } from "zod";
import type { AdsCampaignRef } from "./ads-read";
import { type AccountProblemId, AD_BUDGET_PLATFORMS, AD_ID, AD_PLATFORM_OF, AD_SOURCE_KINDS, DATA_SOURCE_KINDS, DATA_SYNC_ERRORS, parseRange, problemText, READ_KEY, REPORT_CURRENCY, SYNC_PROVIDER, type AdBudgetPlatform, type DateRange, type DataSourceDto, type DataSourceKind, type DataSyncReason, type DataSyncResult } from "@/shared";
import { prisma } from "@/server/db/prisma";
import { problemResponse } from "@/server/api/http-error";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { enqueueJob, type Lease } from "@/server/jobs/queue";
import { sourceSynced } from "@/server/notifications/problems";
import { reportFault } from "@/server/services/our-faults";
import { CredentialsUnavailable, KnownFailure, problemOf, ReconnectNeeded } from "@/server/services/reconnect-needed";
import { markedCause } from "@/server/services/stored-credentials";
import { brandZone } from "@/server/brand-zone";
import { googleAdsEnabled } from "@/server/integrations/google-ads-api";
import { businessSyncEnabled } from "@/server/integrations/google-business-api";

/** Kinds behind their own switch: Google Ads only while GOOGLE_ADS_ENABLED is on. The sweep and Sync now skip them. */
/** Ad kinds whose platform isn't shown (shownAdKinds), and Business Profile while GOOGLE_BUSINESS_SYNC_ENABLED is off: not synced, listed or offered Sync now. */
const switchedOffKinds = (): DataSourceKind[] => [...AD_SOURCE_KINDS.filter((k) => !shownAdKinds().includes(k)), ...(businessSyncEnabled() ? [] : ["GOOGLE_BUSINESS" as const])];

/**
 * Data sources (docs/superpowers/plans/2026-11-23-phase-2-data.md, "Sync rules"). One job type, `data.sync`, fills a
 * source's daily rows; screens read only our tables. This module owns the job, its sweep, Sync now and the sync state
 * (`DataSource.lastResult`); each kind's client registers its runner with `registerSync` and only fetches and writes.
 *
 * How a kind plugs in (server/data/<kind>.ts, imported once from server/jobs/runner.ts so it registers):
 *
 *   registerSync("SEARCH_CONSOLE", async (ctx) => {
 *     const { from, to } = ctx.window ?? dailyWindow(zoneToday("America/Los_Angeles"));
 *     const days = await fetchAll(ctx, from, to);       // buffer the whole window; ctx.signal is the deadline
 *     if (!days.complete) return { count: 0, reason: "partial" };    // nothing written, syncedThrough kept
 *     await prisma.$transaction((tx) => replaceDays(tx, ctx.source, days.rows));
 *     return { count: days.rows.length, complete: true };
 *   });
 *
 * replaceDays pattern (each kind writes its own table, so there is no shared helper): for every day the window read in
 * full, inside one transaction, `deleteMany({ where: { brandId, <source key>, day } })` then `createMany` that day's
 * rows. A repeated or overlapping job (daily + Sync now + backfill) then writes the same rows, so there is no lock; a
 * row the provider dropped for a day is gone. Never write a day some page of which failed.
 *
 * Errors: throw ReconnectNeeded for a refused token (status ERROR, not retried), anything else to retry (maxAttempts 3).
 * A missing permission, a provider rate limit or a stop mid-window is not thrown: return reason "permission",
 * "rate_limited" or "partial". Provider text may go to the log (never URLs: tokens ride in query strings), never into
 * `lastResult` (StoredSyncResult), whose `error` only holds DATA_SYNC_ERRORS and ACCOUNT_PROBLEMS strings; beside it are counts, times and
 * a running job's `runningSince` stamp.
 */
export const DATA_SYNC_JOB = "data.sync";
/** The quiet read of a source's older days (history.ts): its own type, so nothing here takes it for a sync. */
export const DATA_HISTORY_JOB = "data.history";
/** Every key of a source's history jobs starts with this. */
export const historyPrefix = (sourceId: string) => `data:${sourceId}:history:`;
/**
 * `DataSource.lastResult` as stored: the shared result plus `runningSince`, stamped when a run starts and dropped when
 * recordSync replaces the whole value. Server-only: the screens get it as `sync.since`. A source's first run stamps a
 * NULL lastResult, so the row can hold `runningSince` alone, with no `at`.
 */
type StoredSyncResult = DataSyncResult & { runningSince?: string };
/** Follow-up runs in a row after cursor runs that stopped partway, and the wait before each. */
export const FOLLOW_UPS = 5;
const FOLLOW_UP_MS = 60_000;

/**
 * A client's stop as the job's outcome: reconnect throws ReconnectNeeded (not retried), failed throws (retried);
 * the rest are returned. capped and rate_limited still write what was read. `problem`: the known cause, carried by what
 * is thrown; with a returned reason the caller returns it as the outcome's `cause`.
 */
export function stopReason(stop: SyncStop | undefined, problem?: AccountProblemId): SyncOutcome["reason"] {
  switch (stop) {
    case undefined: return null;
    case "reconnect": throw new ReconnectNeeded("reconnect", problem);
    case "failed": throw problem ? new KnownFailure("data source sync failed", problem) : new Error("data source sync failed");
    case "permission": case "missing_scope": return "permission";
    case "rate_limited": return "rate_limited";
    case "capped": return "partial";
  }
}

export type SyncMode = "daily" | "manual" | "backfill";
/** Inclusive provider days, "YYYY-MM-DD". */
export type DayWindow = { from: string; to: string };

export type SyncContext = {
  source: DataSource;
  /** The source's connection, same brand (null for POST_METRICS). Tokens only through accessToken(connection). */
  connection: IntegrationConnection | null;
  mode: SyncMode;
  /** Backfill only: the window to read. Daily and manual runs pick their own (dailyWindow). */
  window?: DayWindow;
  lease: Lease;
  /** The run's deadline (DEADLINE_MS); pass it to every fetch. */
  signal: AbortSignal;
};

export type SyncOutcome = {
  count: number;
  /** Every day of the window was read and written. A complete backfill window advances syncedThrough. */
  complete?: boolean;
  /** `failed` returned rather than thrown: the run isn't retried (a refusal that would only be charged again). */
  reason?: Extract<DataSyncReason, "partial" | "permission" | "rate_limited" | "failed"> | null;
  /** The known cause behind `reason` (shared/account-problems.ts): its sentence is shown instead of the reason's. A
   * "rate_limited" without one is stored as the provider being busy. */
  cause?: AccountProblemId;
  /** Daily and manual runs: the days read. A complete one moves syncedThrough on contiguously (never starts it). */
  window?: DayWindow;
  /** Shopify's updated_at high-water mark, saved as DataSource.cursor */
  cursor?: string;
  /**
   * Keys to set in, or remove from, DataSource.settings. recordSync merges them (one jsonb statement), so keys not
   * named here (reportsIn, backfill, currency) are never clobbered. A patch that sets `backfill` starts that plan:
   * runDataSync queues its first window after today's daily spread.
   */
  settings?: { set?: Record<string, unknown>; unset?: string[] };
  /**
   * The provider said this backfill can't go on for now (Shopify orders: AskCart's read_all_orders_pending): not a
   * failure. okAt and the status stay as they were, and nothing more is queued (no retry, no next window).
   */
  stopChain?: true;
  /** The provider reported high usage at the end of a complete run (ads): the afterRun hook skips extra reads. */
  busy?: true;
};
export type SyncRunner = (ctx: SyncContext) => Promise<SyncOutcome>;
/**
 * halveOnCap: a backfill window still stopped by the time cap after its retries is read again at half its length
 * (down to 1 day) instead of waiting for the sweep's daily restart. Opt-in (Shopify orders): other kinds keep today's
 * retries.
 * afterRun: called after a complete daily or manual run is recorded (never a backfill, partial, permission-stopped or
 * stopChain run, nor for a source that is OFF), with the syncedThrough the run left. Its error is logged, never
 * rethrown, so it neither fails nor retries the sync. META_ADS queues its alerts job here.
 * history: reads one window of the days before the backfill (history.ts); the sweep starts it once the backfill is complete.
 */
type SyncOptions = {
  halveOnCap?: boolean;
  afterRun?: (source: DataSource, outcome: SyncOutcome, syncedThrough: string | null) => Promise<void>;
  history?: HistoryStep;
};

const RUNNERS: Partial<Record<DataSourceKind, SyncRunner>> = {};
const OPTIONS: Partial<Record<DataSourceKind, SyncOptions>> = {};
export const registerSync = (kind: DataSourceKind, runner: SyncRunner, options: SyncOptions = {}) => {
  RUNNERS[kind] = runner;
  OPTIONS[kind] = options;
};

export const historyStepOf = (kind: DataSourceKind) => OPTIONS[kind]?.history;

export async function runSync(kind: DataSourceKind, ctx: SyncContext): Promise<SyncOutcome> {
  const runner = RUNNERS[kind];
  if (!runner) throw new Error(`no data sync registered for ${kind}`);
  return runner(ctx);
}

// ---- day helpers -------------------------------------------------------------------------------------------------

/** Today's date in UTC, "YYYY-MM-DD". */
export const utcToday = (now = new Date()) => now.toISOString().slice(0, 10);
/** Today's date in `zone`, "YYYY-MM-DD". */
export const zoneToday = (zone: string, now = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(now);
export const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** The days a daily run re-reads: today−back .. today−1 (the provider's late numbers settle within them). */
export const dailyWindow = (today: string, back = 3): DayWindow => ({ from: addDays(today, -back), to: addDays(today, -1) });
/** The next backfill window after `syncedThrough` (oldest first), `windowDays` long, or null once `end` is reached. */
export function nextBackfillWindow(syncedThrough: string | null, start: string, end: string, windowDays: number): DayWindow | null {
  const from = syncedThrough && syncedThrough >= start ? addDays(syncedThrough, 1) : start;
  if (from > end) return null;
  const to = addDays(from, windowDays - 1);
  return { from, to: to < end ? to : end };
}
/** syncedThrough moves only contiguously: a complete window that starts at most a day after it (or none held yet). */
export function advanceSyncedThrough(current: string | null, window: DayWindow, complete: boolean) {
  if (!complete) return current;
  if (current !== null && window.from > addDays(current, 1)) return current;
  return current !== null && current >= window.to ? current : window.to;
}
/** `?from&to` of a read route: real days, from ≤ to, at most `maxDays` long; else null (answer with badRange). */
export const parseDayRange = (params: URLSearchParams, maxDays: number) => parseRange(params.get("from"), params.get("to"), maxDays);
/** One campaign's ids from a query (platform, accountId, campaignId): all three, a known platform and the AD_ID shape, else null. */
export function campaignRefOf(q: URLSearchParams): AdsCampaignRef | null {
  const [platform, accountId, campaignId] = [q.get("platform"), q.get("accountId"), q.get("campaignId")];
  if (!AD_BUDGET_PLATFORMS.includes(platform as AdBudgetPlatform) || !accountId || !AD_ID.test(accountId) || !campaignId || !AD_ID.test(campaignId)) return null;
  return { platform: platform as AdBudgetPlatform, accountId, campaignId };
}

/** What a refused range is told (the routes' badRange and the chat's sales tools). */
export const badRangeDetail = (maxDays: number) => `from and to must be YYYY-MM-DD days, from not after to, at most ${maxDays} days.`;
/** The one answer to a range parseDayRange refused (or another bad query, with its own detail). */
export const badRange = (maxDays: number, detail = badRangeDetail(maxDays)) =>
  problemResponse({ type: "https://api.brandpilot/errors/invalid-range", title: "Invalid range", status: 422, detail });
/** The same date `months` months before (a day the month lacks runs into the next one). */
export function monthsBefore(day: string, months: number) {
  const d = dayDate(day);
  d.setUTCMonth(d.getUTCMonth() - months);
  return dayOf(d);
}
/** How many days `range` covers, both ends counted. */
export const rangeDays = (range: DateRange) => (Date.parse(range.to) - Date.parse(range.from)) / 86_400_000 + 1;
/** `range` ending on `through` when that is earlier (as asked when all of it is after it), so the period before is as long as the days there are. */
export const endingBy = (range: DateRange, through: string | null | undefined): DateRange => (through && through < range.to && through >= range.from ? { from: range.from, to: through } : range);
/** The same number of days right before `range`. */
export function previousRange(range: DateRange): DateRange {
  return { from: addDays(range.from, -rangeDays(range)), to: addDays(range.from, -1) };
}
/** A @db.Date value (UTC midnight) as "YYYY-MM-DD"; null stays null. The one helper for these columns. */
export function dayOf(d: Date): string;
export function dayOf(d: Date | null): string | null;
export function dayOf(d: Date | null) {
  return d ? d.toISOString().slice(0, 10) : null;
}
/** "YYYY-MM-DD" as the UTC-midnight Date a @db.Date column takes. */
export const dayDate = (day: string) => new Date(`${day}T00:00:00Z`);

// ---- jobs ---------------------------------------------------------------------------------------------------------

type SourceRef = Pick<DataSource, "id" | "workspaceId" | "brandId" | "kind" | "updatedAt">;
const PAYLOAD_DAY = /^\d{4}-\d{2}-\d{2}$/;
const Payload = z.object({
  dataSourceId: z.string(),
  workspaceId: z.string(),
  brandId: z.string(),
  kind: z.enum(DATA_SOURCE_KINDS),
  mode: z.enum(["daily", "manual", "backfill"]),
  from: z.string().optional(),
  to: z.string().optional(),
  /** Backfill: the last day the chain reads. */
  end: z.string().optional(),
  /** Backfill: retries of a window that stopped partway. */
  retry: z.number().int().optional(),
  /** Cursor kinds: follow-up runs queued in a row after runs that stopped partway (FOLLOW_UPS). */
  follow: z.number().int().optional(),
  /** The Meta history re-read's run id (meta-ads-reread.ts): a backfill window of at most 28 real days, from ≤ to ≤ end. */
  reread: z.string().regex(/^[a-z0-9]{8,32}$/).optional(),
}).superRefine((p, ctx) => {
  if (p.reread === undefined) return;
  const days = [p.from, p.to, p.end];
  const real = days.every((d) => typeof d === "string" && PAYLOAD_DAY.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d);
  if (p.mode !== "backfill" || !real || !(p.from! <= p.to! && p.to! <= p.end!) || rangeDays({ from: p.from!, to: p.to! }) > 28) {
    ctx.addIssue({ code: "custom", message: "a re-read is a backfill window of real days, from <= to <= end, at most 28 days" });
  }
});
type Payload = z.infer<typeof Payload>;

/** A run's deadline (ctx.signal aborts then). */
export const DEADLINE_MS = 240_000;
const WAIT_MS = 5 * 60_000;
const PARTIAL_RETRY_MS = 60 * 60_000;
const PARTIAL_RETRIES = 3;
const SPREAD_SECS = 120 * 60;

/**
 * The Meta history re-read (meta-ads-reread.ts), loaded on first use: it imports the Meta client and ad-sync, which
 * import this module, so a static import would load them while this one is still loading.
 */
const rereadModule = () => import("./meta-ads-reread");

/** Spreads a source's daily run over two hours after the sweep, from its id. */
export const spreadSecs = (id: string) => [...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % SPREAD_SECS;
/**
 * When a backfill chain the runner or the sweep starts gets its first window: after the daily runs' two-hour spread,
 * so a long chain doesn't hold one of the two data-job slots in the busy hours, and never within WAIT_MS of the run
 * that planned it (same token).
 */
export const chainStart = (id: string, now = Date.now()) => new Date(now + (SPREAD_SECS + spreadSecs(id)) * 1000);

/**
 * Queue one run. Keys: daily `data:<id>:<UTC day>` (a double sweep queues one); backfill
 * `data:<id>:backfill:<updatedAt epoch>:<windowStart>` (re-picking the site or account re-runs it); manual has none.
 * No token, email or customer data in the payload: ids and days only.
 */
export function enqueueSourceSync(
  source: SourceRef,
  mode: SyncMode,
  opts: { runAt?: Date; window?: DayWindow & { end: string }; retry?: number; follow?: number; key?: string; halved?: number; reread?: string } = {},
) {
  const day = new Date().toISOString().slice(0, 10);
  const key = opts.key
    ?? (mode === "daily" ? `data:${source.id}:${day}`
      : mode === "backfill" && opts.window
        // :h<days> on a halved window: the same start day, so without it the upsert-on-key would swallow the re-read.
        ? `data:${source.id}:backfill:${source.updatedAt.getTime()}:${opts.window.from}${opts.halved ? `:h${opts.halved}` : ""}${opts.retry ? `:r${opts.retry}` : ""}`
      : undefined);
  return enqueueJob({
    type: DATA_SYNC_JOB,
    workspaceId: source.workspaceId,
    brandId: source.brandId,
    payload: {
      dataSourceId: source.id, workspaceId: source.workspaceId, brandId: source.brandId, kind: source.kind, mode,
      ...(opts.window ? { from: opts.window.from, to: opts.window.to, end: opts.window.end } : {}),
      ...(opts.retry ? { retry: opts.retry } : {}),
      ...(opts.follow ? { follow: opts.follow } : {}),
      ...(opts.reread ? { reread: opts.reread } : {}),
    },
    runAt: opts.runAt,
    maxAttempts: 3,
    idempotencyKey: key,
  });
}

/** A source's backfill, saved as `settings.backfill` when it starts so the sweep can restart a chain that died. */
export type BackfillPlan = { start: string; end: string; days: number; /** Reads a gap after the first sync was done, so it isn't a first sync (firstSyncPart). */ gap?: true };
/** `total` provider days up to the day before `today`, read `windowDays` at a time. */
export function backfillPlan(today: string, total: number, windowDays: number): BackfillPlan {
  const end = addDays(today, -1);
  return { start: addDays(end, -(total - 1)), end, days: windowDays };
}
export const planOf = (settings: unknown) => (settings as { backfill?: BackfillPlan } | null)?.backfill;
/** The first sync has read some days, oldest first, but not its last one: `held` then says little about how fresh the source is. */
const firstSyncPart = (settings: unknown, held: string | null) => {
  const plan = planOf(settings);
  return held !== null && !!plan && !plan.gap && held < plan.end;
};

/** Drops the source's queued backfill and history windows (a running one finishes; its source is then OFF or restarted). */
export async function dropPendingBackfill(tx: Prisma.TransactionClient, id: string) {
  await tx.job.deleteMany({ where: { type: DATA_SYNC_JOB, status: "PENDING", idempotencyKey: { startsWith: `data:${id}:backfill:` } } });
  await tx.job.deleteMany({ where: { type: DATA_HISTORY_JOB, status: "PENDING", idempotencyKey: { startsWith: historyPrefix(id) } } });
}

/**
 * Makes `externalId` the brand's one live source of `where.kind`. Every other non-OFF source of the kind goes OFF (rows
 * kept) and its queued backfill and history windows are dropped. Then, if the row for `externalId` passes
 * `isSame(existing)` (the caller says what "same" is, its status included), nothing more is written; otherwise its own
 * queued windows are dropped (so the old chain can't advance syncedThrough past the new one) and it is created or
 * restarted: `fields(existing)`, ACTIVE, syncedThrough unset. Audit and the first job stay with the caller, which reads
 * `others` and `existing` for the source before. Runs in the caller's transaction.
 * ponytail: two people switching in the same instant can leave two on; the next switch settles it.
 */
export async function switchSource(
  tx: Prisma.TransactionClient,
  where: { workspaceId: string; brandId: string; kind: DataSourceKind },
  externalId: string,
  isSame: (existing: DataSource) => boolean,
  fields: (existing: DataSource | null) => { connectionId: string; label: string; settings: Prisma.InputJsonValue },
): Promise<{ source: DataSource; changed: boolean; others: DataSource[]; existing: DataSource | null }> {
  const on = { ...where, externalId: { not: externalId }, status: { not: "OFF" as const } };
  const others = await tx.dataSource.findMany({ where: on });
  await tx.dataSource.updateMany({ where: on, data: { status: "OFF" } });
  for (const o of others) await dropPendingBackfill(tx, o.id);
  const existing = await tx.dataSource.findFirst({ where: { ...where, externalId } });
  if (existing && isSame(existing)) return { source: existing, changed: false, others, existing };
  if (existing) await dropPendingBackfill(tx, existing.id);
  const data = { ...fields(existing), status: "ACTIVE" as const, syncedThrough: null };
  const source = await tx.dataSource.upsert({
    where: { brandId_kind_externalId: { brandId: where.brandId, kind: where.kind, externalId } },
    create: { ...where, externalId, ...data },
    update: data,
  });
  return { source, changed: true, others, existing };
}

/** How far a source's older days are read (history.ts). */
export type HistoryStamp = {
  /** Every day from this one to the plan's start (or `start`) is read. */
  through?: string;
  /** Meta: the first day already held when it began; the read goes over those days again first. */
  start?: string;
  /** Meta: on how many days the window below `through` was refused ("" before the first one), and the last of them. */
  failed?: { through: string; days: number; on: string };
  /** Meta: older weeks it always refused, so never read (meta-ads-history.ts). */
  skipped?: { from: string; to: string }[];
  /** Nothing older is left. */
  doneAt?: string;
};
export const historyOf = (settings: unknown) => (settings as { history?: HistoryStamp } | null)?.history;
/** The first day an ad source with a history stamp holds in full; null without one (its plan and rows say, ads-read.ts). */
export function historyFrom(settings: unknown): string | null {
  const h = historyOf(settings);
  return h?.through ? (h.start && h.start < h.through ? h.start : h.through) : null;
}

export function enqueueHistory(s: Pick<DataSource, "id" | "workspaceId" | "brandId">, key: string, runAt: Date) {
  return enqueueJob({
    type: DATA_HISTORY_JOB, workspaceId: s.workspaceId, brandId: s.brandId, runAt, maxAttempts: 3,
    payload: { dataSourceId: s.id, workspaceId: s.workspaceId, brandId: s.brandId },
    idempotencyKey: `${historyPrefix(s.id)}${key}`,
  });
}

/** Sweep step for a source whose backfill is complete: starts its history read, or a chain of it that died; no query once it is done. */
async function startHistory(s: Pick<DataSource, "id" | "workspaceId" | "brandId" | "kind" | "settings">, now: Date) {
  if (!historyStepOf(s.kind) || historyOf(s.settings)?.doneAt) return;
  const alive = await prisma.job.findFirst({
    where: { type: DATA_HISTORY_JOB, status: { in: ["PENDING", "RUNNING"] }, brandId: s.brandId, idempotencyKey: { startsWith: historyPrefix(s.id) } },
    select: { id: true },
  });
  if (!alive) await enqueueHistory(s, now.toISOString().slice(0, 10), chainStart(s.id, now.getTime()));
}

/** Queues the next window of a source's backfill (the first, when nothing is held yet); null once it's done. */
export function enqueueBackfill(source: SourceRef & { syncedThrough: Date | null }, plan: BackfillPlan, opts: { key?: string; runAt?: Date } = {}) {
  const next = nextBackfillWindow(dayOf(source.syncedThrough), plan.start, plan.end, plan.days);
  return next ? enqueueSourceSync(source, "backfill", { window: { ...next, end: plan.end }, key: opts.key, runAt: opts.runAt }) : null;
}

/**
 * Daily sweep step: one query, enqueue only (no provider calls), each source at its own offset in the next two hours.
 * Sources in ERROR are included (a failed day tries again; a refused token fails fast until reconnected); OFF ones not.
 * A source whose backfill isn't through its end and has no backfill job queued or running gets its next window
 * queued too: a chain that died (out of retries) starts again from syncedThrough.
 * ponytail: one upsert per source (plus one job lookup per unfinished backfill); at a few thousand sources batch them
 * with createMany(skipDuplicates). That lookup's `idempotencyKey startsWith` is a LIKE 'prefix%' the unique index
 * can't serve under a non-C collation, so each one scans the Job table (about 1,000 rows today). Past tens of thousands
 * of jobs, add a text_pattern_ops index on the key, or store the source id in its own column.
 */
export async function enqueueDailyDataSyncs(now = new Date()) {
  const off = switchedOffKinds();
  // Known kinds only: Prisma throws on a row of another (a later version's migration on the same database), and then no
  // brand would sync.
  const sources = await prisma.dataSource.findMany({
    where: { status: { not: "OFF" }, brand: { status: "ACTIVE" }, kind: { in: DATA_SOURCE_KINDS.filter((k) => !off.includes(k)) } },
    select: { id: true, workspaceId: true, brandId: true, kind: true, updatedAt: true, syncedThrough: true, settings: true, externalId: true },
  });
  const day = now.toISOString().slice(0, 10);
  for (const s of sources) {
    await enqueueSourceSync(s, "daily", { runAt: new Date(now.getTime() + spreadSecs(s.id) * 1000) });
    const plan = planOf(s.settings);
    const held = dayOf(s.syncedThrough);
    // A Meta account whose backfill is complete: its one-time history re-read (meta-ads-reread.ts; no query once done).
    if (s.kind === "META_ADS" && plan && held !== null && held >= plan.end) await (await rereadModule()).startMetaReread(s, now);
    if (plan && held !== null && held >= plan.end) await startHistory(s, now);
    if (!plan || (held !== null && held >= plan.end)) continue;
    const alive = await prisma.job.findFirst({
      where: { type: DATA_SYNC_JOB, status: { in: ["PENDING", "RUNNING"] }, idempotencyKey: { startsWith: `data:${s.id}:backfill:` } },
      select: { id: true },
    });
    // Keyed by the sweep's day: a double sweep restarts it once. After the daily spread, like a chain's first window.
    if (!alive) await enqueueBackfill(s, plan, { key: `data:${s.id}:backfill:restart:${day}`, runAt: chainStart(s.id, now.getTime()) });
  }
  return sources.length;
}

/** A result's fixed sentence: its cause's when known, else its reason's. Only while there is a reason. */
const syncError = (kind: DataSourceKind, reason: DataSyncReason | null | undefined, cause: AccountProblemId | undefined) =>
  reason ? ((cause && problemText(cause, SYNC_PROVIDER[kind])) ?? DATA_SYNC_ERRORS[reason] ?? null) : null;

/**
 * Saves the run's result. Only fixed strings reach `error`; `okAt` moves on a run with no reason. A run that stopped
 * its chain (`quiet`: not a success, not a failure) keeps the previous okAt, reason, cause, error and status, so it never
 * hides an earlier stop. `settings` is merged in by one jsonb statement in the same transaction: `- unset` then
 * `|| set`, top-level keys only, so keys it doesn't name are kept. A source that is OFF is never written (switched to
 * another account while this run read): nothing here may switch it back on.
 */
async function recordSync(
  source: DataSource,
  reason: DataSyncReason | null,
  count: number,
  data: Prisma.DataSourceUpdateManyMutationInput = {},
  startedAt: string | null = null,
  opts: { quiet?: boolean; cause?: AccountProblemId; settings?: SyncOutcome["settings"] } = {},
) {
  const at = new Date().toISOString();
  const prev = source.lastResult as StoredSyncResult | null;
  const okAt = reason || opts.quiet ? (prev?.okAt ?? null) : at;
  const kept = opts.quiet ? (prev?.reason ?? null) : reason;
  // A refused login's reason is kept with the account (markReconnect): the result says it too.
  const marked = reason === "reconnect" && !opts.cause && source.connectionId ? await markedCause(source, source.connectionId) : undefined;
  const cause = kept ? (opts.quiet ? prev?.cause : (opts.cause ?? marked)) : undefined;
  const lastResult: DataSyncResult = { at, startedAt, okAt, reason: kept, ...(cause && { cause }), count, error: syncError(source.kind, kept, cause) };
  const where = { id: source.id, workspaceId: source.workspaceId, brandId: source.brandId, status: { not: "OFF" as const } };
  // A permission or rate stop isn't the connection's fault; the source stays on and tries again tomorrow.
  const status = opts.quiet ? {} : { status: reason === "reconnect" || reason === "permission" ? ("ERROR" as const) : ("ACTIVE" as const) };
  const write = prisma.dataSource.updateMany({ where, data: { ...data, lastResult, ...status } });
  const patch = opts.settings;
  if (!patch || (!patch.unset?.length && !Object.keys(patch.set ?? {}).length)) await write;
  else await prisma.$transaction([
    write,
    prisma.$executeRaw`
      UPDATE "DataSource" SET "settings" = (COALESCE("settings", '{}'::jsonb) - ${patch.unset ?? []}::text[]) || ${JSON.stringify(patch.set ?? {})}::jsonb
      WHERE "id" = ${source.id} AND "workspaceId" = ${source.workspaceId} AND "brandId" = ${source.brandId} AND "status" <> 'OFF'`,
  ]);
  await sourceSynced(source, kept);
}

/**
 * The source was switched off, or saved again (another account, a re-pick), while this run read: its result and its
 * chain belong to a source that no longer exists as it was. Compared on updatedAt, which every write through Prisma
 * moves (the raw runningSince stamp doesn't).
 * ponytail: a daily or manual run that finishes while a backfill window of the same source runs also moves updatedAt,
 * so that window's result isn't saved and its chain stops; the next sweep restarts it from syncedThrough (a day late,
 * the window's rows already written). Rare: a daily run waits behind a running backfill. If it shows up, compare a
 * generation counter bumped only by saveAdSource and the pickers instead.
 */
async function replaced(source: DataSource) {
  const now = await prisma.dataSource.findFirst({ where: { id: source.id, workspaceId: source.workspaceId, brandId: source.brandId }, select: { status: true, updatedAt: true } });
  return !now || now.status === "OFF" || now.updatedAt.getTime() !== source.updatedAt.getTime();
}

/** How many days a gap's backfill reads at a time, for a kind without a plan of its own. */
const GAP_WINDOW_DAYS = 30;

/** A backfill job of this source is running now (another than `jobId`). */
const backfillRunning = (sourceId: string, jobId: string) =>
  prisma.job.findFirst({
    where: { type: DATA_SYNC_JOB, status: "RUNNING", id: { not: jobId }, idempotencyKey: { startsWith: `data:${sourceId}:backfill:` } },
    select: { id: true },
  });

/**
 * Job handler. Re-reads the source by id AND the payload's workspace, brand and kind, so a payload naming another
 * brand's source finds nothing; a deleted or switched-off source is a no-op. A connection that is gone, revoked or of
 * another brand records "reconnect" and stops (rows kept). A daily or manual run that finds this source's backfill
 * running waits 5 minutes rather than racing it.
 */
export async function runDataSync(payload: unknown, lease: Lease) {
  const p: Payload = Payload.parse(payload);
  const source = await prisma.dataSource.findFirst({ where: { id: p.dataSourceId, workspaceId: p.workspaceId, brandId: p.brandId, kind: p.kind } });
  if (!source || source.status === "OFF") return;
  // The Meta history re-read: quiet, so before the backfill wait, the runningSince stamp, recordSync and every chain
  // branch below (meta-ads-reread.ts).
  if (p.reread) return (await rereadModule()).runMetaReread(p, source, lease);

  if (p.mode !== "backfill" && (await backfillRunning(source.id, lease.jobId))) {
    const runAt = new Date(Math.ceil((Date.now() + WAIT_MS) / 60_000) * 60_000);
    // Keyed by the minute it runs at: a duplicate delivery queues one wait, and a later wait gets its own key. A
    // follow-up keeps its count, so waiting doesn't give its chain a fresh set of FOLLOW_UPS.
    await enqueueSourceSync(source, p.mode, { runAt, key: `data:${source.id}:wait:${runAt.toISOString()}`, follow: p.follow });
    return;
  }

  let connection: IntegrationConnection | null = null;
  if (source.connectionId) {
    connection = await prisma.integrationConnection.findFirst({ where: { id: source.connectionId, workspaceId: source.workspaceId, brandId: source.brandId } });
    if (!connection || connection.status === "REVOKED") return void (await recordSync(source, "reconnect", 0));
  }

  const window = p.mode === "backfill" && p.from && p.to ? { from: p.from, to: p.to } : undefined;
  // When this run started, for the screens ("started 12:04"): kept beside the last result until recordSync replaces it.
  const startedAt = new Date().toISOString();
  await prisma.$executeRaw`
    UPDATE "DataSource" SET "lastResult" = COALESCE("lastResult", '{}'::jsonb) || jsonb_build_object('runningSince', ${startedAt}::text)
    WHERE "id" = ${source.id} AND "workspaceId" = ${source.workspaceId} AND "brandId" = ${source.brandId}`;
  let outcome: SyncOutcome;
  const signal = AbortSignal.timeout(DEADLINE_MS);
  try {
    outcome = await runSync(source.kind, { source, connection, mode: p.mode, window, lease, signal });
  } catch (error) {
    console.warn("[data] sync failed", source.brandId, source.kind, error instanceof Error ? error.message : error);
    // A replaced source's run isn't retried: a retry would read for the old account.
    if (await replaced(source)) return;
    await recordSync(source, error instanceof ReconnectNeeded ? "reconnect" : "failed", 0, {}, startedAt, { cause: problemOf(error, signal) });
    if (error instanceof CredentialsUnavailable) await reportFault(error.fault);
    throw error;
  }
  // Switched off or saved again while this ran: save nothing, queue nothing (the new chain owns the source).
  if (await replaced(source)) return void console.warn("[data] sync result dropped: source replaced", source.brandId, source.kind);
  // A daily or manual run only extends a held range: it never starts one, or the backfill would skip its days.
  const held = dayOf(source.syncedThrough);
  const read = window ?? (held !== null ? outcome.window : undefined);
  const syncedThrough = read ? advanceSyncedThrough(held, read, !!outcome.complete) : held;
  const windowDays = window ? (Date.parse(window.to) - Date.parse(window.from)) / 86_400_000 + 1 : 0;
  // A window still capped after its retries is read again at half its length (opt-in kinds); the plan keeps that
  // length, so a sweep restart doesn't go back to windows too big for one run.
  const plan = planOf(source.settings);
  const halve = !!window && !!p.end && !outcome.stopChain && !outcome.complete && outcome.reason === "partial"
    && (p.retry ?? 0) >= PARTIAL_RETRIES && windowDays > 1 && !!OPTIONS[source.kind]?.halveOnCap
    ? Math.max(1, Math.floor(windowDays / 2)) : 0;
  // A complete daily run that starts after a gap (switched off for longer than its re-read): syncedThrough can't
  // move, so the gap is read again as a new backfill from syncedThrough to the run's last day, saved as the plan so
  // the sweep restarts it if it dies. The plan keeps its first day: it also says how far back the days go (the Ads
  // pages, the alert rules), and the chain goes on from syncedThrough anyway. Any kind that reports its window (ads,
  // Search Console); a plan's window length.
  const gap = !window && outcome.complete && !outcome.stopChain && outcome.window && held !== null && outcome.window.from > addDays(held, 1)
    ? { start: plan && plan.start <= held ? plan.start : addDays(held, 1), end: outcome.window.to, days: plan?.days ?? GAP_WINDOW_DAYS, ...(!firstSyncPart(source.settings, held) && { gap: true as const }) } : null;
  const settings = halve && plan
    ? { ...outcome.settings, set: { ...outcome.settings?.set, backfill: { ...plan, days: halve } } }
    : gap ? { ...outcome.settings, set: { ...outcome.settings?.set, backfill: gap } } : outcome.settings;
  await recordSync(source, outcome.reason ?? null, outcome.count, {
    ...(syncedThrough !== dayOf(source.syncedThrough) ? { syncedThrough: new Date(`${syncedThrough}T00:00:00Z`) } : {}),
    ...(outcome.cursor !== undefined ? { cursor: outcome.cursor } : {}),
  }, startedAt, { quiet: outcome.stopChain, cause: outcome.cause ?? (outcome.reason === "rate_limited" ? "provider-busy" : undefined), settings });

  // The provider said "not now" (no retry, no next window, no follow-up): a later run starts the chain again.
  if (outcome.stopChain) return;

  const afterRun = OPTIONS[source.kind]?.afterRun;
  if (afterRun && p.mode !== "backfill" && outcome.complete && outcome.window) {
    try {
      await afterRun(source, outcome, syncedThrough);
    } catch (error) {
      console.warn("[data] afterRun failed", source.kind, source.brandId, error instanceof Error ? error.message : error);
    }
  }

  // A plan this run started: its first window, after today's daily spread (also from a daily, manual or follow-up run).
  const started = outcome.settings?.set?.backfill as BackfillPlan | undefined;
  if (started) await enqueueBackfill({ ...source, syncedThrough: syncedThrough ? new Date(`${syncedThrough}T00:00:00Z`) : null }, started, { runAt: chainStart(source.id) });
  // The gap's chain, unless one is queued or running (it ends earlier; the next daily run sees the gap again). Keyed
  // by the day: two daily runs queue one.
  if (gap && !started) {
    const alive = await prisma.job.findFirst({
      where: { type: DATA_SYNC_JOB, status: { in: ["PENDING", "RUNNING"] }, id: { not: lease.jobId }, idempotencyKey: { startsWith: `data:${source.id}:backfill:` } },
      select: { id: true },
    });
    if (!alive) await enqueueBackfill(source, gap, { key: `data:${source.id}:backfill:gap:${new Date().toISOString().slice(0, 10)}`, runAt: chainStart(source.id) });
  }

  // A cursor kind (Shopify orders) that stopped partway and moved its cursor carries on in a minute rather than at the
  // next daily sweep. Keyed by this job's id: a duplicate delivery queues one, and each step of a chain (or a later
  // chain that ends on a cursor an earlier one reached) gets its own key; at most FOLLOW_UPS in a row, so a store
  // that is always rate limited waits for the sweep. A run that read to the end never queues one (even when it steps
  // the cursor back to re-read an incomplete order), so the chain can't loop.
  if (!window && (outcome.reason === "partial" || outcome.reason === "rate_limited") && outcome.cursor !== undefined
    && outcome.cursor !== source.cursor && (p.follow ?? 0) < FOLLOW_UPS) {
    await enqueueSourceSync(source, p.mode, { follow: (p.follow ?? 0) + 1, runAt: new Date(Date.now() + FOLLOW_UP_MS), key: `data:${source.id}:more:${lease.jobId}` });
  }

  // Backfill chain: one window at a time. A complete window queues the next; one that stopped partway is tried again
  // in an hour (a few times), so an hourly quota isn't burned through retries. One that failed outright waits for the
  // sweep, which restarts the chain: an hour later it would only be refused and charged again.
  if (!window || !p.end) return;
  const days = windowDays;
  if (halve) {
    const half = { from: window.from, to: addDays(window.from, halve - 1), end: p.end };
    await enqueueSourceSync(source, "backfill", { window: half, halved: halve, runAt: new Date(Date.now() + PARTIAL_RETRY_MS) });
  } else if (outcome.complete) {
    // From the day after this window: if syncedThrough couldn't move (a gap before it), this window isn't re-queued.
    const next = nextBackfillWindow(syncedThrough, addDays(window.to, 1), p.end, days);
    if (next) await enqueueSourceSync(source, "backfill", { window: { ...next, end: p.end } });
  } else if (outcome.reason !== "failed" && (p.retry ?? 0) < PARTIAL_RETRIES) {
    await enqueueSourceSync(source, "backfill", { window: { ...window, end: p.end }, retry: (p.retry ?? 0) + 1, runAt: new Date(Date.now() + PARTIAL_RETRY_MS) });
  }
}

// ---- Sync now -----------------------------------------------------------------------------------------------------

export const MANUAL_LIMIT = { limit: 3, windowMs: 60 * 60_000 };
const FRESH_MS = 5 * 60_000;

type Scope = { workspaceId: string; brandId: string; userId: string };
/** queued: a run was queued for at least one source; limited: every source due was over its 3 an hour. */
export type SyncNow = { found: boolean; queued: boolean; limited: boolean };

/**
 * "Sync now" for every source of a kind (a brand can have several ad accounts). Per source: skipped if it synced in
 * the last 5 minutes or a run is queued or running (a double click, two people); else limited to 3 an hour per
 * person; else a manual job. Only a press that queues counts toward the limit.
 * ponytail: check-then-create like requestCatalogSync, so two presses in the same instant can queue two runs; the
 * delete-then-insert writes make that harmless.
 */
export async function requestSourceSync(scope: Scope, kind: DataSourceKind): Promise<SyncNow> {
  if (switchedOffKinds().includes(kind)) return { found: false, queued: false, limited: false };
  const sources = await prisma.dataSource.findMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind, status: { not: "OFF" } } });
  let queued = false;
  let limited = false;
  for (const s of sources) {
    const okAt = (s.lastResult as StoredSyncResult | null)?.okAt;
    if (okAt && Date.now() - Date.parse(okAt) < FRESH_MS) continue;
    const pending = await prisma.job.findFirst({
      where: { type: DATA_SYNC_JOB, workspaceId: s.workspaceId, brandId: s.brandId, payload: { path: ["dataSourceId"], equals: s.id },
        // A daily run queued for later in the sweep's two hours doesn't hold Sync now back.
        OR: [{ status: "RUNNING" }, { status: "PENDING", runAt: { lte: new Date() } }] },
      select: { id: true },
    });
    if (pending) continue;
    if (!(await hitRateLimit(`data-sync:${s.id}:${scope.userId}`, MANUAL_LIMIT.limit, MANUAL_LIMIT.windowMs)).allowed) {
      limited = true;
      continue;
    }
    await enqueueSourceSync(s, "manual");
    queued = true;
  }
  return { found: sources.length > 0, queued, limited: limited && !queued };
}

/** Google reports a day 2 to 3 days late: only the last ones the sync asked for can still be to come. */
export const SEARCH_LATE_DAYS = 3;
/**
 * The last day Google has reported for a Search Console site, of the `synced` ones (null before the first sync). Google
 * sends no row for a day it hasn't reported nor for one the site wasn't shown on, and both are stored as 0 (search-sync.ts
 * replaceDays). Told apart so: a day the site was shown on is reported, and so are all before it (Google goes in order),
 * clicks or not; a day over SEARCH_LATE_DAYS before the last synced one is a real 0 too. Only days without a single
 * impression after both are left out. Ceiling: a site really not shown on its last days ends up to 3 days early.
 *
 * `firstIncomplete` (firstIncompleteOf): Google is still counting that day and the ones after, so it ends the day before.
 * Without it (not synced since it is kept, or Google had finished every day) only the rule above holds. When syncs stop,
 * it stays with `synced`: the days it hides were last read half counted.
 */
export async function searchReportedThrough(brandId: string, siteUrl: string, synced: string | null, firstIncomplete?: string): Promise<string | null> {
  if (!synced) return null;
  const settled = addDays(synced, -SEARCH_LATE_DAYS);
  const shown = await prisma.searchDay.findFirst({
    where: { brandId, siteUrl, dimension: "SITE", day: { gt: dayDate(settled), lte: dayDate(synced) }, impressions: { gt: 0 } }, orderBy: { day: "desc" }, select: { day: true },
  });
  const through = shown ? dayOf(shown.day) : settled;
  return firstIncomplete && firstIncomplete <= through ? addDays(firstIncomplete, -1) : through;
}
/** The first day Google was still counting at a Search Console site's last sync (search-sync.ts); undefined: none, or not known. */
export const firstIncompleteOf = (settings: unknown) => (settings as { firstIncomplete?: string } | null)?.firstIncomplete;

// ---- reading ------------------------------------------------------------------------------------------------------

/**
 * GET data-sources: the brand's sources a person may see. A row only with its kind's read key; `label` (shop domain,
 * ad account name) only with integrations.manage. `error` is rebuilt from the cause or the reason, so only fixed strings leave.
 */
export async function listDataSources(scope: { workspaceId: string; brandId: string }, perms: ReadonlySet<string>): Promise<DataSourceDto[]> {
  // A switched-off kind (Google Ads while GOOGLE_ADS_ENABLED is off) isn't listed: the web's Google Ads view then says it isn't available.
  const kinds = DATA_SOURCE_KINDS.filter((k) => perms.has(READ_KEY[k]) && !switchedOffKinds().includes(k));
  if (!kinds.length) return [];
  const manage = perms.has("integrations.manage");
  const readSources = async () => {
    const rows = await prisma.dataSource.findMany({
      where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: { in: kinds } },
      orderBy: [{ kind: "asc" }, { createdAt: "asc" }],
    });
    const site = rows.find((r) => r.kind === "SEARCH_CONSOLE" && r.status !== "OFF");
    return { rows, site, reportedThrough: site && (await searchReportedThrough(site.brandId, site.externalId, dayOf(site.syncedThrough), firstIncompleteOf(site.settings))) };
  };
  // Every revoked connection of the brand, not only its sources' own, so this needn't wait for the sources.
  const [{ rows, site, reportedThrough }, runs, revoked] = await Promise.all([
    readSources(),
    syncRuns(scope),
    prisma.integrationConnection.findMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, status: "REVOKED" }, select: { id: true } }),
  ]);
  return rows.map((r) => {
    const last = r.lastResult as StoredSyncResult | null;
    const job = runs.get(r.id);
    const zone = ((r.settings ?? {}) as { reportsIn?: unknown }).reportsIn;
    return {
      id: r.id,
      kind: r.kind,
      ...(manage ? { label: r.label } : {}),
      status: r.status,
      ...(revoked.some((c) => c.id === r.connectionId) ? { disconnected: true as const } : {}),
      // No `at` yet (a first run's start stamp alone): no result to show.
      lastResult: last?.at ? { at: last.at, startedAt: last.startedAt ?? null, okAt: last.okAt ?? null, reason: last.reason ?? null, ...(last.reason && last.cause ? { cause: last.cause } : {}), count: last.count ?? 0, error: syncError(r.kind, last.reason, last.cause) } : null,
      sync: job ? { state: job.state, since: job.state === "running" ? (last?.runningSince ?? null) : job.runAt.toISOString(), backfill: job.backfill } : null,
      syncedThrough: dayOf(r.syncedThrough),
      ...(r.status !== "OFF" && firstSyncPart(r.settings, dayOf(r.syncedThrough)) ? { firstSync: true as const } : {}),
      reportsInZone: typeof zone === "string" ? zone : null,
      ...(r === site ? { reportedThrough } : {}),
      ...(r.kind === "SHOPIFY_ORDERS" ? { history: orderHistory(r) } : {}),
    };
  });
}

/**
 * Shopify orders' history past 60 days, for the Sales tab's note: whether the store lets us read all orders (null:
 * not known yet), since when orders are visible while it doesn't, and how far a running history has come.
 */
function orderHistory(r: DataSource): DataSourceDto["history"] {
  const settings = (r.settings ?? {}) as { allOrders?: unknown; visibleSince?: unknown };
  const allOrders = typeof settings.allOrders === "boolean" ? settings.allOrders : null;
  const plan = planOf(r.settings);
  const held = dayOf(r.syncedThrough);
  const loading = !!plan && (held === null || held < plan.end);
  if (allOrders === null && !loading) return null;
  return {
    allOrders,
    visibleSince: allOrders === false && typeof settings.visibleSince === "string" ? settings.visibleSince : null,
    through: loading ? held : null,
    loading,
  };
}

/** How far ahead a queued run still counts as "queued" on screen: the follow-up's minute, not the sweep's two hours. */
const SOON_MS = 2 * 60_000;
/**
 * How long past its time a pending run still counts as "queued". Later than this, no worker is taking jobs: saying
 * "queued" would keep the page polling every few seconds for a run that isn't coming.
 */
const OVERDUE_MS = 10 * 60_000;

/**
 * The brand's data-sync jobs running now or due within SOON_MS (and not more than OVERDUE_MS late), by source id;
 * running wins over queued. Running needs a live lease: a job whose process died stays RUNNING until another worker
 * claims it, and must not show as syncing meanwhile. A daily or manual run waiting behind a running history window
 * (its `:wait:` key, runDataSync) counts as part of that history run.
 * ponytail: reads the brand's due data jobs (a handful); the (status, runAt) index serves it.
 */
async function syncRuns(scope: { workspaceId: string; brandId: string }) {
  const jobs = await prisma.job.findMany({
    where: { type: DATA_SYNC_JOB, workspaceId: scope.workspaceId, brandId: scope.brandId,
      OR: [{ status: "RUNNING", leasedUntil: { gte: new Date() } }, { status: "PENDING", runAt: { gte: new Date(Date.now() - OVERDUE_MS), lte: new Date(Date.now() + SOON_MS) } }] },
    select: { status: true, runAt: true, payload: true, idempotencyKey: true },
    orderBy: { runAt: "asc" },
  });
  const runs = new Map<string, { state: "queued" | "running"; runAt: Date; backfill: boolean }>();
  for (const j of jobs) {
    const payload = j.payload as { dataSourceId?: unknown; mode?: unknown };
    const id = payload.dataSourceId;
    if (typeof id !== "string") continue;
    // The one-time Meta history re-read is quiet: never shown as a sync (meta-ads-reread.ts).
    if (j.idempotencyKey?.startsWith(`data:${id}:backfill:reread:`)) continue;
    const state = j.status === "RUNNING" ? "running" : "queued";
    const backfill = payload.mode === "backfill" || !!j.idempotencyKey?.startsWith(`data:${id}:wait:`);
    if (!runs.has(id) || state === "running") runs.set(id, { state, runAt: j.runAt, backfill });
  }
  return runs;
}

/**
 * The brand's sources of `kind` that are on: their external ids (ad accounts "act_…", the site), the last day every one
 * of them has read in full (their minimum `syncedThrough`; null when there is none or any hasn't finished its first
 * sync, as a lagging one's missing days would read as a drop), and how many are switched off. Budgets' pacing and
 * spend and the chat's default ranges read it. The digest's `synced()` keeps its own, wider rule.
 */
export type LiveSources = {
  externalIds: string[];
  syncedThrough: string | null;
  /** One of them is part-way its first sync (firstSyncPart). */
  firstSync?: true;
  /** The first day every live source holds in full, where a history stamp says (historyFrom). Older rows lie beyond a gap. */
  from?: string;
  /** Their accounts' currencies other than the report's (REPORT_CURRENCY), as their settings name them. */
  currencies?: string[];
  offCount: number;
  /**
   * The oldest last good sync among the live sources (an ISO time), whatever their status; null when one in ERROR
   * never synced. Absent when none has synced yet and none is in ERROR (a first backfill still running isn't a
   * stall). The chat leaves a platform out once this is more than 3 days old.
   * ponytail: a source that never succeeds without going to ERROR (always rate limited) is never called stalled.
   */
  oldestOkAt?: string | null;
};
export async function liveSources(scope: { workspaceId: string; brandId: string }, kind: DataSourceKind): Promise<LiveSources> {
  return (await liveAdSources(scope, [kind]))[kind];
}

/**
 * liveSources for several kinds in one query (Meta and Google Ads): one entry per kind asked for. There is no
 * combined syncedThrough: each platform is clipped to its own.
 */
export async function liveAdSources<K extends DataSourceKind>(scope: { workspaceId: string; brandId: string }, kinds: readonly K[]): Promise<Record<K, LiveSources>> {
  const all = await prisma.dataSource.findMany({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: { in: [...kinds] } },
    select: { kind: true, status: true, externalId: true, syncedThrough: true, lastResult: true, settings: true },
  });
  const out = {} as Record<K, LiveSources>;
  for (const kind of kinds) {
    const mine = all.filter((s) => s.kind === kind);
    const on = mine.filter((s) => s.status !== "OFF");
    const syncedThrough = !on.length || on.some((s) => !s.syncedThrough) ? null : on.map((s) => dayOf(s.syncedThrough!)).sort()[0];
    const from = on.flatMap((s) => historyFrom(s.settings) ?? []).sort().at(-1);
    const currencies = [...new Set(on.flatMap((s) => {
      const c = (s.settings as { currency?: unknown } | null)?.currency;
      return typeof c === "string" && c !== REPORT_CURRENCY ? [c] : [];
    }))];
    const okAts = on.map((s) => ({ okAt: (s.lastResult as DataSyncResult | null)?.okAt ?? null, error: s.status === "ERROR" }));
    const known = okAts.flatMap((o) => (o.okAt ? [o.okAt] : []));
    const neverOk = okAts.some((o) => o.okAt === null && o.error);
    out[kind] = {
      externalIds: on.map((s) => s.externalId),
      syncedThrough,
      ...(on.some((s) => firstSyncPart(s.settings, dayOf(s.syncedThrough))) && { firstSync: true as const }),
      ...(from && { from }),
      ...(currencies.length && { currencies }),
      offCount: mine.length - on.length,
      ...(neverOk ? { oldestOkAt: null } : known.length ? { oldestOkAt: known.sort()[0] } : {}),
    };
  }
  return out;
}

/**
 * The ad platforms people are shown: Google's stored rows stay hidden while GOOGLE_ADS_ENABLED is off (owner,
 * 2026-12-07), in the Ads tab, export, digest, chat and pacing alike. The rows are kept for when it is back on.
 */
export const shownAdPlatforms = (): readonly AdBudgetPlatform[] => (googleAdsEnabled() ? ["META", "GOOGLE"] : ["META"]);
export const shownAdKinds = () => AD_SOURCE_KINDS.filter((k) => shownAdPlatforms().includes(AD_PLATFORM_OF[k]));

/**
 * The brand's live ad sources per platform (META, GOOGLE), read in one query: what ads reads and pacing clip by. A
 * platform not shown (shownAdPlatforms) reads as having no account.
 */
export type LiveAds = Record<AdBudgetPlatform, LiveSources>;
export async function liveAds(scope: { workspaceId: string; brandId: string }): Promise<LiveAds> {
  const byKind = await liveAdSources(scope, shownAdKinds());
  const none: LiveSources = { externalIds: [], syncedThrough: null, offCount: 0 };
  return Object.fromEntries(AD_SOURCE_KINDS.map((k) => [AD_PLATFORM_OF[k], (byKind as Partial<Record<string, LiveSources>>)[k] ?? none])) as LiveAds;
}

/** `live` narrowed to the platform a report asks for (`?platform=META|GOOGLE`, the Meta and Google tabs); all of it without one, nothing for an unknown one. */
export function askedAds(live: LiveAds, params: URLSearchParams): Partial<LiveAds> {
  const asked = params.get("platform");
  if (asked === null) return live;
  const p = AD_BUDGET_PLATFORMS.find((x) => x === asked);
  return p ? { [p]: live[p] } : {};
}

/**
 * AdDay filters for live ad accounts: one OR branch per platform with accounts on, its accounts only, and with `clip`
 * no day past that platform's own syncedThrough (a platform with none yet gets no branch then) nor before its `from`, so
 * figures add up the very days the pages say they cover, and a stalled platform
 * never cuts another's days. Empty when no branch is left: callers return nothing rather than query. Callers also put
 * `platform: { in: [...] }` naming the branches' platforms at the top, so Postgres uses the (brandId, platform, day) index.
 */
export function liveAdBranches(live: Partial<LiveAds>, clip = false) {
  const branches: { platform: AdBudgetPlatform; accountId: { in: string[] }; day?: { gte?: Date; lte: Date } }[] = [];
  for (const [platform, l] of Object.entries(live) as [AdBudgetPlatform, LiveSources | undefined][]) {
    if (!l?.externalIds.length || (clip && !l.syncedThrough)) continue;
    branches.push({ platform, accountId: { in: l.externalIds }, ...(clip ? { day: { ...(l.from && { gte: dayDate(l.from) }), lte: dayDate(l.syncedThrough!) } } : {}) });
  }
  return branches;
}

/** The brand's own zone (BrandProfile.timeZone, else the default: brandZone), for days we bucket ourselves. */
export async function brandTimeZone(scope: { workspaceId: string; brandId: string }) {
  return (await brandZone(scope)).timeZone;
}
