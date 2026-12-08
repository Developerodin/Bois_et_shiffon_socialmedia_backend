import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ $executeRaw: vi.fn() }));
vi.mock("@/server/db/prisma", () => ({ prisma: db }));

import { touchLastActive } from "@/server/auth/last-active";

const NOW = Date.parse("2026-12-08T12:00:00Z");

describe("touchLastActive", () => {
  beforeEach(() => {
    db.$executeRaw.mockReset();
    db.$executeRaw.mockResolvedValue(1);
  });

  it("under an hour old: no query", () => {
    touchLastActive({ id: "m1", lastActiveAt: new Date(NOW - 59 * 60_000) }, NOW);
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it("an hour or more old: one guarded UPDATE", () => {
    touchLastActive({ id: "m1", lastActiveAt: new Date(NOW - 61 * 60_000) }, NOW);
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    const [sql, id] = db.$executeRaw.mock.calls[0]!;
    expect((sql as string[]).join("?")).toMatch(/UPDATE "WorkspaceMember" SET "lastActiveAt" = now\(\) WHERE "id" = \? AND \("lastActiveAt" IS NULL OR "lastActiveAt" < now\(\) - interval '1 hour'\)/);
    expect(id).toBe("m1");
  });

  it("never recorded: one UPDATE", () => {
    touchLastActive({ id: "m1", lastActiveAt: null }, NOW);
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("a failed write is logged, never thrown", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    db.$executeRaw.mockRejectedValue(new Error("down"));
    expect(() => touchLastActive({ id: "m1", lastActiveAt: null }, NOW)).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});
