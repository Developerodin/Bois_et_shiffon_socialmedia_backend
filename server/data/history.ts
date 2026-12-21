import type { DataSource, Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/server/db/prisma";
import type { Lease } from "@/server/jobs/queue";
import { accessToken } from "@/server/services/connections";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";
import { DATA_SYNC_JOB, dayOf, enqueueHistory, historyOf, historyStepOf, planOf, type HistoryStamp } from "./sources";
import type { SyncStop } from "./sync-stop";

/**
 * The quiet, one-time read of the days a provider keeps from before a source's first backfill: newest day to oldest, a
 * small window per job. The daily sweep starts it (sources.ts) for every source whose backfill is complete and whose
 * kind registers a `history` step, those connected before this existed included. The step reads and writes one window
 * (search-history.ts); this module owns the job, the stamp and the stops.
 *
 * `settings.history` (HistoryStamp): how far down every day is read, and `doneAt` once there is nothing left. Days are
 * written newest first, so there is never a gap between them and the days already held, whenever it stops.
 *
 * Quiet and out of the way: its own job type, so the daily run, Sync now and the screens never see it, and it steps
 * aside while a sync is due. On the source it writes `settings.history` only (raw SQL, so updatedAt stays).
 *
 * Stops: a rate limit goes on at the next sweep, so the day's quota is left to the daily sync and Sync now; our own time
 * cap in an hour if days were read, else at the next sweep. A failed read is thrown (the queue's 3 tries, then the sweep). A login or permission that is gone
 * waits for the sweep after it is back. A site or account changed meanwhile, or another worker further down: it ends.
 *
 * Ceiling: one window runs at a time across all brands (HISTORY_RUNNING_MAX), each usually under a minute, so a hundred
 * brands connected at once take days to fill. Raise it together with DATA_RUNNING_MAX.
 */
export const HISTORY_WINDOW_DAYS = 7;
export const NEXT_MS = 10 * 60_000;
const RETRY_MS = 60 * 60_000;

export type HistoryContext = {
  source: DataSource;
  token: string;
  /** The last day of the source's daily sync. */
  held: string;
  /** Every day from this one on is read; undefined before the first window. */
  through: string | undefined;
  now: Date;
  /**
   * Records the days down to `through` as read (Meta: the rest of its stamp too). False (write nothing more) when the site or account was changed or another worker is
   * already there or further down. In the days' own transaction, its row lock also keeps two workers off one day.
   */
  mark: (read: HistoryStamp, tx?: Prisma.TransactionClient) => Promise<boolean>;
};
/** `done`: nothing older is left. `stop`: the provider's stop. `ended`: mark said no. `busy`: the provider is loaded, wait longer. */
export type HistoryStep = (ctx: HistoryContext) => Promise<{ stored: number; done?: true; stop?: SyncStop; ended?: true; busy?: true }>;

const Payload = z.object({ dataSourceId: z.string(), workspaceId: z.string(), brandId: z.string() });

async function stamp(tx: Prisma.TransactionClient, source: DataSource, value: HistoryStamp) {
  const day = value.through ?? null;
  return (await tx.$executeRaw`
    UPDATE "DataSource" SET "settings" = jsonb_set("settings", '{history}', COALESCE("settings"->'history', '{}'::jsonb) || ${JSON.stringify(value)}::jsonb)
    WHERE "id" = ${source.id} AND "workspaceId" = ${source.workspaceId} AND "brandId" = ${source.brandId} AND "status" <> 'OFF'
      AND "settings"->'backfill' = ${JSON.stringify(planOf(source.settings))}::jsonb
      AND (${day}::text IS NULL OR COALESCE("settings"->'history'->>'through', '9999') > ${day}::text)`) === 1;
}

/** A sync waiting for a slot, any brand's, or this source's own running: the quiet reads let it go first. */
export async function syncFirst(source: DataSource, now: Date) {
  return !!(await prisma.job.findFirst({
    where: { type: DATA_SYNC_JOB, OR: [
      { status: "PENDING", runAt: { lte: now } },
      { status: "RUNNING", leasedUntil: { gte: now }, brandId: source.brandId, payload: { path: ["dataSourceId"], equals: source.id } },
    ] },
    select: { id: true },
  }));
}

/** The source's access, or null while its login is gone or refused: a quiet read then waits for a person, never retried. */
export async function quietToken(source: DataSource): Promise<string | null> {
  const connection = source.connectionId
    ? await prisma.integrationConnection.findFirst({ where: { id: source.connectionId, workspaceId: source.workspaceId, brandId: source.brandId, status: "ACTIVE" } })
    : null;
  if (!connection) return null;
  try {
    return await accessToken(connection);
  } catch (e) {
    if (e instanceof ReconnectNeeded) return null;
    throw e;
  }
}

/** Job handler: one window. See the module comment. */
export async function runHistory(payload: unknown, lease: Lease) {
  const p = Payload.parse(payload);
  const source = await prisma.dataSource.findFirst({ where: { id: p.dataSourceId, workspaceId: p.workspaceId, brandId: p.brandId, status: { not: "OFF" } } });
  const plan = planOf(source?.settings);
  const held = source && dayOf(source.syncedThrough);
  const step = source && historyStepOf(source.kind);
  if (!source || !step || !plan || !held || held < plan.end || historyOf(source.settings)?.doneAt) return;
  // Keyed by this job: run twice, it queues one.
  const again = (ms: number) => enqueueHistory(source, lease.jobId, new Date(Date.now() + ms));

  const now = new Date();
  if (await syncFirst(source, now)) return void (await again(NEXT_MS));

  const quiet = (why: string) => console.warn("[data] history stopped", source.brandId, source.kind, why);
  const token = await quietToken(source);
  if (token === null) return quiet("reconnect");

  const out = await step({ source, token, held, through: historyOf(source.settings)?.through, now, mark: (read, tx = prisma) => stamp(tx, source, read) });
  if (out.ended) return quiet("changed, or another worker ahead");
  if (out.stop === "failed") throw new Error("history read failed");
  if (out.stop) {
    quiet(out.stop);
    if (out.stop === "capped" && out.stored) await again(RETRY_MS);
    return;
  }
  if (out.done) return void (await stamp(prisma, source, { doneAt: now.toISOString() }));
  await again(out.busy ? RETRY_MS : NEXT_MS);
}
