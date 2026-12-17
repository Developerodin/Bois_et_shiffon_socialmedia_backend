import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db/prisma";
import { beat, pruneBeats } from "@/server/jobs/heartbeat";
import { pruneOldRows } from "@/server/jobs/runner";

const DAY = 86_400_000;
const rows = () => prisma.workerBeat.findMany({ orderBy: { instance: "asc" } });

beforeEach(async () => {
  vi.restoreAllMocks();
  await prisma.workerBeat.deleteMany();
});

describe("the worker's beat", () => {
  it("keeps one row per process and moves it forward", async () => {
    await prisma.workerBeat.create({ data: { instance: "a-1", lastBeatAt: new Date(Date.now() - DAY), loops: 1 } });
    await beat(4, "a-1");
    await beat(2, "b-2");
    const [a, b] = await rows();
    expect([a!.loops, b!.loops]).toEqual([4, 2]);
    for (const r of [a!, b!]) expect(Math.abs(Date.now() - +r.lastBeatAt)).toBeLessThan(60_000);
  });

  it("the daily cleanup removes processes gone for 7 days and keeps the rest", async () => {
    await prisma.workerBeat.createMany({ data: [{ instance: "old", lastBeatAt: new Date(Date.now() - 8 * DAY), loops: 4 }, { instance: "recent", lastBeatAt: new Date(Date.now() - 6 * DAY), loops: 4 }] });
    await pruneOldRows();
    expect((await rows()).map((r) => r.instance)).toEqual(["recent"]);
  });

  it("the daily cleanup drops pushes nobody took for a day, and no other waiting job", async () => {
    const job = (type: string, ageDays: number) => ({ type, payload: {}, createdAt: new Date(Date.now() - ageDays * DAY) });
    await prisma.job.createMany({ data: [job("notify.push:gone", 2), job("notify.push:new", 0), job("agent.run", 2)] });
    await pruneOldRows();
    expect((await prisma.job.findMany({ orderBy: { type: "asc" } })).map((j) => j.type)).toEqual(["agent.run", "notify.push:new"]);
  });

  it("before its table exists, beating and the cleanup log and carry on", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await prisma.$executeRaw`ALTER TABLE "WorkerBeat" RENAME TO "WorkerBeat_gone"`;
    try {
      await beat(4, "a-1");
      await pruneBeats();
      await pruneOldRows();
    } finally {
      await prisma.$executeRaw`ALTER TABLE "WorkerBeat_gone" RENAME TO "WorkerBeat"`;
    }
    expect(log.mock.calls.filter(([m]) => String(m).startsWith("[worker] heartbeat"))).toHaveLength(3);
  });
});
