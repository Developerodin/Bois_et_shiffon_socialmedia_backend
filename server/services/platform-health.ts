import { HEALTH_KEYS, type AdminHealth, type HealthKey, type HealthStatus } from "@/shared";
import { prisma } from "@/server/db/prisma";
import { dailySweepKey } from "@/server/jobs/queue";
import { TEST_WORKSPACE } from "@/server/services/platform-admin";
import { mediaExists } from "@/server/storage/media";
import { ttlCached } from "@/server/usage/ttl-cache";

/**
 * The console's Health: five checks, each with its own time limit, so one that hangs never holds up the others. The
 * details are fixed text and numbers only: never an error's own text, a host or a bucket name. What went wrong is in
 * the server's log.
 * ponytail: a check past its limit is answered for, not stopped; its query ends on its own. Answers are kept 30 s
 * (10 s when unknown), so at most a few can be waiting at once.
 */
type Result = { status: HealthStatus; detail: string };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LIMIT_MS = 2_000;
const STORAGE_PROBE = "health/probe"; // never written: "not found" is the answer that shows storage works

const RANK: Record<HealthStatus, number> = { ok: 0, unknown: 1, warn: 2, down: 3 };
const worst = (...all: HealthStatus[]) => all.reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
/** ok below `warn`, down from `down` on. */
const level = (n: number, warn: number, down: number): HealthStatus => (n < warn ? "ok" : n < down ? "warn" : "down");
const sentences = (...parts: (string | false | null)[]) => parts.filter(Boolean).join(". ");
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
const age = (ms: number) => {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE);
  return minutes < 1 ? "less than a minute" : minutes < 120 ? count(minutes, "minute") : ms < 2 * DAY ? count(Math.floor(minutes / 60), "hour") : count(Math.floor(ms / DAY), "day");
};
const size = (bytes: number) => (bytes < 1e6 ? "under 1 MB" : bytes < 1e9 ? `${Math.round(bytes / 1e6)} MB` : `${(bytes / 1e9).toFixed(1)} GB`);

// ── What each reading means ─────────────────────────────────────────────────

export const databaseHealth = (ms: number): Result => ({ status: level(ms, 200, 1_000), detail: `Database answered in ${Math.round(ms)} ms` });

const MIN_CALLS = 10;
export type AiReading = { calls: number; failed: number; fellBack: number; p95: number | null };
/** Below MIN_CALLS a share says little, so it only counts when every call failed. A backup's answer isn't a failure. */
export function aiHealth({ calls, failed, fellBack, p95 }: AiReading): Result {
  if (!calls) return { status: "unknown", detail: "No AI calls in the last hour" };
  const judged = calls >= MIN_CALLS || failed === calls;
  return {
    status: judged ? worst(level(failed / calls, 0.05, 0.2), fellBack / calls >= 0.2 ? "warn" : "ok") : "ok",
    detail: sentences(`${count(calls, "AI call")} in the last hour`, `${failed.toLocaleString("en")} failed`, fellBack > 0 && `${fellBack.toLocaleString("en")} answered by a backup model`, p95 !== null && `95% answered within ${(p95 / 1000).toFixed(1)} s`),
  };
}

const SWEEP_TEXT = { PENDING: "Daily run queued", RUNNING: "Daily run in progress", COMPLETED: "Daily run done", DEAD_LETTER: "Daily run failed" };
export type JobsReading = { lastBeat: Date | null; workers: number; due: number; oldestDue: Date | null; dead: number; stuck: number; sweep: keyof typeof SWEEP_TEXT | null };
/**
 * With no heartbeat at all the worker in use predates it (or the table does): unknown, whatever the queue looks like.
 * The queue's figures are in the detail either way.
 */
export function jobsHealth(r: JobsReading, now = new Date()): Result {
  const silent = r.lastBeat ? +now - +r.lastBeat : null;
  const waiting = r.oldestDue ? +now - +r.oldestDue : 0;
  const sweepLate = r.sweep === null && now.getUTCHours() >= 6; // the worker queues it at 05:00
  return {
    status: silent === null ? "unknown" : worst(level(silent, 2 * MINUTE, 5 * MINUTE), level(waiting, 2 * MINUTE, 15 * MINUTE), sweepLate || r.sweep === "DEAD_LETTER" ? "warn" : "ok"),
    detail: sentences(
      silent === null ? "Worker not reporting yet" : r.workers ? `${count(r.workers, "worker")} running` : `Worker last seen ${age(silent)} ago`,
      r.due ? `${count(r.due, "job")} waiting, the oldest for ${age(waiting)}` : "No jobs waiting",
      r.stuck > 0 && `${count(r.stuck, "job")} cut off and not picked up again`,
      r.dead > 0 && `${count(r.dead, "job")} gave up in the last 24 hours`,
      r.sweep ? SWEEP_TEXT[r.sweep] : sweepLate && "Today's daily run hasn't started",
    ),
  };
}

export type EmailReading = { waiting: number; failed: number; notConfigured: number };
export function emailHealth({ waiting, failed, notConfigured }: EmailReading): Result {
  const bad = waiting + failed;
  return {
    status: worst(level(bad, 1, 5), notConfigured ? "warn" : "ok"),
    detail: sentences(
      notConfigured > 0 && `Mail is not configured: ${count(notConfigured, "e-mail")} not sent in the last 24 hours`,
      waiting > 0 && `${count(waiting, "e-mail")} waiting over 10 minutes`,
      failed > 0 && `${count(failed, "e-mail")} failed in the last 24 hours`,
      !bad && !notConfigured && "No e-mails stuck or failed",
    ),
  };
}

export const storageHealth = (ms: number): Result => ({ status: level(ms, 500, Infinity), detail: `Storage reachable in ${Math.round(ms)} ms` });

// ── The readings ────────────────────────────────────────────────────────────

class TimedOut extends Error {}
function within<T>(work: Promise<T>, ms = LIMIT_MS): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimedOut("health check timed out")), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

async function timed(work: () => Promise<unknown>) {
  const started = performance.now();
  await work();
  return performance.now() - started;
}

async function readAi(): Promise<AiReading> {
  const [r] = await prisma.$queryRaw<AiReading[]>`
    SELECT COUNT(*)::int AS calls, (COUNT(*) FILTER (WHERE status = 'FAILED'))::int AS failed, (COUNT(*) FILTER (WHERE status = 'FELL_BACK'))::int AS "fellBack",
      percentile_cont(0.95) WITHIN GROUP (ORDER BY "latencyMs") AS p95
    FROM "AiWorkflowRun" WHERE "createdAt" >= ${new Date(Date.now() - HOUR)} AND "workspaceId" <> ${TEST_WORKSPACE} AND model <> 'mock'`;
  return r!;
}

/** The newest beat; none when no worker has reported, or the table isn't there yet (the API deployed before its migration). */
async function readBeats(now: Date) {
  try {
    const [newest, workers] = await Promise.all([
      prisma.workerBeat.aggregate({ _max: { lastBeatAt: true } }),
      prisma.workerBeat.count({ where: { lastBeatAt: { gte: new Date(+now - 3 * MINUTE) } } }),
    ]);
    return { lastBeat: newest._max.lastBeatAt, workers };
  } catch (e) {
    if ((e as { code?: string }).code !== "P2021") throw e; // P2021: the table does not exist
    return { lastBeat: null, workers: 0 };
  }
}

export async function readJobs(now = new Date()): Promise<JobsReading> {
  const [beats, due, dead, stuck, sweep] = await Promise.all([
    readBeats(now),
    prisma.job.aggregate({ where: { status: "PENDING", runAt: { lte: now } }, _count: { _all: true }, _min: { runAt: true } }),
    prisma.job.count({ where: { status: "DEAD_LETTER", updatedAt: { gte: new Date(+now - DAY) } } }),
    // A running worker takes these up again, so any left means none is doing so.
    prisma.job.count({ where: { status: "RUNNING", leasedUntil: { lt: now } } }),
    prisma.job.findUnique({ where: { idempotencyKey: dailySweepKey(now.toISOString().slice(0, 10)) }, select: { status: true } }),
  ]);
  return { ...beats, due: due._count._all, oldestDue: due._min.runAt, dead, stuck, sweep: sweep?.status ?? null };
}

/** FAILED and NOT_CONFIGURED by when the e-mail was written: the outbox doesn't say when it failed. */
export async function readEmail(now = new Date()): Promise<EmailReading> {
  const recent = { gte: new Date(+now - DAY) };
  const [waiting, failed, notConfigured] = await Promise.all([
    prisma.emailOutbox.count({ where: { status: "PENDING", createdAt: { lt: new Date(+now - 10 * MINUTE) } } }),
    prisma.emailOutbox.count({ where: { status: "FAILED", createdAt: recent } }),
    prisma.emailOutbox.count({ where: { status: "NOT_CONFIGURED", createdAt: recent } }),
  ]);
  return { waiting, failed, notConfigured };
}

/** Uploads and task files that passed their checks: not the whole bucket (renders and photoshoot pictures aren't listed there). */
const storedBytes = () =>
  ttlCached("health:bytes", HOUR, async () => {
    const [media, files] = await Promise.all([
      prisma.mediaUpload.aggregate({ where: { status: "VERIFIED" }, _sum: { bytes: true } }),
      prisma.taskFile.aggregate({ where: { status: "VERIFIED" }, _sum: { bytes: true } }),
    ]);
    return (media._sum.bytes ?? 0) + (files._sum.bytes ?? 0);
  });

async function checkStorage(): Promise<Result> {
  const [probe, bytes] = await Promise.all([
    within(timed(() => mediaExists(STORAGE_PROBE, AbortSignal.timeout(LIMIT_MS)))).then(storageHealth, (e: unknown): Result => {
      logFailure("storage", e);
      return { status: "down", detail: timedOut(e) ? "Storage did not answer in time" : "Storage not reachable" };
    }),
    within(storedBytes()).catch(() => null), // only a figure: it never decides the status
  ]);
  return { ...probe, detail: sentences(probe.detail, bytes !== null && `${size(bytes)} of uploads and task files`) };
}

const timedOut = (e: unknown) => e instanceof TimedOut || ["TimeoutError", "AbortError"].includes((e as Error)?.name);
/** The error's kind only: a storage or database message can hold hosts and names. */
const logFailure = (key: HealthKey, e: unknown) => console.error("[health]", key, (e as Error)?.name ?? null, (e as { code?: string })?.code ?? null);

const CHECKS: Record<HealthKey, () => Promise<Result>> = {
  database: () =>
    within(timed(() => prisma.$queryRaw`SELECT 1`)).then(databaseHealth, (e: unknown) => {
      logFailure("database", e);
      return { status: "down", detail: timedOut(e) ? "Database did not answer in time" : "Database not reachable" };
    }),
  ai: async () => aiHealth(await within(readAi())),
  jobs: async () => jobsHealth(await within(readJobs())),
  email: async () => emailHealth(await within(readEmail())),
  storage: checkStorage,
};

/** Every check's latest answer, in HEALTH_KEYS order. It never fails: a check that can't tell says "unknown". */
export async function platformHealth(): Promise<AdminHealth> {
  const row = (key: HealthKey) =>
    ttlCached(`health:${key}`, (r: AdminHealth["rows"][number]) => (r.status === "unknown" ? 10_000 : 30_000), async () => {
      const result = await CHECKS[key]().catch((e: unknown): Result => {
        logFailure(key, e);
        return { status: "unknown", detail: timedOut(e) ? "The check took too long" : "The check could not run" };
      });
      return { key, ...result, checkedAt: new Date().toISOString() };
    });
  return { rows: await Promise.all(HEALTH_KEYS.map(row)) };
}
