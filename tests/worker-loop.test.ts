import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ run: vi.fn(), sweep: vi.fn(), write: vi.fn(), host: vi.fn(() => "host") }));
vi.mock("node:os", async (orig) => ({ ...(await orig<object>()), hostname: m.host }));
vi.mock("@/server/jobs/runner", () => ({ runDueJobs: m.run, enqueueDailySweep: m.sweep }));
vi.mock("@/server/db/prisma", () => ({ prisma: { $executeRaw: m.write } }));

import { beat } from "@/server/jobs/heartbeat";
import { runWorker, workerSettings } from "@/worker/main";

/** A clock the test moves by hand; each loop's sleep is the only thing that ticks it. */
function clock(startIso: string) {
  let t = Date.parse(startIso);
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.run.mockResolvedValue({ processed: 0, workerId: "w" });
  m.sweep.mockResolvedValue(undefined);
  m.write.mockResolvedValue(1);
});

/** Run `loops` iterations (advancing the fake clock `stepMs` per loop), then abort. */
async function runLoops(startIso: string, loops: number, stepMs: number) {
  const c = clock(startIso);
  const ac = new AbortController();
  let n = 0;
  m.run.mockImplementation(async () => {
    c.advance(stepMs);
    if (++n >= loops) ac.abort();
    return { processed: 0, workerId: "w" };
  });
  await runWorker({ intervalMs: 1, signal: ac.signal, concurrency: 1, now: c.now });
  return n;
}

describe("runWorker", () => {
  it("queues the daily sweep once per UTC day at or after 05:00, however many loops run", async () => {
    // 05:01 start, 30 minutes per loop, 3 days of loops
    const loops = await runLoops("2026-11-16T05:01:00Z", 3 * 48, 30 * 60_000);
    expect(loops).toBe(144);
    expect(m.sweep).toHaveBeenCalledTimes(3);
  });

  it("does not queue it at 04:59", async () => {
    await runLoops("2026-11-16T04:59:00Z", 1, 0);
    expect(m.sweep).not.toHaveBeenCalled();
  });

  it("queues it when the clock passes 05:00 later the same day", async () => {
    await runLoops("2026-11-16T04:59:00Z", 3, 60_000);
    expect(m.sweep).toHaveBeenCalledTimes(1);
  });

  it("on abort stops claiming and returns only after the in-flight run settles", async () => {
    const ac = new AbortController();
    let finish!: () => void;
    m.run.mockImplementation(() => new Promise((r) => { finish = () => r({ processed: 1, workerId: "w" }); }));
    let done = false;
    const p = runWorker({ intervalMs: 1, signal: ac.signal, concurrency: 1 }).then(() => { done = true; });
    await vi.waitFor(() => expect(m.run).toHaveBeenCalledTimes(1));
    ac.abort();
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    finish();
    await p;
    expect(done).toBe(true);
    expect(m.run).toHaveBeenCalledTimes(1);
  });

  it("keeps looping after a failed run", async () => {
    const ac = new AbortController();
    m.run.mockRejectedValueOnce(new Error("db down")).mockImplementation(async () => { ac.abort(); return { processed: 0, workerId: "w" }; });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runWorker({ intervalMs: 1, signal: ac.signal, concurrency: 1 });
    expect(m.run).toHaveBeenCalledTimes(2);
  });

  it("starts a job queued during a long run within the poll interval, on another loop", async () => {
    // A tiny queue: each runDueJobs call takes the next job, as claimNextJob would.
    const queue = ["research"];
    const ran: string[] = [];
    let finishLong!: () => void;
    m.run.mockImplementation(async () => {
      const job = queue.shift();
      if (!job) return { processed: 0, workerId: "w" };
      ran.push(job);
      if (job === "research") await new Promise<void>((r) => { finishLong = r; });
      return { processed: 1, workerId: "w" };
    });
    const ac = new AbortController();
    const p = runWorker({ intervalMs: 5, signal: ac.signal, concurrency: 2 });
    await vi.waitFor(() => expect(ran).toEqual(["research"]));
    queue.push("password-reset email");
    await vi.waitFor(() => expect(ran).toEqual(["research", "password-reset email"]), { timeout: 200 });
    ac.abort();
    finishLong();
    await p;
  });

  it("queues the daily sweep once even with several loops", async () => {
    const ac = new AbortController();
    let n = 0;
    m.run.mockImplementation(async () => {
      if (++n >= 12) ac.abort();
      return { processed: 0, workerId: "w" };
    });
    await runWorker({ intervalMs: 1, signal: ac.signal, concurrency: 4, now: () => new Date("2026-11-16T06:00:00Z") });
    expect(m.sweep).toHaveBeenCalledTimes(1);
  });
});

describe("workerSettings", () => {
  it("queues the daily sweep by default only in production", () => {
    expect(workerSettings({ NODE_ENV: "production" }).dailySweep).toBe(true);
    expect(workerSettings({ NODE_ENV: "development" }).dailySweep).toBe(false);
    expect(workerSettings({}).dailySweep).toBe(false); // worker:dev (tsx) leaves NODE_ENV unset
  });

  it("reads true/1 and false/0 in any case, with quotes kept by docker --env-file ignored", () => {
    for (const v of ["true", "TRUE", " True ", "1", '"true"', "'1'"]) expect(workerSettings({ WORKER_DAILY_SWEEP: v }).dailySweep).toBe(true);
    for (const v of ["false", "False", "0", '"false"']) expect(workerSettings({ NODE_ENV: "production", WORKER_DAILY_SWEEP: v }).dailySweep).toBe(false);
    expect(workerSettings({ NODE_ENV: "production", WORKER_DAILY_SWEEP: "maybe" }).dailySweep).toBe(true); // unrecognised: the default
  });

  it("WORKER_DAILY_SWEEP overrides that either way", () => {
    expect(workerSettings({ NODE_ENV: "production", WORKER_DAILY_SWEEP: "false" }).dailySweep).toBe(false); // a local docker worker
    expect(workerSettings({ NODE_ENV: "development", WORKER_DAILY_SWEEP: "true" }).dailySweep).toBe(true);
  });

  it("clamps WORKER_CONCURRENCY to an integer of at least 1", () => {
    expect(workerSettings({}).concurrency).toBe(4);
    expect(workerSettings({ WORKER_CONCURRENCY: "0" }).concurrency).toBe(1);
    expect(workerSettings({ WORKER_CONCURRENCY: "" }).concurrency).toBe(4);
    expect(workerSettings({ WORKER_CONCURRENCY: "-3" }).concurrency).toBe(1);
    expect(workerSettings({ WORKER_CONCURRENCY: "2.7" }).concurrency).toBe(2);
    expect(workerSettings({ WORKER_CONCURRENCY: "lots" }).concurrency).toBe(4);
  });
});

describe("runWorker with the daily sweep off", () => {
  it("warns at each day's sweep time in production", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ac = new AbortController();
    const c = clock("2026-11-16T06:00:00Z");
    let n = 0;
    m.run.mockImplementation(async () => {
      c.advance(12 * 3600_000); // two loops a day
      if (++n >= 4) ac.abort();
      return { processed: 0, workerId: "w" };
    });
    await runWorker({ intervalMs: 1, signal: ac.signal, concurrency: 1, dailySweep: false, production: true, now: c.now });
    expect(m.sweep).not.toHaveBeenCalled();
    expect(warn.mock.calls.filter(([msg]) => String(msg).includes("daily sweep is OFF"))).toHaveLength(2);
    warn.mockRestore();
  });

  it("never queues it", async () => {
    const ac = new AbortController();
    m.run.mockImplementation(async () => {
      ac.abort();
      return { processed: 0, workerId: "w" };
    });
    await runWorker({ intervalMs: 1, signal: ac.signal, concurrency: 1, dailySweep: false, now: () => new Date("2026-11-16T06:00:00Z") });
    expect(m.sweep).not.toHaveBeenCalled();
  });
});

describe("the worker's heartbeat", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("beats at once and every minute while a job keeps every loop busy, and stops on abort", async () => {
    const ac = new AbortController();
    let finish!: () => void;
    m.run.mockImplementation(() => new Promise((r) => { finish = () => r({ processed: 1, workerId: "w" }); }));
    const p = runWorker({ intervalMs: 1, signal: ac.signal, concurrency: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(m.write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(m.write).toHaveBeenCalledTimes(4);
    ac.abort();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(m.write).toHaveBeenCalledTimes(4);
    finish();
    await p;
  });

  it("one timer per process, however many loops", async () => {
    const ac = new AbortController();
    const p = runWorker({ intervalMs: 1_000, signal: ac.signal, concurrency: 4 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(m.write).toHaveBeenCalledTimes(2);
    ac.abort();
    await p;
  });

  it("a failing beat is logged, tried again, and never stops the loops", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    m.write.mockRejectedValue(new Error("no such table"));
    const ac = new AbortController();
    const p = runWorker({ intervalMs: 30_000, signal: ac.signal, concurrency: 1 });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(m.write).toHaveBeenCalledTimes(3);
    expect(m.run.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(log).toHaveBeenCalledTimes(3);
    ac.abort();
    await p;
    log.mockRestore();
  });

  it("a machine whose name can't be read doesn't stop the worker", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    m.host.mockImplementationOnce(() => { throw new Error("no name"); });
    await expect(beat(4)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it("doesn't pile up beats behind one that hangs", async () => {
    m.write.mockReturnValue(new Promise(() => {}));
    const ac = new AbortController();
    const p = runWorker({ intervalMs: 30_000, signal: ac.signal, concurrency: 1 });
    await vi.advanceTimersByTimeAsync(300_000);
    expect(m.write).toHaveBeenCalledTimes(1);
    ac.abort();
    await p;
  });
});
