import { hostname } from "node:os";
import { prisma } from "@/server/db/prisma";

/**
 * "The worker is alive": each worker process stamps its WorkerBeat row once a minute, on one timer outside the claim
 * loops, so a long job can't silence it. The console's Health reads the newest (server/services/platform-health.ts).
 * ponytail: a beat proves the process runs, not that every loop is unstuck; Health's oldest due job covers those.
 * Every worker on this database counts, a developer's local one too: it does claim jobs.
 * now() goes into a column without a zone, so this relies on the database running in UTC, as Neon does.
 * A beat that fails (the database is down, the migration hasn't run yet) is logged and tried again a minute later:
 * nothing here ever throws into the worker.
 */
const BEAT_MS = 60_000;
const KEEP_MS = 7 * 86_400_000;

export async function beat(loops: number, instance?: string) {
  try {
    const id = instance ?? `${hostname()}-${process.pid}`;
    await prisma.$executeRaw`
      INSERT INTO "WorkerBeat" (instance, "lastBeatAt", loops) VALUES (${id}, now(), ${loops})
      ON CONFLICT (instance) DO UPDATE SET "lastBeatAt" = now(), loops = EXCLUDED.loops`;
  } catch (error) {
    console.error("[worker] heartbeat not written", error);
  }
}

/** Beats now and every minute until `signal` aborts. A beat still waiting for the database skips the next ones. */
export function startHeartbeat(loops: number, signal: AbortSignal) {
  if (signal.aborted) return;
  let waiting = false;
  const tick = async () => {
    if (waiting) return;
    waiting = true;
    await beat(loops);
    waiting = false;
  };
  void tick();
  const timer = setInterval(tick, BEAT_MS);
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}

/** Part of the daily cleanup: forget processes gone for a week (every deploy and restart adds a row). */
export async function pruneBeats() {
  try {
    await prisma.workerBeat.deleteMany({ where: { lastBeatAt: { lt: new Date(Date.now() - KEEP_MS) } } });
  } catch (error) {
    // Caught here: the cleanup runs before the plan renewals, which a missing table must not hold up.
    console.error("[worker] heartbeat cleanup", error);
  }
}
