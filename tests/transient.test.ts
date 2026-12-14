import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  prisma: {
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    transientEntry: { findUnique: vi.fn(), findMany: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() },
  },
}));
vi.mock("@/server/db/prisma", () => ({ prisma: m.prisma }));

import { claimTransient, dropTransient, getTransient, getTransients, putTransient, putTransients, takeTransient } from "@/server/db/transient";

beforeEach(() => vi.clearAllMocks());

describe("transient entries", () => {
  it("claims only when the insert returns a row", async () => {
    m.prisma.$queryRaw.mockResolvedValueOnce([{ key: "k" }]);
    expect(await claimTransient("k", { a: 1 }, 1000)).toBe(true);
    m.prisma.$queryRaw.mockResolvedValueOnce([]);
    expect(await claimTransient("k", { a: 1 }, 1000)).toBe(false);
  });

  it("takes a value once", async () => {
    m.prisma.$queryRaw.mockResolvedValueOnce([{ value: { x: 1 } }]).mockResolvedValueOnce([]);
    expect(await takeTransient("k")).toEqual({ x: 1 });
    expect(await takeTransient("k")).toBeNull();
  });

  it("reads null for a missing or expired entry", async () => {
    m.prisma.transientEntry.findUnique.mockResolvedValueOnce({ key: "k", value: 1, expiresAt: new Date(Date.now() - 1) });
    expect(await getTransient("k")).toBeNull();
    m.prisma.transientEntry.findUnique.mockResolvedValueOnce(null);
    expect(await getTransient("k")).toBeNull();
    m.prisma.transientEntry.findUnique.mockResolvedValueOnce({ key: "k", value: 2, expiresAt: new Date(Date.now() + 60_000) });
    expect(await getTransient("k")).toBe(2);
  });

  it("upserts with the ttl as expiry", async () => {
    await putTransient("k", { y: 1 }, 5000);
    const arg = m.prisma.transientEntry.upsert.mock.calls[0][0];
    expect(arg.where).toEqual({ key: "k" });
    expect(arg.create.expiresAt.getTime()).toBeGreaterThan(Date.now() + 4000);
  });
  it("drops by key alone, or only while it still holds the owner's value", async () => {
    await dropTransient("k");
    expect(m.prisma.transientEntry.deleteMany).toHaveBeenCalledWith({ where: { key: "k" } });
    await dropTransient("k", "tok");
    expect(m.prisma.transientEntry.deleteMany).toHaveBeenCalledTimes(1);
    const [sql, ...values] = m.prisma.$executeRaw.mock.calls[0];
    expect((sql as string[]).join("?")).toMatch(/DELETE FROM "TransientEntry" WHERE "key" = \? AND "value" = \?::jsonb/);
    expect(values).toEqual(["k", JSON.stringify("tok")]);
  });

  it("reads many keys in one query and skips expired rows", async () => {
    m.prisma.transientEntry.findMany.mockResolvedValueOnce([
      { key: "a", value: { n: 1 }, expiresAt: new Date(Date.now() + 60_000) },
      { key: "b", value: { n: 2 }, expiresAt: new Date(Date.now() - 1) },
    ]);
    const got = await getTransients<{ n: number }>(["a", "b", "c"]);
    expect([...got]).toEqual([["a", { n: 1 }]]);
    expect(m.prisma.transientEntry.findMany).toHaveBeenCalledTimes(1);
    expect(m.prisma.transientEntry.findMany.mock.calls[0][0].where.key).toEqual({ in: ["a", "b", "c"] });
    expect((await getTransients([])).size).toBe(0);
    expect(m.prisma.transientEntry.findMany).toHaveBeenCalledTimes(1);
  });

  it("writes 500 entries in one statement, none for an empty list", async () => {
    const entries = Array.from({ length: 500 }, (_, i) => ({ key: `k${i}`, value: { i } }));
    await putTransients(entries, 5000);
    expect(m.prisma.$executeRaw).toHaveBeenCalledTimes(1);
    const [sql, , keys, values] = m.prisma.$executeRaw.mock.calls[0];
    expect((sql as string[]).join("?").replace(/\s+/g, " ")).toMatch(/INSERT INTO "TransientEntry".*unnest.*ON CONFLICT \("key"\) DO UPDATE/);
    expect(keys).toHaveLength(500);
    expect(values).toHaveLength(500);
    await putTransients([], 5000);
    expect(m.prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });
});
