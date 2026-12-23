import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db/prisma";
import type { PermissionKey } from "@/server/auth/permissions.catalog";
import { taskViewer } from "@/server/tasks/access";
import { clearFindings, fileFindingTasks, taskFromFinding, tasksFromReport } from "@/server/seo/finding-tasks";

/** Make-task races and the clear job against a real Postgres: the partial unique index and the status re-check. */
let scope: { workspaceId: string; brandId: string; userId: string; perms: Set<PermissionKey>; clientReviewer: boolean };
let reportId: string;
let laterReportId: string;

beforeAll(async () => {
  const ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-finding-tasks" } })).id;
  const brandId = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  const userId = (await prisma.user.create({ data: { email: "manager@finding-tasks.test" } })).id;
  scope = { workspaceId: ws, brandId, userId, perms: new Set(["brand.read", "tasks.read", "tasks.manage"]), clientReviewer: false };
  const finding = { id: "title-missing", category: "On-page", severity: "high", title: "Pages without a title", detail: "d", fix: "f", urls: ["https://x.com/a"] };
  const base = { workspaceId: ws, brandId, kind: "SEO" as const, score: 50, summary: "s" };
  reportId = (await prisma.auditReport.create({ data: { ...base, findings: [finding], metrics: { pagesChecked: ["https://x.com/a"] } } })).id;
  laterReportId = (await prisma.auditReport.create({ data: { ...base, findings: [], metrics: { pagesChecked: ["https://x.com/a"] } } })).id;
});

afterEach(() => vi.restoreAllMocks());

describe("make a task from a finding", () => {
  it("concurrent make-task returns one", async () => {
    const v = taskViewer(scope);
    const [a, b] = await Promise.all([taskFromFinding(scope, v, reportId, "title-missing"), taskFromFinding(scope, v, reportId, "title-missing")]);
    expect(a.task.id).toBe(b.task.id);
    expect(await prisma.task.count({ where: { brandId: scope.brandId, findingId: "title-missing" } })).toBe(1);
  });

  it("someone else without tasks.all gets 409 task.findingTaken, not the task; with tasks.all, the task", async () => {
    const other = (await prisma.user.create({ data: { email: "other@finding-tasks.test" } })).id;
    const s = { ...scope, userId: other };
    await expect(taskFromFinding(s, taskViewer(s), reportId, "title-missing")).rejects.toMatchObject({ status: 409, code: "task.findingTaken" });
    const admin = { ...s, perms: new Set([...s.perms, "tasks.all" as const]) };
    expect(await taskFromFinding(admin, taskViewer(admin), reportId, "title-missing")).toMatchObject({ existed: true });
  });
});

describe("clear job", () => {
  it("task moved to review mid-job is not closed, and is told it stays in review", async () => {
    const task = await prisma.task.findFirstOrThrow({ where: { brandId: scope.brandId, findingId: "title-missing" } });
    const original = prisma.$transaction.bind(prisma);
    // The candidates are read before this transaction opens: move the task to review in between.
    vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (...args: Parameters<typeof original>) => {
      await prisma.task.update({ where: { id: task.id }, data: { status: "IN_REVIEW", reviewerId: scope.userId } });
      return original(...args);
    }) as typeof prisma.$transaction);
    await clearFindings({ workspaceId: scope.workspaceId, brandId: scope.brandId, reportId: laterReportId });
    const after = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(after.status).toBe("IN_REVIEW");
    expect(after.findingClearedAt).toBeNull();
    expect(await prisma.auditEvent.count({ where: { entityId: task.id, action: "task.cleared-by-audit" } })).toBe(0);
    // Re-read under the lock: the comment matches what the task is now.
    const comments = await prisma.taskComment.findMany({ where: { taskId: task.id } });
    expect(comments.map((c) => c.body)).toEqual([expect.stringContaining("It stays in review until the reviewer decides.")]);
  });

  it("closes the task once the finding is gone and its page was re-read", async () => {
    const task = await prisma.task.findFirstOrThrow({ where: { brandId: scope.brandId, findingId: "title-missing" } });
    await prisma.taskComment.deleteMany({ where: { taskId: task.id } });
    await prisma.task.update({ where: { id: task.id }, data: { status: "TODO", reviewerId: null, blockedReason: "waiting", blockedOnId: scope.userId } });
    await clearFindings({ workspaceId: scope.workspaceId, brandId: scope.brandId, reportId: laterReportId });
    const after = await prisma.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(after).toMatchObject({ status: "DONE", blockedReason: null, blockedOnId: null });
    expect(after.findingClearedAt).not.toBeNull();
    expect(await prisma.taskComment.count({ where: { taskId: task.id, kind: "SYSTEM" } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { entityId: task.id, action: "task.cleared-by-audit" } })).toBe(1);
  });
});

describe("tasks from a report", () => {
  let brandId: string;
  let runId: string;
  let at = Date.parse("2026-11-01T06:00:00Z");
  const f = (id: string, o: Record<string, unknown> = {}) => ({ id, category: "On-page", severity: "high", title: `Fix ${id}`, detail: "d", fix: "f", ...o });
  /** A report, each one newer than the last. */
  const save = async (kind: "SEO" | "GEO", findings: object[], agentRunId: string | null = runId, metrics: object = {}) =>
    (await prisma.auditReport.create({ data: { workspaceId: scope.workspaceId, brandId, kind, score: 50, summary: "s", findings, metrics, agentRunId, createdAt: new Date((at += 3_600_000)) } })).id;
  const run = (reportId: string) => tasksFromReport({ workspaceId: scope.workspaceId, brandId, reportId });
  const tasksOf = (findingId: string) => prisma.task.findMany({ where: { brandId, findingId }, orderBy: { createdAt: "asc" } });

  beforeAll(async () => {
    brandId = (await prisma.brand.create({ data: { workspaceId: scope.workspaceId, slug: "from-report", displayName: "R" } })).id;
    runId = (await prisma.agentRun.create({ data: { workspaceId: scope.workspaceId, brandId, agentKey: "seo", trigger: "manual", triggeredByUserId: scope.userId, createdAt: new Date(at) } })).id;
  });

  it("makes one system task per finding, and nothing on a second run", async () => {
    const reportId = await save("SEO", [f("a", { urls: ["https://x.com/a"] }), f("b")]);
    await run(reportId);
    await run(reportId);
    const tasks = await prisma.task.findMany({ where: { brandId }, orderBy: { findingId: "asc" } });
    expect(tasks.map((t) => [t.findingId, t.findingKind, t.status, t.createdById, t.ownerId, t.reviewerId, t.dueOn, t.auditReportId])).toEqual([
      ["a", "SEO", "TODO", null, null, null, null, reportId],
      ["b", "SEO", "TODO", null, null, null, null, reportId],
    ]);
    expect(tasks[0]).toMatchObject({ areas: ["SEO", "WEBSITE"], findingUrls: ["https://x.com/a"] });
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { entityId: tasks[0]!.id, action: "task.create" } });
    expect(audit.actorUserId).toBeNull();
    expect(audit.metadata).toEqual({ title: "Fix a", auditReportId: reportId, findingId: "a", source: "audit", agentRunId: runId, triggeredByUserId: scope.userId });
  });

  it("a cancelled finding is not made again; a finding done before the run but still reported is", async () => {
    const [a] = await tasksOf("a");
    const [b] = await tasksOf("b");
    await prisma.task.update({ where: { id: a!.id }, data: { status: "CANCELLED" } });
    await prisma.task.update({ where: { id: b!.id }, data: { status: "DONE", completedAt: new Date(at - 86_400_000) } });
    await run(await save("SEO", [f("a"), f("b")]));
    expect((await tasksOf("a")).map((t) => t.status)).toEqual(["CANCELLED"]);
    expect((await tasksOf("b")).map((t) => t.status)).toEqual(["DONE", "TODO"]);
  });

  it("a finding finished since the run started, or waiting for a re-check, is not made again", async () => {
    const newRun = (await prisma.agentRun.create({ data: { workspaceId: scope.workspaceId, brandId, agentKey: "seo", trigger: "schedule", createdAt: new Date(at + 60_000) } })).id;
    const [, b] = await tasksOf("b");
    await prisma.task.update({ where: { id: b!.id }, data: { status: "DONE", completedAt: new Date(at + 120_000) } });
    await prisma.task.create({ data: { workspaceId: scope.workspaceId, brandId, title: "c", status: "DONE", completedAt: new Date(at - 86_400_000), recheckOn: new Date(Date.now() + 86_400_000), findingKind: "SEO", findingId: "c" } });
    await run(await save("SEO", [f("b"), f("c")], newRun));
    expect(await tasksOf("b")).toHaveLength(2);
    expect(await tasksOf("c")).toHaveLength(1);
  });

  it("an older report does nothing once a newer one exists", async () => {
    const older = await save("SEO", [f("d")]);
    await save("SEO", []);
    await run(older);
    expect(await tasksOf("d")).toHaveLength(0);
  });

  describe("robots.txt blocking the site is one task", () => {
    const ALL = "robots-blocks-all";
    const AUDIT = "robots-blocks-audit";
    const blocked = (kind: "SEO" | "GEO", id = ALL, o: object = {}) => save(kind, [f(id, { severity: "critical", ...o })], runId, { robotsBlocked: true });
    const states = async () => (await prisma.task.findMany({ where: { brandId, findingId: { in: [ALL, AUDIT] } }, orderBy: { createdAt: "asc" } })).map((t) => [t.findingKind, t.findingId, t.status]);
    const makeAll = (reportId: string) => fileFindingTasks({ workspaceId: scope.workspaceId, brandId, reportId }, scope.userId);
    const button = (reportId: string, id = ALL) => {
      const s = { ...scope, brandId, perms: new Set([...scope.perms, "tasks.all" as const]) };
      return taskFromFinding(s, taskViewer(s), reportId, id);
    };
    const clear = (reportId: string) => clearFindings({ workspaceId: scope.workspaceId, brandId, reportId });
    const oldGeo = (data: object = {}) => prisma.task.create({ data: { workspaceId: scope.workspaceId, brandId, title: "old", findingKind: "GEO", findingId: ALL, ...data } });
    beforeEach(async () => {
      await prisma.task.deleteMany({ where: { brandId, findingId: { in: [ALL, AUDIT] } } });
      await prisma.auditReport.deleteMany({ where: { brandId } });
    });

    it.each([ALL, AUDIT])("GEO files none while the latest SEO report lists it: %s", async (id) => {
      await blocked("SEO", id);
      const geo = await blocked("GEO", id);
      await run(geo);
      expect(await makeAll(geo)).toBe(0);
      await expect(button(geo, id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("SEO report") });
      expect(await states()).toEqual([]);
    });

    it.each<[string, () => Promise<unknown>]>([
      ["there is no SEO report", async () => {}],
      ["the latest SEO report doesn't list it", async () => {
        await blocked("SEO");
        await save("SEO", []);
      }],
    ])("GEO files it when %s, in every way", async (_, before) => {
      await before();
      const geo = await blocked("GEO");
      for (const file of [run, makeAll, button]) {
        await prisma.task.deleteMany({ where: { brandId, findingId: ALL } });
        await file(geo);
        expect(await states()).toEqual([["GEO", ALL, "TODO"]]);
      }
    });

    it("GEO's task closes, naming the SEO one, once SEO files its own: by its job or by its button", async () => {
      for (const file of [run, button]) {
        await prisma.task.deleteMany({ where: { brandId, findingId: ALL } });
        await prisma.auditReport.deleteMany({ where: { brandId } });
        await run(await blocked("GEO"));
        const geo = await prisma.task.findFirstOrThrow({ where: { brandId, findingId: ALL } });
        const seoReport = await blocked("SEO");
        await file(seoReport);
        await file(seoReport);
        expect(await states()).toEqual([["GEO", ALL, "CANCELLED"], ["SEO", ALL, "TODO"]]);
        const comments = await prisma.taskComment.findMany({ where: { taskId: geo.id } });
        expect(comments.map((c) => [c.kind, c.body])).toEqual([["SYSTEM", 'Closed as a duplicate: the SEO task "Fix robots-blocks-all" covers this']]);
        expect(await prisma.auditEvent.count({ where: { entityId: geo.id, action: "task.replaced-by-audit" } })).toBe(1);
      }
    });

    it("a GEO report closes it too when the SEO task is already open, but not when that one was cancelled or finished", async () => {
      await oldGeo({ createdAt: new Date("2026-01-01") });
      await blocked("SEO");
      const seo = await prisma.task.create({ data: { workspaceId: scope.workspaceId, brandId, title: "seo", status: "CANCELLED", findingKind: "SEO", findingId: ALL } });
      await run(await blocked("GEO"));
      expect(await states()).toEqual([["GEO", ALL, "TODO"], ["SEO", ALL, "CANCELLED"]]);
      await prisma.task.update({ where: { id: seo.id }, data: { status: "TODO" } });
      await run(await blocked("GEO"));
      expect(await states()).toEqual([["GEO", ALL, "CANCELLED"], ["SEO", ALL, "TODO"]]);
    });

    it("keeps GEO's when the open SEO task is about to close: the latest SEO report no longer lists it", async () => {
      await run(await blocked("SEO"));
      const clean = await save("SEO", []);
      await run(await blocked("GEO"));
      await clear(clean);
      expect(await states()).toEqual([["SEO", ALL, "DONE"], ["GEO", ALL, "TODO"]]);
    });

    it("adds none while the SEO task is open and the latest SEO audit couldn't read robots.txt; the button opens that task", async () => {
      await run(await blocked("SEO"));
      await save("SEO", [], runId, { notMeasured: [ALL, AUDIT] });
      const geo = await blocked("GEO");
      await run(geo);
      expect(await button(geo)).toMatchObject({ existed: true, task: { findingKind: "SEO" } });
      expect(await states()).toEqual([["SEO", ALL, "TODO"]]);
    });

    it("the SEO audit finishing between GEO's look and its filing leaves one open task", async () => {
      const geo = await blocked("GEO");
      const original = prisma.$transaction.bind(prisma);
      vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (...args: Parameters<typeof original>) => {
        await run(await blocked("SEO"));
        return original(...args);
      }) as typeof prisma.$transaction);
      await run(geo);
      expect((await states()).sort()).toEqual([["GEO", ALL, "CANCELLED"], ["SEO", ALL, "TODO"]]);
    });

    it("both audits finishing together leave one open task, in every order", async () => {
      for (let i = 0; i < 25; i++) {
        await prisma.task.deleteMany({ where: { brandId, findingId: ALL } });
        await prisma.auditReport.deleteMany({ where: { brandId } });
        const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
        const audit = async (kind: "SEO" | "GEO", ms: number) => {
          await wait(ms);
          const id = await blocked(kind);
          await Promise.all([run(id), clear(id)]);
        };
        await Promise.all([audit("SEO", i % 5 * 4), audit("GEO", Math.floor(i / 5) * 4)]);
        expect((await states()).filter((t) => t[2] === "TODO")).toEqual([["SEO", ALL, "TODO"]]);
      }
    });

    it("cancelling \"blocks this audit\" doesn't silence \"blocks search engines\", on either report", async () => {
      for (const kind of ["SEO", "GEO"] as const) {
        await prisma.task.deleteMany({ where: { brandId, findingId: { in: [ALL, AUDIT] } } });
        await run(await blocked(kind, AUDIT));
        await prisma.task.updateMany({ where: { brandId, findingId: AUDIT }, data: { status: "CANCELLED" } });
        await run(await blocked(kind, AUDIT));
        expect(await states()).toEqual([[kind, AUDIT, "CANCELLED"]]);
        await run(await blocked(kind));
        expect(await states()).toEqual([[kind, AUDIT, "CANCELLED"], [kind, ALL, "TODO"]]);
        await prisma.auditReport.deleteMany({ where: { brandId } });
      }
      // The latest SEO report says only our crawler is kept out: GEO finding Google blocked is news.
      await prisma.task.deleteMany({ where: { brandId, findingId: { in: [ALL, AUDIT] } } });
      await blocked("SEO", AUDIT);
      await run(await blocked("GEO"));
      expect(await states()).toEqual([["GEO", ALL, "TODO"]]);
    });

    it("the SEO report's \"blocks search engines\" covers GEO's \"blocks this audit\"", async () => {
      await run(await blocked("GEO", AUDIT));
      await run(await blocked("SEO"));
      expect(await states()).toEqual([["GEO", AUDIT, "CANCELLED"], ["SEO", ALL, "TODO"]]);
    });

    it("a report stored before \"blocks this audit\" had its own id is still taken for that finding", async () => {
      const title = "robots.txt blocks this audit";
      const old = await blocked("GEO", ALL, { title });
      await blocked("SEO", AUDIT);
      await expect(button(old)).rejects.toMatchObject({ status: 409 });
      await prisma.auditReport.deleteMany({ where: { brandId } });
      await blocked("SEO", ALL, { title });
      await run(await blocked("GEO"));
      expect(await states()).toEqual([["GEO", ALL, "TODO"]]);
    });

    it("a blocked report closes the other robots.txt task, saying what it is now, so one stays open", async () => {
      await run(await blocked("SEO"));
      const task = await prisma.task.findFirstOrThrow({ where: { brandId, findingId: ALL } });
      const next = await blocked("SEO", AUDIT);
      await run(next);
      await clear(next);
      expect(await states()).toEqual([["SEO", ALL, "DONE"], ["SEO", AUDIT, "TODO"]]);
      expect((await prisma.taskComment.findMany({ where: { taskId: task.id } })).map((c) => c.body)).toEqual([expect.stringMatching(/^The \d{4}-\d\d-\d\d audit now reports this as "Fix robots-blocks-audit"$/)]);
    });

    describe("the SEO task was finished, and no SEO audit has run since", () => {
      const runAt = async (offset: number) => (await prisma.agentRun.create({ data: { workspaceId: scope.workspaceId, brandId, agentKey: "geo", trigger: "schedule", createdAt: new Date(at + offset) } })).id;
      /** The SEO report's own task, finished `offset` ms after that report. */
      const finished = async (offset: number, o: object = {}) => {
        await run(await save("SEO", [f(ALL)], await runAt(0), { robotsBlocked: true }));
        await prisma.task.updateMany({ where: { brandId, findingId: ALL }, data: { status: "DONE", completedAt: new Date(at + offset), ...o } });
      };
      /** A GEO report of a run that started `offset` ms after the SEO report. */
      const geoAt = async (offset: number) => save("GEO", [f(ALL)], await runAt(offset), { robotsBlocked: true });

      it("GEO files its own, one only: on a retry, with two runs at once, and with the next report", async () => {
        await finished(60_000);
        const geo = await geoAt(120_000);
        await Promise.all([run(geo), run(geo)]);
        await run(geo);
        await run(await geoAt(120_000));
        expect(await states()).toEqual([["SEO", ALL, "DONE"], ["GEO", ALL, "TODO"]]);
      });

      it("SEO's next report takes it over", async () => {
        await finished(60_000);
        await run(await geoAt(120_000));
        await run(await save("SEO", [f(ALL)], await runAt(120_000), { robotsBlocked: true }));
        expect(await states()).toEqual([["SEO", ALL, "DONE"], ["GEO", ALL, "CANCELLED"], ["SEO", ALL, "TODO"]]);
      });

      it.each<[string, () => Promise<unknown>]>([
        ["it was finished after the GEO run began", () => finished(180_000)],
        ["it waits for a re-check", () => finished(60_000, { recheckOn: new Date(Date.now() + 86_400_000) })],
        ["it was cancelled", () => finished(60_000, { status: "CANCELLED", completedAt: null })],
      ])("GEO files none when %s", async (_, before) => {
        await before();
        await run(await geoAt(120_000));
        expect((await states()).map((s) => s[0])).toEqual(["SEO"]);
      });
    });

    it("leaves a GEO task that waits for a reviewer", async () => {
      await oldGeo({ createdAt: new Date("2026-01-01"), reviewerId: scope.userId });
      await run(await blocked("SEO"));
      expect(await states()).toEqual([["GEO", ALL, "TODO"], ["SEO", ALL, "TODO"]]);
    });
  });

  it("GEO findings become GEO tasks", async () => {
    await run(await save("GEO", [f("llms-txt-missing")]));
    expect((await tasksOf("llms-txt-missing")).map((t) => t.findingKind)).toEqual(["GEO"]);
  });

  it("a Make a task click that wins the race doesn't fail the job", async () => {
    const reportId = await save("SEO", [f("e")]);
    const original = prisma.$transaction.bind(prisma);
    vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (...args: Parameters<typeof original>) => {
      await taskFromFinding({ ...scope, brandId }, taskViewer({ ...scope, brandId }), reportId, "e");
      return original(...args);
    }) as typeof prisma.$transaction);
    await run(reportId);
    expect((await tasksOf("e")).map((t) => t.createdById)).toEqual([scope.userId]);
  });

  it("AI content findings become tasks only by a person's click, and a newer review cancels none", async () => {
    const review = (title: string) => f(`content-${title}`, { category: "Content (AI review)", title });
    const older = await save("GEO", [review("old-a")]);
    await run(older);
    expect(await tasksOf("content-old-a")).toHaveLength(0);
    // One an earlier version filed by itself, and one a person makes with "Make all tasks".
    const byAudit = await prisma.task.create({ data: { workspaceId: scope.workspaceId, brandId, title: "f", findingKind: "GEO", findingId: "content-filed-before" } });
    await prisma.auditEvent.create({ data: { workspaceId: scope.workspaceId, brandId, action: "task.create", entityType: "Task", entityId: byAudit.id, metadata: { source: "audit" } } });
    expect(await fileFindingTasks({ workspaceId: scope.workspaceId, brandId, reportId: older }, scope.userId)).toBe(1);
    await run(await save("GEO", [review("new")]));
    const open = await prisma.task.findMany({ where: { brandId, findingId: { startsWith: "content-" }, status: "TODO" }, select: { findingId: true } });
    expect(open.map((t) => t.findingId).sort()).toEqual(["content-filed-before", "content-old-a"]);
  });

  it("a review task the system replaced earlier can be made again by a person", async () => {
    const [task] = await tasksOf("content-old-a");
    await prisma.task.update({ where: { id: task!.id }, data: { status: "CANCELLED" } });
    await prisma.auditEvent.create({ data: { workspaceId: scope.workspaceId, brandId, action: "task.replaced-by-audit", entityType: "Task", entityId: task!.id } });
    const reportId = await save("GEO", [f("content-old-a", { category: "Content (AI review)", title: "old-a" })]);
    expect(await fileFindingTasks({ workspaceId: scope.workspaceId, brandId, reportId }, scope.userId)).toBe(1);
    expect((await tasksOf("content-old-a")).map((t) => t.status)).toEqual(["CANCELLED", "TODO"]);
  });

  it("the 50 cap counts only findings that get a task, so the rest come with the next report", async () => {
    const many = Array.from({ length: 51 }, (_, i) => f(`cap-${String(i).padStart(2, "0")}`));
    await run(await save("SEO", many));
    expect(await prisma.task.count({ where: { brandId, findingId: { startsWith: "cap-" } } })).toBe(50);
    await run(await save("SEO", many));
    expect(await tasksOf("cap-50")).toHaveLength(1);
  });

  it("Make all tasks files the report's findings as the person's tasks, once; an older report is refused", async () => {
    const reportId = await save("SEO", [f("bulk-a"), f("bulk-b")]);
    const ids = { workspaceId: scope.workspaceId, brandId, reportId };
    expect(await fileFindingTasks(ids, scope.userId)).toBe(2);
    expect(await fileFindingTasks(ids, scope.userId)).toBe(0);
    expect((await tasksOf("bulk-a")).map((t) => t.createdById)).toEqual([scope.userId]);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { entityId: (await tasksOf("bulk-a"))[0]!.id, action: "task.create" } });
    expect(audit).toMatchObject({ actorUserId: scope.userId, metadata: expect.objectContaining({ source: "report-page" }) });
    await save("SEO", []);
    expect(await fileFindingTasks(ids, scope.userId)).toBeNull();
  });
});

describe("clear job: link-check findings", () => {
  const target = "https://x.com/gone";
  const links = (complete: boolean) => ({ pagesChecked: ["https://x.com/a"], links: { complete } });
  // One open task per finding (the partial unique index): each test starts from none.
  const linkTask = async () =>
    (await prisma.task.deleteMany({ where: { brandId: scope.brandId, findingId: "links-broken" } })) &&
    prisma.task.create({ data: { workspaceId: scope.workspaceId, brandId: scope.brandId, title: "Broken internal links", status: "TODO", findingKind: "SEO", findingId: "links-broken", findingUrls: [target] } });
  const report = (metrics: object, findings: object[] = []) =>
    prisma.auditReport.create({ data: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "SEO", score: 80, summary: "s", findings, metrics } });
  const clear = async (metrics: object, findings: object[] = []) =>
    clearFindings({ workspaceId: scope.workspaceId, brandId: scope.brandId, reportId: (await report(metrics, findings)).id });

  it("a complete link check without the finding closes its task, though its targets were never pages the audit read", async () => {
    const task = await linkTask();
    await clear(links(true));
    expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe("DONE");
  });

  it("an incomplete (PARTIAL), stale, foreign-origin or missing link check closes nothing", async () => {
    const task = await linkTask();
    await clear(links(false));
    await clear({ pagesChecked: ["https://x.com/a"], links: { complete: false, reason: "stale", running: null } });
    await clear({ pagesChecked: ["https://x.com/a"], links: { complete: false, reason: "changed", running: null } });
    await clear({ pagesChecked: ["https://x.com/a"] });
    expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe("TODO");
  });

  it("a complete link check that still reports the finding keeps the task open", async () => {
    const task = await linkTask();
    await clear(links(true), [{ id: "links-broken", category: "Links", severity: "high", title: "Broken internal links", detail: "d", fix: "f", urls: [target] }]);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe("TODO");
  });

  it("other findings keep the pages rule: a page the audit didn't re-read isn't cleared by a complete link check", async () => {
    const task = await prisma.task.create({ data: { workspaceId: scope.workspaceId, brandId: scope.brandId, title: "t", status: "TODO", findingKind: "SEO", findingId: "description-missing", findingUrls: ["https://x.com/unread"] } });
    await clear(links(true));
    expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe("TODO");
  });
});
