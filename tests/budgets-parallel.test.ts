import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  adBudget: { findMany: vi.fn() }, dataSource: { findMany: vi.fn() }, shopOrder: { findFirst: vi.fn() },
  adDay: { groupBy: vi.fn() }, fxRate: { findMany: vi.fn() },
}));
vi.mock("@/server/db/prisma", () => ({ prisma: db }));

import { listBudgets } from "@/server/data/budgets";

/** listBudgets: which reads wait for which. */
const scope = { workspaceId: "w1", brandId: "b1" };
const settle = () => new Promise((r) => setTimeout(r));
const budget = (platform: string) => ({ platform, amount: new Prisma.Decimal(100), currency: "EUR", updatedAt: new Date("2026-10-01T00:00:00Z") });
const source = (kind: string) => ({ kind, status: "ACTIVE", externalId: `x-${kind}`, syncedThrough: new Date("2026-10-31T00:00:00Z"), lastResult: null, settings: { currency: "GBP" } });
const unhandled = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
  process.on("unhandledRejection", unhandled);
  db.adBudget.findMany.mockResolvedValue([]);
  db.dataSource.findMany.mockResolvedValue([]);
  db.shopOrder.findFirst.mockResolvedValue(null);
  db.adDay.groupBy.mockResolvedValue([]);
  db.fxRate.findMany.mockResolvedValue([]);
});
afterEach(async () => {
  await settle();
  vi.unstubAllEnvs();
  process.off("unhandledRejection", unhandled);
  expect(unhandled).not.toHaveBeenCalled();
});

describe("listBudgets, reads together", () => {
  it("reads the default currency while the budgets are read", async () => {
    let answer!: (v: unknown) => void;
    db.adBudget.findMany.mockImplementation(() => new Promise((done) => (answer = done)));
    db.shopOrder.findFirst.mockResolvedValue({ currency: "INR" });
    const out = listBudgets(scope, "2026-10");
    await settle();
    expect(db.dataSource.findMany).toHaveBeenCalledTimes(1);
    expect(db.shopOrder.findFirst).toHaveBeenCalledTimes(1);
    answer([]);
    expect(await out).toMatchObject({ budgets: [], pacing: [], defaultCurrency: "INR" });
  });

  it("the shop's order is read only when no ad account names a currency", async () => {
    db.dataSource.findMany.mockResolvedValue([source("META_ADS")]);
    expect((await listBudgets(scope, "2026-10")).defaultCurrency).toBe("GBP");
    expect(db.shopOrder.findFirst).not.toHaveBeenCalled();
  });

  it("paces the platforms together and keeps their order", async () => {
    db.adBudget.findMany.mockResolvedValue([budget("META"), budget("GOOGLE")]);
    db.dataSource.findMany.mockResolvedValue([source("META_ADS"), source("GOOGLE_ADS")]);
    const answers: ((v: unknown) => void)[] = [];
    db.adDay.groupBy.mockImplementation(() => new Promise((done) => answers.push(done)));
    const out = listBudgets(scope, "2026-10");
    await settle();
    expect(db.adDay.groupBy).toHaveBeenCalledTimes(2);
    answers.reverse().forEach((a) => a([])); // Google's answer first
    expect((await out).pacing.map((p) => [p.platform, p.state])).toEqual([["META", "ok"], ["GOOGLE", "ok"]]);
  });

  it("fails with the budgets read's own error when both reads fail", async () => {
    db.adBudget.findMany.mockRejectedValue(new Error("budgets"));
    db.dataSource.findMany.mockRejectedValue(new Error("sources"));
    await expect(listBudgets(scope, "2026-10")).rejects.toThrow("budgets");
  });
});
