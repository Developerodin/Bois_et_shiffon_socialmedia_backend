import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/usage/fx", () => ({ usdInrRate: async () => null }));

import type { AdminCredits, AdminSpend } from "@/shared";
import { GET as creditsRoute } from "@/app/api/v1/admin/credits/route";
import { GET as spendRoute } from "@/app/api/v1/admin/spend/route";
import { addDays, utcToday } from "@/server/data/sources";
import { prisma } from "@/server/db/prisma";
import { planUse } from "@/server/services/subscriptions";

/** Two workspaces and the test set; the range is the last 10 days, the one before it 10 more. */
const today = utcToday();
const from = addDays(today, -9);
const RANGE = `from=${from}&to=${today}`;
const start = new Date(`${from}T00:00:00Z`);
const justBefore = new Date(+start - 1);
/** 12:00 UTC, `n` days ago (today: its first second, so it is never in the future). */
const daysAgo = (n: number) => new Date(`${addDays(today, -n)}T${n ? "12" : "00"}:00:00Z`);

const get = async <T>(route: (r: Request) => Promise<Response>, path: string) => {
  const res = await route(new Request(`http://x/api/v1/admin/${path}`));
  expect(res.status).toBe(200);
  return (await res.json()) as T;
};
const spend = (q = RANGE) => get<AdminSpend>(spendRoute, `spend?${q}`);
const credits = (q = RANGE) => get<AdminCredits>(creditsRoute, `credits?${q}`);

const call = (workspaceId: string, createdAt: Date, costUsd: number | null, extra: object = {}) =>
  prisma.aiWorkflowRun.create({ data: { workspaceId, brandId: "b", workflowId: "t", promptVersion: "1", provider: "openai", model: "gpt", status: "SUCCEEDED", costUsd, createdAt, ...extra } });
const entry = (workspaceId: string, createdAt: Date, delta: number, reason: string, refId?: string) => prisma.creditEntry.create({ data: { workspaceId, createdAt, delta, reason, refId } });

let admin = "";
beforeAll(async () => {
  admin = (await prisma.user.create({ data: { email: "spend-admin@x.test", status: "ACTIVE", isPlatformAdmin: true } })).id;
  for (const id of ["a", "b"]) await prisma.workspace.create({ data: { id, name: id.toUpperCase(), slug: id, createdAt: daysAgo(60) } });

  await call("a", daysAgo(0), 1);
  await call("a", start, 2);
  await call("a", justBefore, 4);
  await call("b", daysAgo(3), 3);
  await call("eval", daysAgo(3), 50);
  await prisma.apiCall.create({ data: { workspaceId: "a", provider: "google", operation: "places", status: "OK", costUsd: 0.5, createdAt: daysAgo(2) } });
  // From before costs were stored; the last three are none of "no cost was recorded for an answer".
  const old = new Date("2026-10-20T12:00:00Z");
  await call("a", old, null);
  await call("b", old, null);
  await call("a", old, null, { status: "FAILED" });
  await call("a", old, null, { model: "mock" });
  await call("a", daysAgo(1), null);

  await entry("a", daysAgo(19), 20, "initial-grant", "initial");
  await entry("a", justBefore, -10, "site-audit", "c0");
  await entry("a", daysAgo(4), -10, "site-audit", "c1");
  await entry("a", daysAgo(4), -5, "agent-run:planner", "c2");
  await entry("a", daysAgo(3), -5, "agent-run:planner", "c3");
  await entry("a", daysAgo(2), 5, "refund", "c3");
  await entry("b", daysAgo(2), 0, "site-audit", "c4");
  const plan = await prisma.subscription.create({ data: { workspaceId: "a", planId: "starter", periodStart: start, periodEnd: daysAgo(-20) } });
  await entry("a", start, 60, "plan-credits", `${plan.id}:starter:${from}`);
});
beforeEach(() => {
  who.userId = admin;
});
afterEach(() => vi.unstubAllEnvs());

describe("GET /admin/spend over a range", () => {
  it("sums whole days, both ends included, against as many days before", async () => {
    const s = await spend();
    expect(s.range).toEqual({ from, to: today });
    expect(s).toMatchObject({ aiUsd: 6, apiUsd: 0.5, calls: 4, apiCalls: 1 });
    expect(s.change).toEqual({ usd: { value: 6.5, previous: 4, changePct: 62.5 }, calls: { value: 4, previous: 1, changePct: 300 }, apiCalls: { value: 1, previous: 0, changePct: "new" } });
    expect(s.days).toHaveLength(10);
    expect(s.days[0]).toMatchObject({ day: from, aiUsd: 2, calls: 1 });
    expect(s.days.at(-1)).toMatchObject({ day: today, aiUsd: 1 });
  });

  it("adds the test runs to both periods when asked, and narrows both to one workspace", async () => {
    expect((await spend(`${RANGE}&tests=1`)).aiUsd).toBe(56);
    expect((await spend(`${RANGE}&workspaceId=b`)).change!.usd).toEqual({ value: 3, previous: 0, changePct: "new" });
  });

  it("counts the calls without a recorded cost only where the period holds them", async () => {
    expect((await spend()).unpriced).toBe(1); // a model without a price, long after costs were first stored
    expect((await spend("from=2026-10-20&to=2026-10-20")).unpriced).toBe(2);
    expect((await spend("days=all")).unpriced).toBe(3);
    expect((await spend("days=all&workspaceId=b")).unpriced).toBe(1);
  });

  it("compares no spend with a period that holds calls without a recorded cost, only counts", async () => {
    const { change } = await spend("from=2026-10-21&to=2026-10-21");
    expect(change!.usd).toEqual({ value: 0, previous: 0, changePct: null });
    expect(change!.calls).toEqual({ value: 0, previous: 4, changePct: -100 });
    // Only a failed call before: it had nothing to cost.
    const { id } = await call("b", new Date("2026-10-10T12:00:00Z"), null, { status: "FAILED" });
    expect((await spend("from=2026-10-11&to=2026-10-11&workspaceId=b")).change!.usd.changePct).toBe(0);
    await prisma.aiWorkflowRun.delete({ where: { id } });
  });

  it("starts all time at the first day with a call", async () => {
    const s = await spend("days=all");
    expect(s).toMatchObject({ range: null, change: null });
    expect(s.days[0]!.day).toBe("2026-10-20");
    expect(s.days.at(-1)!.day).toBe(today);
  });
});

describe("GET /admin/credits", () => {
  it("leaves out a refunded charge and its refund, and compares with the period before", async () => {
    const c = await credits();
    expect(c).toMatchObject({ added: 60, used: 15, uses: 3 });
    expect(c.change).toEqual({ added: { value: 60, previous: 20, changePct: 200 }, used: { value: 15, previous: 10, changePct: 50 } });
    expect(c.byReason).toEqual([{ reason: "site-audit", used: 10, uses: 2 }, { reason: "agent-run:planner", used: 5, uses: 1 }]);
    expect(c.bySource).toEqual([{ reason: "plan-credits", added: 60 }]);
    expect(c.days).toHaveLength(10);
    expect(c.days.filter((d) => d.value)).toEqual([{ day: addDays(today, -4), value: 15 }]);
  });

  it("says the same as the plan's own figures for the plan's period", async () => {
    const plan = (await planUse(["a"])).get("a")!;
    const c = await credits(`${RANGE}&workspaceId=a`);
    expect({ granted: c.added, spent: c.used }).toEqual({ granted: plan.granted, spent: plan.spent });
  });

  it("lists workspaces by what they used, with today's balance and who is unlimited", async () => {
    vi.stubEnv("UNLIMITED_CREDIT_WORKSPACES", "b");
    expect((await credits()).byWorkspace).toEqual([
      { id: "a", name: "A", added: 60, used: 15, uses: 2, balance: 55, unlimited: false },
      { id: "b", name: "B", added: 0, used: 0, uses: 1, balance: 0, unlimited: true },
    ]);
  });

  it("narrows to one workspace, and covers all time", async () => {
    expect(await credits(`${RANGE}&workspaceId=b`)).toMatchObject({ added: 0, used: 0, uses: 1, byWorkspace: [] });
    const all = await credits("days=all");
    expect(all).toMatchObject({ range: null, change: null, added: 80, used: 25 });
    expect(all.days[0]!.day).toBe(addDays(today, -19));
  });

  it("refuses dates it can't take, and records nothing for them", async () => {
    await prisma.auditEvent.deleteMany();
    const res = await creditsRoute(new Request(`http://x/api/v1/admin/credits?from=${today}&to=${from}&workspaceId=a`));
    expect(res.status).toBe(422);
    expect(await prisma.auditEvent.count()).toBe(0);
  });
});
