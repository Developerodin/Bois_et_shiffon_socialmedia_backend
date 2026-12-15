import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/usage/fx", () => ({ usdInrRate: async () => null }));

import type { AdminHealth, AdminLogsResponse, AdminOverview, AdminTrend } from "@/shared";
import { GET as healthRoute } from "@/app/api/v1/admin/health/route";
import { GET as logsRoute } from "@/app/api/v1/admin/logs/route";
import { GET as overviewRoute } from "@/app/api/v1/admin/overview/route";
import { GET as trendRoute } from "@/app/api/v1/admin/overview/trend/route";
import { addDays, utcToday } from "@/server/data/sources";
import { prisma } from "@/server/db/prisma";
import { readEmail, readJobs } from "@/server/services/platform-health";
import { clearTtlCache } from "@/server/usage/ttl-cache";

/** Two workspaces, the test set and one account of every kind; the range is the last 10 days, the one before it 10 more. */
const today = utcToday();
const from = addDays(today, -9);
const RANGE = `from=${from}&to=${today}`;
/** 12:00 UTC, `n` days ago (today: its first second, so it is never in the future). */
const daysAgo = (n: number) => new Date(`${addDays(today, -n)}T${n ? "12" : "00"}:00:00Z`);
const body = async <T>(route: (r: Request) => Promise<Response>, path: string) => {
  const res = await route(new Request(`http://x/api/v1/admin/${path}`));
  expect(res.status).toBe(200);
  return (await res.json()) as T;
};
const overview = (q = RANGE) => body<AdminOverview>(overviewRoute, `overview?${q}`);
const trend = (q: string) => body<AdminTrend>(trendRoute, `overview/trend?${q}`);

const call = (workspaceId: string, createdAt: Date, costUsd: number | null, extra: object = {}) =>
  prisma.aiWorkflowRun.create({ data: { workspaceId, brandId: "b", workflowId: "t", promptVersion: "1", provider: "openai", model: "gpt", status: "SUCCEEDED", inputTokens: 10, outputTokens: 5, costUsd, createdAt, ...extra } });
const person = (email: string, createdAt: Date, extra: object = {}) => prisma.user.create({ data: { email, status: "ACTIVE", createdAt, ...extra } });
const audit = (workspaceId: string | null, action: string, createdAt: Date) => prisma.auditEvent.create({ data: { workspaceId, action, entityType: "X", entityId: "x", createdAt } });

let admin = "";
let olive = "";
beforeAll(async () => {
  admin = (await person("admin@x.test", daysAgo(40), { isPlatformAdmin: true })).id;
  olive = (await person("olive@x.test", daysAgo(40))).id;
  await person("new@x.test", daysAgo(0));
  await person("edge@x.test", new Date(`${from}T00:00:00Z`)); // the range's first moment: not there before
  await person("invited@x.test", daysAgo(40), { status: "INVITED" });
  await person("disabled@x.test", daysAgo(40), { status: "DISABLED" });
  await person("deleted@x.test", daysAgo(40), { deletedAt: daysAgo(3) });
  await prisma.workspace.create({ data: { id: "old", name: "Old", slug: "old", createdAt: daysAgo(40), members: { create: { userId: olive } }, subscription: { create: { planId: "starter", periodStart: daysAgo(5), periodEnd: daysAgo(-25) } } } });
  await prisma.workspace.create({ data: { id: "new", name: "New", slug: "new", createdAt: daysAgo(2), subscription: { create: { planId: "professional", status: "CANCELED", periodStart: daysAgo(2), periodEnd: daysAgo(-28) } } } });
  await call("old", daysAgo(0), 1);
  await call("old", new Date(`${from}T00:00:00Z`), 2);
  await call("old", new Date(+new Date(`${from}T00:00:00Z`) - 1), 4); // the period before, its last moment
  await call("old", daysAgo(30), 8);
  await call("new", daysAgo(1), 5, { status: "FAILED" });
  await call("gone", daysAgo(1), 16); // a deleted workspace's
  await call("eval", daysAgo(1), 100);
  await call("eval", daysAgo(30), 50);
  await prisma.apiCall.createMany({ data: [{ workspaceId: "old", createdAt: daysAgo(1), costUsd: 3 }, { workspaceId: "old", createdAt: daysAgo(30), costUsd: 7 }, { workspaceId: null, createdAt: daysAgo(1), costUsd: 9 }].map((a) => ({ ...a, provider: "google", operation: "geo", status: "OK" })) });
  await audit("new", "content.created", daysAgo(0));
  await prisma.pageView.createMany({
    data: [[olive, 1], [olive, 1], ["left", 1], [admin, 1], [olive, 3], [olive, 179]].map(([userId, n]) => ({ userId: userId as string, createdAt: daysAgo(n as number), platform: "web", path: "/" })),
  });
});
beforeEach(() => {
  who.userId = admin;
  clearTtlCache();
});

describe("GET /admin/overview", () => {
  it("counts totals at the end of each period and sums flows over it", async () => {
    const o = await overview();
    expect(o.range).toEqual({ from, to: today });
    expect(o.previous).toEqual({ from: addDays(from, -10), to: addDays(from, -1) });
    expect(o.figures).toEqual({
      workspaces: { value: 2, previous: 1, changePct: 100 },
      // olive, new and edge now; olive and the since deleted account then.
      users: { value: 3, previous: 2, changePct: 50 },
      aiCalls: { value: 4, previous: 1, changePct: 300 },
      aiUsd: { value: 24, previous: 4, changePct: 500 },
      revenue: null,
    });
  });

  it("compares no AI spend with a period that holds calls without a recorded cost", async () => {
    const { id } = await call("old", new Date(`${addDays(from, -2)}T12:00:00Z`), null);
    const { figures } = await overview();
    expect(figures.aiUsd).toEqual({ value: 24, previous: 4, changePct: null });
    expect(figures.aiCalls).toEqual({ value: 4, previous: 2, changePct: 100 });
    await prisma.aiWorkflowRun.delete({ where: { id } });
  });

  it("counts as of a range's end when it is in the past", async () => {
    const { figures, topWorkspaces } = await overview(`from=${addDays(today, -20)}&to=${addDays(today, -4)}`);
    expect(figures.workspaces).toEqual({ value: 1, previous: 1, changePct: 0 });
    expect(figures.users.value).toBe(3); // olive, edge and the account deleted a day later
    // Nothing from the days after the range.
    expect(figures.aiCalls).toEqual({ value: 2, previous: 1, changePct: 100 });
    expect(figures.aiUsd).toEqual({ value: 6, previous: 8, changePct: -25 });
    expect(topWorkspaces).toMatchObject([{ id: "old", aiCalls: 2, usd: 6 }]);
  });

  it("lists the costliest workspaces with their active plan, without the test set or a deleted one", async () => {
    const { topWorkspaces } = await overview();
    expect(topWorkspaces).toMatchObject([
      { id: "old", name: "Old", plan: "starter", members: 1, aiCalls: 2, usd: 6, lastActive: daysAgo(0).toISOString() },
      { id: "new", plan: null, members: 0, aiCalls: 1, usd: 5 },
    ]);
  });

  it("an admin's visit or a plan change doesn't make a workspace active; a customer's action does", async () => {
    const seen = async () => { clearTtlCache(); return (await overview()).topWorkspaces.find((w) => w.id === "old")!.lastActive; };
    const before = await seen();
    const later = new Date(+daysAgo(0) + 1_000);
    await audit("old", "platform.workspace_viewed", later);
    await audit("old", "plan.set", later);
    expect(await seen()).toBe(before);
    const { id } = await audit("old", "auth.login", later);
    expect(await seen()).toBe(later.toISOString());
    await prisma.auditEvent.delete({ where: { id } });
  });

  it("keeps what the page before the date range reads", async () => {
    const o = await overview();
    expect(o).toMatchObject({ users: 3, workspaceCount: 2, unpriced: 0, usdInr: null });
    expect(o.customers).toMatchObject({ aiUsd30: 8, apiUsd30: 3, calls30: 3, apiCalls30: 1, aiUsd: 20, apiUsd: 10, calls: 5, apiCalls: 2, tokens: 75 });
    expect(o.tests).toMatchObject({ aiUsd30: 100, apiUsd30: 0, calls30: 1, aiUsd: 150 });
    expect(o.top[0]).toMatchObject({ id: "old", name: "Old", spend: { aiUsd30: 3, apiUsd30: 3, calls30: 2, aiUsd: 15, apiUsd: 10 }, lastActive: daysAgo(0).toISOString() });
  });

  it("counts calls with no stored cost only from before costs were stored", async () => {
    const rows = [await call("old", new Date("2026-10-29T12:00:00Z"), null), await call("old", new Date("2026-10-30T12:00:00Z"), null)];
    expect((await overview()).unpriced).toBe(1);
    await prisma.aiWorkflowRun.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
  });

  it("brings the newest 8 audit entries as the log shows them, never cached", async () => {
    for (let i = 0; i < 9; i++) await audit(null, `auth.login`, new Date(+daysAgo(0) + 5_000 + i));
    await overview();
    await audit("new", "content.approved", new Date(+daysAgo(0) + 9_000));
    const { recent } = await overview();
    const log = await body<AdminLogsResponse>(logsRoute, "logs?days=all");
    expect(recent).toHaveLength(8);
    expect(recent[0]).toMatchObject({ action: "content.approved", workspace: "New" });
    expect(recent).toEqual(log.rows.slice(0, 8));
  });

  it("refuses a range it can't take", async () => {
    for (const route of [overviewRoute, trendRoute]) for (const q of [`from=${from}`, `from=${today}&to=${addDays(today, 1)}`, `from=${addDays(today, -366)}&to=${today}`, "from=2026-13-01&to=2026-13-02"]) {
      expect((await route(new Request(`http://x/?${q}`))).status, q).toBe(422);
    }
  });

  it("computes nothing for a non-admin, and once for admins within a minute", async () => {
    const reads = vi.spyOn(prisma, "$queryRaw");
    who.userId = olive;
    for (const route of [overviewRoute, trendRoute, healthRoute]) expect((await route(new Request(`http://x/?${RANGE}`))).status).toBe(404);
    expect(reads).not.toHaveBeenCalled();
    who.userId = admin;
    await Promise.all([overview(), overview()]);
    const first = reads.mock.calls.length;
    expect(first).toBeGreaterThan(0);
    await overview();
    expect(reads).toHaveBeenCalledTimes(first);
    reads.mockRestore();
  });
});

describe("GET /admin/overview/trend", () => {
  const values = (t: AdminTrend) => t.days.map((d) => d.value);

  it("has every day of the range, empty ones as 0, without the test set", async () => {
    const t = await trend(`metric=ai&${RANGE}`);
    expect(t).toMatchObject({ metric: "ai", range: { from, to: today }, note: null });
    expect(t.days.map((d) => d.day)).toEqual(Array.from({ length: 10 }, (_, i) => addDays(from, i)));
    expect(values(t)).toEqual([1, 0, 0, 0, 0, 0, 0, 0, 2, 1]);
  });

  it("counts people a day once, admins left out", async () => {
    expect(values(await trend(`metric=active&${RANGE}`))).toEqual([0, 0, 0, 0, 0, 0, 1, 0, 2, 0]);
  });

  it("starts active users where page views begin, and says so", async () => {
    const t = await trend(`metric=active&from=${addDays(today, -200)}&to=${today}`);
    expect(t.range.from).toBe(addDays(today, -179));
    expect(t.days).toHaveLength(180);
    expect(t.days[0]!.value).toBe(1);
    expect(t.note).toContain("180 days");
    const gone = await trend(`metric=active&from=${addDays(today, -300)}&to=${addDays(today, -250)}`);
    expect(gone.days).toEqual([]);
    expect(gone.note).toContain("180 days");
    expect((await trend(`metric=ai&from=${addDays(today, -200)}&to=${today}`)).days).toHaveLength(201);
  });

  it("adds workspaces up from those before the range", async () => {
    expect(values(await trend(`metric=workspaces&${RANGE}`))).toEqual([1, 1, 1, 1, 1, 1, 1, 2, 2, 2]);
  });

  it("takes an unknown metric as AI calls", async () => {
    expect((await trend("metric=nope")).metric).toBe("ai");
  });
});

describe("GET /admin/health", () => {
  const row = async (key: string) => { clearTtlCache(); return (await body<AdminHealth>(healthRoute, "health")).rows.find((r) => r.key === key)!; };
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await prisma.workerBeat.deleteMany();
    await prisma.job.deleteMany();
    await prisma.emailOutbox.deleteMany();
  });

  it("the database answers; unreachable storage is down without its address", async () => {
    expect((await row("database")).status).not.toBe("unknown");
    expect(await row("storage")).toMatchObject({ status: "down", detail: expect.stringMatching(/^Storage (not reachable|did not answer in time)/) });
  });

  it("adds up more than 2 GB of uploads", async () => {
    await prisma.mediaUpload.createMany({ data: [1, 2].map((n) => ({ workspaceId: "old", brandId: "b", key: `k${n}`, kind: "video", status: "VERIFIED", bytes: 2_000_000_000, createdBy: olive })) });
    expect((await row("storage")).detail).toContain("4.0 GB of uploads and task files");
  });

  it("no beat, or no table yet, is unknown", async () => {
    expect(await row("jobs")).toMatchObject({ status: "unknown", detail: expect.stringContaining("Worker not reporting yet") });
    await prisma.$executeRaw`ALTER TABLE "WorkerBeat" RENAME TO "WorkerBeat_gone"`;
    try {
      expect(await row("jobs")).toMatchObject({ status: "unknown", detail: expect.stringContaining("Worker not reporting yet") });
    } finally {
      await prisma.$executeRaw`ALTER TABLE "WorkerBeat_gone" RENAME TO "WorkerBeat"`;
    }
  });

  it("an old beat is down, a fresh one beside it isn't", async () => {
    await prisma.job.create({ data: { type: "x", payload: {}, status: "COMPLETED", idempotencyKey: `daily-sweep:${utcToday()}` } });
    await prisma.workerBeat.create({ data: { instance: "old", lastBeatAt: new Date(Date.now() - 600_000), loops: 4 } });
    expect(await row("jobs")).toMatchObject({ status: "down", detail: expect.stringContaining("last seen 10 minutes ago") });
    await prisma.workerBeat.create({ data: { instance: "new", lastBeatAt: new Date(), loops: 4 } });
    expect(await row("jobs")).toMatchObject({ status: "ok", detail: expect.stringContaining("1 worker running") });
  });

  it("reads the queue: what is due, cut off, given up, and the day's run", async () => {
    const now = new Date();
    const at = (min: number) => new Date(+now + min * 60_000);
    const job = (data: object) => ({ type: "x", payload: {}, ...data });
    await prisma.job.createMany({
      data: [
        job({ runAt: at(-20) }), job({ runAt: at(-1) }), job({ runAt: at(30) }),
        job({ status: "RUNNING", leasedUntil: at(-1) }), job({ status: "RUNNING", leasedUntil: at(4) }),
        job({ status: "DEAD_LETTER" }), job({ status: "DEAD_LETTER", updatedAt: at(-25 * 60) }),
      ],
    });
    expect(await readJobs(now)).toMatchObject({ due: 2, limited: 0, oldestDue: at(-20), stuck: 1, dead: 1, sweep: null });
    await prisma.job.create({ data: { type: "x", payload: {}, status: "RUNNING", leasedUntil: at(4), idempotencyKey: `daily-sweep:${now.toISOString().slice(0, 10)}` } });
    expect((await readJobs(now)).sweep).toBe("RUNNING");
  });

  it("jobs held back by the queue's own limits don't make a working worker look down", async () => {
    const at = (min: number) => new Date(Date.now() + min * 60_000);
    await prisma.workerBeat.create({ data: { instance: "w", lastBeatAt: new Date(), loops: 4 } });
    const job = (type: string, data: object = {}) => ({ type, payload: {}, runAt: at(-16), ...data });
    await prisma.job.createMany({ data: [job("x", { status: "COMPLETED", idempotencyKey: `daily-sweep:${utcToday()}` }), job("catalog.pages", { status: "RUNNING", leasedUntil: at(4) }), ...["catalog.pages", "seo.links", "digest.build", "data.sync"].map((t) => job(t))] });
    expect(await readJobs()).toMatchObject({ due: 0, limited: 4, oldestDue: null });
    expect(await row("jobs")).toMatchObject({ status: "ok", detail: expect.stringContaining("4 more waiting their turn") });
    await prisma.job.create({ data: job("email.send") });
    expect((await row("jobs")).status).toBe("down");
  });

  it("a check that runs out of time leaves no query behind in the database", async () => {
    let unlock!: () => void;
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => { locked = r; });
    const held = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`LOCK TABLE "Job" IN ACCESS EXCLUSIVE MODE`;
      locked();
      await new Promise<void>((r) => { unlock = r; });
    }, { timeout: 20_000 });
    await isLocked;
    try {
      expect(await row("jobs")).toMatchObject({ status: "unknown", detail: "The check took too long" });
      await new Promise((r) => setTimeout(r, 500));
      const left = await prisma.$queryRaw<unknown[]>`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      expect(left).toEqual([]);
    } finally {
      unlock();
      await held;
    }
    expect(await prisma.$queryRaw`SHOW statement_timeout`).toEqual([{ statement_timeout: "0" }]);
  });

  it("AI leaves out the test set and the mock model", async () => {
    const now = new Date();
    const made = [await call("old", now, 1, { latencyMs: 1_500 }), await call("old", now, 1, { status: "FELL_BACK", latencyMs: 500 }), await call("eval", now, 1, { status: "FAILED" }), await call("old", now, 1, { status: "FAILED", model: "mock" })];
    const r = await row("ai");
    await prisma.aiWorkflowRun.deleteMany({ where: { id: { in: made.map((c) => c.id) } } });
    expect(r).toMatchObject({ status: "ok", detail: expect.stringMatching(/in the last hour\. 0 failed\. 1 moved on to a backup model/) });
  });

  it("reads the outbox", async () => {
    const mail = (status: "PENDING" | "FAILED" | "NOT_CONFIGURED" | "SENT", minutes: number) => ({ to: "a@x.test", subject: "s", text: "t", status, createdAt: new Date(Date.now() - minutes * 60_000) });
    await prisma.emailOutbox.createMany({ data: [mail("PENDING", 11), mail("PENDING", 9), mail("FAILED", 60), mail("FAILED", 25 * 60), mail("NOT_CONFIGURED", 60), mail("SENT", 60)] });
    expect(await readEmail()).toEqual({ waiting: 1, failed: 1, notConfigured: 1 });
    expect((await row("email")).status).toBe("warn");
  });
});
