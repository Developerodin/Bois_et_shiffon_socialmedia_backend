import { describe, expect, it, vi } from "vitest";
import type { DataSource, Prisma } from "@prisma/client";

vi.mock("@/server/db/prisma", () => ({ prisma: {} }));
import { switchSource } from "@/server/data/sources";

const WHERE = { workspaceId: "w1", brandId: "b1", kind: "SEARCH_CONSOLE" as const };
const row = (id: string, externalId: string, extra: Partial<DataSource> = {}) => ({ id, externalId, status: "ACTIVE", connectionId: "c1", ...extra }) as DataSource;

/** A transaction that holds `rows` and records every write. */
function fakeTx(rows: DataSource[]) {
  const tx = {
    dataSource: {
      findMany: vi.fn(async ({ where }: { where: { externalId: { not: string } } }) => rows.filter((r) => r.externalId !== where.externalId.not && r.status !== "OFF")),
      updateMany: vi.fn(async () => ({ count: 0 })),
      findFirst: vi.fn(async ({ where }: { where: { externalId: string } }) => rows.find((r) => r.externalId === where.externalId) ?? null),
      upsert: vi.fn(async ({ create }: { create: object }) => ({ id: "new", ...create })),
    },
    job: { deleteMany: vi.fn(async () => ({ count: 0 })) },
  };
  return tx;
}
const dropped = (tx: ReturnType<typeof fakeTx>) =>
  (tx.job.deleteMany.mock.calls as unknown as [{ where: { idempotencyKey: { startsWith: string } } }][]).map(([a]) => a.where.idempotencyKey.startsWith);
const fields = () => ({ connectionId: "c1", label: "site", settings: { a: 1 } });

describe("switchSource", () => {
  it("the same live source writes nothing", async () => {
    const tx = fakeTx([row("s1", "x")]);
    const out = await switchSource(tx as unknown as Prisma.TransactionClient, WHERE, "x", (s) => s.status !== "OFF" && s.connectionId === "c1", fields);
    expect(out).toMatchObject({ changed: false, others: [], source: { id: "s1" } });
    expect(tx.dataSource.updateMany).toHaveBeenCalledWith({ where: { ...WHERE, externalId: { not: "x" }, status: { not: "OFF" } }, data: { status: "OFF" } });
    expect(tx.dataSource.upsert).not.toHaveBeenCalled();
    expect(tx.job.deleteMany).not.toHaveBeenCalled();
  });

  it("turns the others OFF and drops their queued windows, then restarts its own with its windows dropped", async () => {
    const tx = fakeTx([row("s1", "x", { connectionId: "old" }), row("s2", "y"), row("s3", "z", { status: "OFF" })]);
    const isSame = vi.fn((s: DataSource) => s.connectionId === "c1");
    const out = await switchSource(tx as unknown as Prisma.TransactionClient, WHERE, "x", isSame, fields);
    expect(out.changed).toBe(true);
    expect(out.others.map((o) => o.id)).toEqual(["s2"]);
    expect(out.existing?.id).toBe("s1");
    expect(isSame).toHaveBeenCalledWith(expect.objectContaining({ id: "s1" }));
    expect(tx.dataSource.updateMany).toHaveBeenCalledWith({ where: { ...WHERE, externalId: { not: "x" }, status: { not: "OFF" } }, data: { status: "OFF" } });
    expect(dropped(tx)).toEqual(["data:s2:backfill:", expect.stringContaining("s2"), "data:s1:backfill:", expect.stringContaining("s1")]);
    const data = { connectionId: "c1", label: "site", settings: { a: 1 }, status: "ACTIVE", syncedThrough: null };
    expect(tx.dataSource.upsert).toHaveBeenCalledWith({
      where: { brandId_kind_externalId: { brandId: "b1", kind: "SEARCH_CONSOLE", externalId: "x" } },
      create: { ...WHERE, externalId: "x", ...data },
      update: data,
    });
  });

  it("a new source is created, and fields sees no existing row", async () => {
    const tx = fakeTx([]);
    const f = vi.fn(fields);
    const out = await switchSource(tx as unknown as Prisma.TransactionClient, WHERE, "x", () => true, f);
    expect(out).toMatchObject({ changed: true, existing: null, others: [] });
    expect(f).toHaveBeenCalledWith(null);
    expect(tx.job.deleteMany).not.toHaveBeenCalled();
  });
});
