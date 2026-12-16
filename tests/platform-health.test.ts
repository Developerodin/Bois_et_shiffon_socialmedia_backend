import { beforeEach, describe, expect, it, vi } from "vitest";

const SECRET = "connect ECONNREFUSED db.internal.example:5432 bucket=media key sk-abc123";
const m = vi.hoisted(() => ({ exists: vi.fn(), raw: vi.fn(), fail: vi.fn(), set: vi.fn(async () => 0) }));
vi.mock("@/server/storage/media", () => ({ mediaExists: m.exists }));
vi.mock("@/server/db/prisma", () => ({
  prisma: new Proxy({}, { get: (_, key) => (key === "$queryRaw" ? m.raw : key === "$executeRaw" ? m.set : key === "$transaction" ? (reads: Promise<unknown>[]) => Promise.all(reads) : new Proxy({}, { get: () => m.fail })) }),
}));

import { HEALTH_KEYS } from "@/shared";
import { aiHealth, databaseHealth, emailHealth, jobsHealth, platformHealth, setupHealth, storageHealth, type AiReading, type JobsReading } from "@/server/services/platform-health";
import { clearTtlCache } from "@/server/usage/ttl-cache";

const now = new Date("2026-12-15T09:00:00Z");
const ago = (minutes: number) => new Date(+now - minutes * 60_000);
const ai = (o: Partial<AiReading>) => {
  const r = { calls: 100, failed: 0, fellBack: 0, p95: 1_000, ...o };
  return aiHealth({ answered: r.calls - r.failed - r.fellBack, ...r });
};
const jobs = (o: Partial<JobsReading>, at = now) => jobsHealth({ lastBeat: ago(0), workers: 1, due: 0, limited: 0, oldestDue: null, dead: 0, stuck: 0, sweep: "COMPLETED", ...o }, at);
const email = (o: object) => emailHealth({ waiting: 0, failed: 0, notConfigured: 0, ...o });

describe("what a reading means", () => {
  it("database and storage by how long they took", () => {
    expect([199, 200, 999, 1_000].map((ms) => databaseHealth(ms).status)).toEqual(["ok", "warn", "warn", "down"]);
    expect([499, 500, 1_900].map((ms) => storageHealth(ms).status)).toEqual(["ok", "warn", "warn"]);
  });

  it("AI by the share that failed", () => {
    expect([4, 5, 19, 20].map((failed) => ai({ failed }).status)).toEqual(["ok", "warn", "warn", "down"]);
    expect(ai({ calls: 0 }).status).toBe("unknown");
  });

  it("AI under 10 calls only counts when every call failed", () => {
    expect(ai({ calls: 9, failed: 8 })).toMatchObject({ status: "ok", detail: expect.stringContaining("9 AI calls") });
    expect(ai({ calls: 9, fellBack: 4 }).status).toBe("ok");
    expect(ai({ calls: 1, fellBack: 1 }).status).toBe("ok"); // its backup hasn't answered yet
    expect(ai({ calls: 9, failed: 9 }).status).toBe("down");
    expect(ai({ calls: 10, failed: 2 }).status).toBe("down");
  });

  it("AI is down when every request failed, counting the tries that went to a backup or were asked again", () => {
    expect(ai({ calls: 8, failed: 4, fellBack: 4 })).toEqual({ status: "down", detail: "8 AI calls in the last hour. 4 failed. 4 moved on to a backup model. 95% finished within 1.0 s" });
    expect(ai({ calls: 3, failed: 1, fellBack: 1, answered: 0 }).status).toBe("down");
    expect(ai({ calls: 8, failed: 3, fellBack: 4 }).status).toBe("ok");
  });

  it("a backup model being tried is a warning, never down", () => {
    expect([19, 20, 100].map((fellBack) => ai({ fellBack }).status)).toEqual(["ok", "warn", "warn"]);
  });

  it("jobs by the last beat", () => {
    expect([1.9, 2, 4.9, 5].map((min) => jobs({ lastBeat: ago(min), workers: 0 }).status)).toEqual(["ok", "warn", "warn", "down"]);
  });

  it("jobs with no beat are unknown, never down, and still say what is waiting", () => {
    expect(jobs({ lastBeat: null, workers: 0, due: 3, oldestDue: ago(60), sweep: null })).toEqual({
      status: "unknown",
      detail: "Worker not reporting yet. 3 jobs waiting, the oldest for 60 minutes. Today's daily run hasn't started",
    });
  });

  it("jobs by the oldest one waiting", () => {
    expect([1.9, 2, 14.9, 15].map((min) => jobs({ due: 1, oldestDue: ago(min) }).status)).toEqual(["ok", "warn", "warn", "down"]);
  });

  it("jobs waiting for a limited slot are told apart and don't set the status", () => {
    expect(jobs({ limited: 2 })).toEqual({ status: "ok", detail: "1 worker running. No jobs overdue. 2 more waiting their turn (syncs, page reads and digests run a few at a time). Daily run done" });
  });

  it("the daily run missing is a warning from 06:00 UTC, a failed one always", () => {
    expect(jobs({ sweep: null }).status).toBe("warn");
    const early = new Date("2026-12-15T05:59:00Z");
    expect(jobs({ sweep: null, lastBeat: early }, early).status).toBe("ok");
    expect(jobs({ sweep: "DEAD_LETTER" }).status).toBe("warn");
  });

  it("cut off and given up jobs are told, without a verdict", () => {
    expect(jobs({ stuck: 2, dead: 1 })).toEqual({ status: "ok", detail: "1 worker running. No jobs overdue. 2 jobs cut off and not picked up again. 1 job gave up in the last 24 hours. Daily run done" });
  });

  it("e-mail by what is stuck or failed; mail not configured is never ok", () => {
    expect([0, 1, 4, 5].map((failed) => email({ failed }).status)).toEqual(["ok", "warn", "warn", "down"]);
    expect(email({ waiting: 3, failed: 2 }).status).toBe("down");
    expect(email({ notConfigured: 9 })).toMatchObject({ status: "warn", detail: expect.stringContaining("Mail is not configured") });
  });

  it("our own faults: the worst one sets the status, each with when it was last met", () => {
    expect(setupHealth([], now)).toEqual({ status: "ok", detail: "No problem seen with our settings or app keys" });
    const missing = { status: "warn" as const, text: "AskCart isn't set up on one of our servers", last: ago(180) };
    expect(setupHealth([missing], now)).toEqual({ status: "warn", detail: "AskCart isn't set up on one of our servers (last seen 3 hours ago)" });
    expect(setupHealth([missing, { status: "down", text: "Meta has paused our app", last: ago(0) }], now)).toEqual({
      status: "down", detail: "AskCart isn't set up on one of our servers (last seen 3 hours ago). Meta has paused our app (last seen less than a minute ago)",
    });
  });
});

describe("the checks", () => {
  beforeEach(() => {
    clearTtlCache();
    vi.spyOn(console, "error").mockReset().mockImplementation(() => {});
    for (const f of [m.exists, m.raw, m.fail]) f.mockReset().mockRejectedValue(new Error(SECRET));
  });
  const statuses = async () => Object.fromEntries((await platformHealth()).rows.map((r) => [r.key, r.status]));

  it("answers for every check when all of them fail, and shows or logs nothing of the errors", async () => {
    const health = await platformHealth();
    expect(health.rows.map((r) => r.key)).toEqual([...HEALTH_KEYS]);
    expect(health.rows.map((r) => r.status)).toEqual(["down", "unknown", "unknown", "unknown", "down", "unknown"]);
    const said = JSON.stringify([health, vi.mocked(console.error).mock.calls]);
    for (const word of ["ECONNREFUSED", "example", "bucket", "sk-"]) expect(said).not.toContain(word);
  });

  it("a check that hangs is cut off after 2 seconds", async () => {
    vi.useFakeTimers();
    try {
      for (const f of [m.raw, m.fail, m.exists]) f.mockReturnValue(new Promise(() => {}));
      const asked = statuses();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await asked).toEqual({ database: "down", ai: "unknown", jobs: "unknown", email: "unknown", storage: "down", setup: "unknown" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("storage that answers, the probe missing or not, is reachable", async () => {
    m.exists.mockResolvedValue(false);
    expect((await statuses()).storage).toBe("ok");
  });

  it("storage that refuses the check is a warning: it answered", async () => {
    m.exists.mockRejectedValue(Object.assign(new Error(SECRET), { name: "403", $metadata: { httpStatusCode: 403 } }));
    expect((await platformHealth()).rows.find((r) => r.key === "storage")).toMatchObject({ status: "warn", detail: "Storage answered but refused the check" });
  });

  it("keeps a row 30 seconds, an unknown one 10", async () => {
    vi.useFakeTimers();
    try {
      m.exists.mockResolvedValue(false);
      const at = async () => Object.fromEntries((await platformHealth()).rows.map((r) => [r.key, r.checkedAt]));
      const first = await at();
      vi.advanceTimersByTime(9_999);
      expect(await at()).toEqual(first);
      vi.advanceTimersByTime(1);
      const second = await at();
      expect(second.ai).not.toBe(first.ai);
      expect(second.storage).toBe(first.storage);
      vi.advanceTimersByTime(20_000);
      expect((await at()).storage).not.toBe(first.storage);
    } finally {
      vi.useRealTimers();
    }
  });
});
