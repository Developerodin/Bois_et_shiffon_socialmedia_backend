import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ $queryRaw: vi.fn(), $executeRaw: vi.fn(), integrationConnection: { findMany: vi.fn() } }));
vi.mock("@/server/db/prisma", () => ({ prisma: db }));
const client = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@/server/data/post-metrics", async (orig) => ({ ...(await orig<object>()), readPostMetrics: client.read }));
vi.mock("@/server/services/connections", async (orig) => ({ ...(await orig<object>()), accessToken: vi.fn(async () => "tok") }));
vi.mock("@/server/brand-zone", async (orig) => ({ ...(await orig<object>()), brandZone: vi.fn(async () => ({ timeZone: "UTC" })) }));

import { DUE_LIMIT, dueSql, syncPostMetrics } from "@/server/data/post-metric-sync";
import type { ConnectionToRead } from "@/server/data/post-metrics";

/** The decay the due-posts SQL is built from; the db test runs the same SQL against real rows. */
describe("dueSql", () => {
  const now = new Date("2026-11-23T06:00:00Z");

  it("reads daily to day 7, every 3 days to day 14, weekly to day 30, then in the first 3 days of each 30-day step to day 365", () => {
    const sql = dueSql(now);
    const ints = sql.values.filter((v) => typeof v === "number");
    // The day-365 index bound, the day-30 split, each CASE band (before, every) in order, then the step and its first days.
    expect(ints).toEqual([365, 30, 7, 1, 14, 3, 30, 7, 30 * 86_400, 3 * 86_400, 30 * 86_400]);
    expect(sql.sql).toMatch(/CASE WHEN [^]*THEN [^]*WHEN [^]*THEN [^]*WHEN [^]*THEN [^]*END/);
    expect(sql.sql).toContain(`m."readAt" IS NULL OR`);
  });

});

describe("syncPostMetrics", () => {
  const source = { source: { workspaceId: "w", brandId: "b" } as never };
  const facebook = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `a${i}`, old: true, connectionId: "c1", provider: "META", externalId: `p_${i}` }));
  async function run(due: number) {
    db.$queryRaw.mockReset().mockResolvedValue(facebook(due));
    db.integrationConnection.findMany.mockResolvedValue([{ id: "c1", provider: "META", status: "ACTIVE" }]);
    db.$executeRaw.mockImplementation(async () => Math.min(due, DUE_LIMIT));
    client.read.mockImplementation(async (conns: ConnectionToRead[]) =>
      conns.map((c) => ({ connectionId: c.connectionId, provider: c.provider, unread: [], posts: c.posts.map((p) => ({ attemptId: p.attemptId, ok: true, metrics: {} })) })));
    return syncPostMetrics(source);
  }

  it("a brand with more posts due than one run reads is partial, so the page says some days are still loading; exactly the limit isn't", async () => {
    expect(await run(DUE_LIMIT + 1)).toEqual({ count: DUE_LIMIT, reason: "partial" });
    expect(db.$queryRaw.mock.calls[0]).toContain(DUE_LIMIT + 1);
    expect((client.read.mock.calls.at(-1)![0] as ConnectionToRead[])[0]!.posts).toHaveLength(DUE_LIMIT);
    // Exactly the limit is all of them: read, and not partial.
    expect(await run(DUE_LIMIT)).toEqual({ count: DUE_LIMIT, reason: null });
    expect(await run(DUE_LIMIT - 1)).toEqual({ count: DUE_LIMIT - 1, reason: null });
  });
});
