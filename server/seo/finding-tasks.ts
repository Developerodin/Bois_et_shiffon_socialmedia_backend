import "server-only";
import type { AuditKind, Prisma, TaskArea } from "@prisma/client";
import { z } from "zod";
import type { Db } from "@/server/auth/permissions";
import { prisma } from "@/server/db/prisma";
import { blocksAuditOnly, ROBOTS_BLOCKS, type Finding } from "@/server/seo/checks";
import { lockRow, TX } from "@/server/services/publishing";
import { findVisibleTask, type TaskViewer } from "@/server/tasks/access";
import { taskAudit } from "@/server/tasks/audit";
import { taskStatusInSql } from "@/server/tasks/sql";
import { isUniqueViolation, TaskError } from "@/server/tasks/errors";
import { getTask, type TaskScope } from "@/server/tasks/service";
import { OPEN_TASK_STATUSES, safeHttpUrl, urlKey, type TaskDto } from "@/shared";

/**
 * Findings a report may not have measured, whose absence says nothing: PageSpeed's (`pagespeed-*`) when PageSpeed
 * didn't run (metrics.pageSpeed null) or gave no number for that category, GEO's "not-recommended" when no real AI answered unbranded questions
 * (metrics.visibilityMeasured not true; reports from before it was stored count as not measured), and the link check's
 * (`links-*`) unless the report read a complete, fresh link-check cycle of the current site (metrics.links.complete
 * true; a PARTIAL cycle's findings are reported but clear nothing). Also any check the run says it couldn't make
 * (metrics.notMeasured, a list of ids), and all but the robots.txt ones when it kept the audit off the site (robotsBlocked).
 */
function notMeasured(metrics: Prisma.JsonValue, findingId: string) {
  const m = metrics as {
    pageSpeed?: Record<string, unknown> | null; visibilityMeasured?: unknown; links?: { complete?: unknown } | null; robotsBlocked?: unknown; notMeasured?: unknown;
  } | null;
  return (m?.robotsBlocked === true && !ROBOTS_BLOCKS.includes(findingId))
    || (Array.isArray(m?.notMeasured) && m.notMeasured.includes(findingId))
    || (findingId.startsWith("pagespeed-") && (m?.pageSpeed == null || m.pageSpeed[findingId.slice("pagespeed-".length)] === null))
    || (findingId === "not-recommended" && m?.visibilityMeasured !== true)
    || (isLinkFinding(findingId) && m?.links?.complete !== true);
}

/** The link check's findings (server/seo/links.ts): their urls are link targets, never in pagesChecked. */
const isLinkFinding = (id: string) => id.startsWith("links-");

/**
 * The pages (by urlKey) a report says something about for this finding: those it read, and those that are gone (404 or
 * 410), but not the ones whose on-page checks it left out (metrics.pagesSkipped), except for noindex itself.
 */
export function checkedPages(metrics: unknown, findingId: string): Set<string> {
  const m = (metrics ?? {}) as Record<string, unknown>;
  const keys = (list: unknown) => (Array.isArray(list) ? list : []).flatMap((u) => (typeof u === "string" ? [pageKey(u)] : []));
  const skipped = new Set(findingId.startsWith("noindex") ? [] : keys(m.pagesSkipped));
  return new Set([...keys(m.pagesChecked), ...keys(m.pagesGone)].filter((k) => !skipped.has(k)));
}
const pageKey = (u: string) => urlKey(u) ?? u;

/** Runs after each SEO or GEO report is saved: closes the tasks of findings that audit no longer reports. */
export const FINDING_CLEAR_JOB = "tasks.clear-findings";
/** Runs after each SEO or GEO report is saved: a task for each finding a check made that hasn't got one (tasksFromReport). */
export const FINDING_TASKS_JOB = "tasks.from-report";

/**
 * GEO's AI content review used to number its findings by position (`content-1`, `content-2`), so the same id named a
 * different finding in each report: such an id only matches a task made from the same report.
 */
export const isPositionalFindingId = (id: string) => /^content-\d+$/.test(id);

/** The AI content review's findings (GEO "Content (AI review)"): worded by the AI from page text nobody checked. */
const isAiWorded = (id: string) => id.startsWith("content-");

/**
 * May a later audit close this finding's task by not reporting it? Not the AI content review's (`content-*`): the AI
 * words its findings differently from run to run, so a missing title doesn't mean the issue is fixed.
 */
export const isAutoClearable = (id: string) => !isAiWorded(id);

const OPEN = [...OPEN_TASK_STATUSES];
/** What the audit may close by itself: to do or in progress, never in review (a reviewer decides). */
const CLOSABLE_BY_AUDIT = taskStatusInSql(["TODO", "IN_PROGRESS"]);
export const findingsOf = (json: Prisma.JsonValue) => (Array.isArray(json) ? (json as unknown as Finding[]) : []);

/** The finding as a task: detail, fix and its pages, within the task's text limits. */
function taskData(f: Finding) {
  const urls = f.urls ?? [];
  const pages = urls.length ? `\n\nPages:\n${urls.map((u) => `- ${u}`).join("\n")}` : "";
  const one = urls.length === 1 && urls[0]!.length <= 2_000 && safeHttpUrl(urls[0]!) ? urls[0]! : null;
  return {
    title: f.title.slice(0, 200),
    description: `${f.detail}\n\nFix: ${f.fix}${pages}`.slice(0, 10_000),
    areas: (urls.length ? ["SEO", "WEBSITE"] : ["SEO"]) as TaskArea[],
    findingUrls: urls,
    url: one,
  };
}

type ReportRef = { id: string; kind: AuditKind };
type FindingScope = { workspaceId: string; brandId: string };

/** The open task for (kind, findingId), if any; with `reportId`, only one made from that report. */
export const openFindingTask = (db: Db, scope: FindingScope, kind: AuditKind, findingId: string, reportId?: string) =>
  db.task.findFirst({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, findingKind: kind, findingId, status: { in: OPEN }, ...(reportId ? { auditReportId: reportId } : {}) },
    select: { id: true },
  });

/**
 * The finding as a new task with its task.create audit event, in the caller's transaction. A null userId is the system
 * (an audit made it). Throws the unique violation of task_open_finding when the finding already has an open task.
 * `override`: a description and areas in place of the finding's own (an AI brief, server/seo/briefs.ts).
 */
export async function createFindingTask(
  tx: Db, scope: FindingScope & { userId: string | null }, report: ReportRef, finding: Finding, metadata?: Record<string, unknown>,
  override?: { description: string; areas: TaskArea[] },
) {
  const task = await tx.task.create({
    data: {
      ...taskData(finding), ...override, workspaceId: scope.workspaceId, brandId: scope.brandId, createdById: scope.userId, auditReportId: report.id,
      findingKind: report.kind, findingId: finding.id,
    },
    select: { id: true, title: true },
  });
  await taskAudit(tx, scope, "task.create", { type: "Task", id: task.id, title: task.title }, { auditReportId: report.id, findingId: finding.id, ...metadata });
  return task.id;
}

/**
 * "Make a task" on an audit finding (tasks.manage): the open task for (kind, findingId) if there is one, else a new one.
 * findingKind and findingId are always set together, so the one-open-task-per-finding index covers every such task;
 * two people clicking at once both get the task the index let through. An open task the caller can't see (someone
 * else's, without tasks.all) is a 409 task.findingTaken, not a 404 and not the task.
 */
export async function taskFromFinding(scope: TaskScope, v: TaskViewer, reportId: string, findingId: string): Promise<{ task: TaskDto; existed: boolean }> {
  const report = await prisma.auditReport.findFirst({ where: { id: reportId, workspaceId: scope.workspaceId, brandId: scope.brandId } });
  if (!report) throw new TaskError("Report not found", 404);
  const finding = findingsOf(report.findings).find((f) => f.id === findingId);
  if (!finding) throw new TaskError("Finding not found", 404);
  // A positional id names another finding in each report: only a task made from this same report is that finding's.
  const openTask = () => openFindingTask(prisma, scope, report.kind, findingId, isPositionalFindingId(findingId) ? report.id : undefined);
  const existing = async (id: string) => {
    if (!(await findVisibleTask(prisma, v, id))) throw new TaskError("This finding already has a task, owned by someone else.", 409, "task.findingTaken");
    return { task: await getTask(scope, v, id), existed: true };
  };
  const found = await openTask();
  if (found) return existing(found.id);
  const onSeo = await leftToSeo(scope, report.kind, finding);
  if (onSeo?.open) return existing(onSeo.open.id);
  if (onSeo) throw new TaskError("The SEO report files the task for this. Make it there.", 409, "task.onSeoReport");
  try {
    const id = await prisma.$transaction((tx) => createFindingTask(tx, scope, report, finding), TX);
    if (ROBOTS_BLOCKS.includes(findingId)) await closeGeoRobotsTask({ workspaceId: scope.workspaceId, brandId: scope.brandId });
    return { task: await getTask(scope, v, id), existed: false };
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    const winner = await openTask();
    // The index is per (kind, id), so an older report's open task with the same positional id blocks a new one.
    if (!winner) throw new TaskError("An open task from an earlier audit already uses this finding's number. Close it first.", 409, "task.findingTaken");
    return existing(winner.id);
  }
}

const newerReport = (r: { workspaceId: string; brandId: string; kind: AuditKind; createdAt: Date }) =>
  prisma.auditReport.findFirst({ where: { workspaceId: r.workspaceId, brandId: r.brandId, kind: r.kind, createdAt: { gt: r.createdAt } }, select: { id: true } });

/**
 * robots.txt blocking the site is one problem that both audits find. GEO leaves its task to the SEO report when the
 * latest one lists the finding too, or couldn't check it and its task is still open; else null, and GEO files its own.
 * An open SEO task alone isn't enough: a report that no longer lists the finding is about to close it.
 * "blocks this audit" on the SEO report doesn't cover "blocks search engines", which is worse; the other way it does.
 * `geoStarted` (when the GEO run began): GEO also files its own when the SEO task was finished before that and after
 * the latest SEO audit began. That SEO report files no second task (fileFindingTasks), and no other may come: SEO
 * audits can be off or failing.
 */
async function leftToSeo({ workspaceId, brandId }: FindingScope, kind: AuditKind, geo: Pick<Finding, "id" | "title">, geoStarted?: Date) {
  if (kind !== "GEO" || !ROBOTS_BLOCKS.includes(geo.id)) return null;
  const covers = (f: Pick<Finding, "id" | "title">) => ROBOTS_BLOCKS.includes(f.id) && (blocksAuditOnly(geo) || !blocksAuditOnly(f));
  const latest = await prisma.auditReport.findFirst({ where: { workspaceId, brandId, kind: "SEO" }, orderBy: { createdAt: "desc" }, select: { findings: true, metrics: true, agentRunId: true, createdAt: true } });
  if (!latest) return null;
  const tasks = await prisma.task.findMany({
    where: { workspaceId, brandId, findingKind: "SEO", findingId: { in: ROBOTS_BLOCKS }, status: { in: OPEN } }, select: { id: true, title: true, findingId: true },
  });
  const open = tasks.find((t) => covers({ id: t.findingId!, title: t.title }));
  if (open) return findingsOf(latest.findings).some(covers) || notMeasured(latest.metrics, open.findingId!) ? { open } : null;
  const listed = findingsOf(latest.findings).find(covers);
  if (!listed) return null;
  if (geoStarted) {
    const last = await prisma.task.findFirst({
      where: { workspaceId, brandId, findingKind: "SEO", findingId: listed.id }, orderBy: { createdAt: "desc" }, select: { status: true, completedAt: true, recheckOn: true },
    });
    const finished = last?.status === "DONE" && !(last.recheckOn && last.recheckOn > new Date()) ? last.completedAt : null;
    if (finished && finished <= geoStarted && finished > (await startOf(latest, { workspaceId, brandId }))) return null;
  }
  return { open };
}

/** When a report's run began; the report's own time without one. */
async function startOf(report: { agentRunId: string | null; createdAt: Date }, scope: FindingScope): Promise<Date> {
  const run = report.agentRunId ? await prisma.agentRun.findFirst({ where: { id: report.agentRunId, ...scope }, select: { createdAt: true } }) : null;
  return run?.createdAt ?? report.createdAt;
}

const ReportPayload = z.object({ workspaceId: z.string().min(1), brandId: z.string().min(1), reportId: z.string().min(1) });

/**
 * FINDING_CLEAR_JOB: open tasks of the report's kind whose finding (one isAutoClearable) the report no longer lists, and whose
 * pages it re-read or found gone (all of `findingUrls` in checkedPages; a site-wide or links-* finding needs none), move to DONE with a
 * SYSTEM comment and an audit event, in one transaction. Each task is locked (the lock runTaskAction and patchTask
 * take, in id order) and its status and reviewer read again under the lock, so a task moved to review since the first
 * read is left alone and told the right thing. Tasks in review, and tasks with a reviewer, get the comment only: a
 * reviewed task finishes only by approval (a client approval may be pending).
 * A finding that comes back later reopens nothing. A report with a newer one of its kind does nothing: a late or
 * retried job must not close what the newer report still lists.
 * ponytail: a task in review or with a reviewer is told again by every later audit that still misses its finding; dedupe if that's noisy.
 */
export async function clearFindings(payload: unknown): Promise<void> {
  const { workspaceId, brandId, reportId } = ReportPayload.parse(payload);
  const report = await prisma.auditReport.findFirst({ where: { id: reportId, workspaceId, brandId } });
  if (!report || (await newerReport(report))) return;
  const present = new Set(findingsOf(report.findings).map((f) => f.id));
  const open = await prisma.task.findMany({
    where: { workspaceId, brandId, findingKind: report.kind, findingId: { not: null }, status: { in: OPEN } },
    select: { id: true, title: true, status: true, reviewerId: true, findingId: true, findingUrls: true },
  });
  const onPages = (findingId: string, urls: string[]) => {
    const pages = checkedPages(report.metrics, findingId);
    return urls.every((u) => pages.has(pageKey(u)));
  };
  // A measured links-* finding clears without the pages rule: its findingUrls are link targets, which the whole-site
  // link check covered, not pages the audit read.
  const cleared = open.filter((t) => isAutoClearable(t.findingId!) && !notMeasured(report.metrics, t.findingId!) && !present.has(t.findingId!)
    && (isLinkFinding(t.findingId!) || onPages(t.findingId!, t.findingUrls)));
  if (!cleared.length) return;
  const day = report.createdAt.toISOString().slice(0, 10);
  // A page rated "noindex" before can now be under "noindex-other": rated lower, not put right.
  const other = new Set(findingsOf(report.findings).find((f) => f.id === "noindex-other")?.urls?.map(pageKey));
  const relisted = new Set(cleared.filter((t) => t.findingId === "noindex" && t.findingUrls.some((u) => other.has(pageKey(u)))).map((t) => t.id));
  const robots = (report.metrics as { robotsBlocked?: unknown } | null)?.robotsBlocked === true ? findingsOf(report.findings).find((f) => ROBOTS_BLOCKS.includes(f.id)) : undefined;
  const swapped = new Set(robots ? cleared.filter((t) => ROBOTS_BLOCKS.includes(t.findingId!)).map((t) => t.id) : []);
  const news = (id: string) => (swapped.has(id) ? `The ${day} audit now reports this as "${robots!.title}"` : relisted.has(id) ? `The ${day} audit finds a page here still marked noindex, now under "check this is on purpose"` : `The ${day} audit no longer finds this`);
  const titleOf = new Map(cleared.map((t) => [t.id, t.title]));
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const lockIds = cleared.map((t) => t.id).sort();
    for (const id of lockIds) await lockRow(tx, "task", id);
    const locked = await tx.task.findMany({ where: { id: { in: lockIds }, status: { in: OPEN } }, select: { id: true, status: true, reviewerId: true } });
    const toClose = locked.filter((t) => t.status !== "IN_REVIEW" && !t.reviewerId).map((t) => t.id);
    const inReview = locked.filter((t) => t.status === "IN_REVIEW").map((t) => t.id);
    const reviewed = locked.filter((t) => t.status !== "IN_REVIEW" && t.reviewerId).map((t) => t.id);
    // The same fields shared markDone writes (status, completedAt, block cleared): keep the two in step.
    const closed = toClose.length
      ? await tx.$queryRaw<{ id: string }[]>`UPDATE "Task" t SET status = 'DONE', "completedAt" = ${now}, "findingClearedAt" = ${now}, "blockedReason" = NULL, "blockedOnId" = NULL, "updatedAt" = ${now} WHERE t.id = ANY(${toClose}) AND ${CLOSABLE_BY_AUDIT} AND t."reviewerId" IS NULL RETURNING t.id`
      : [];
    const ids = closed.map((r) => r.id);
    const comment = (taskId: string, body: string) => ({ workspaceId, brandId, taskId, authorId: null, kind: "SYSTEM" as const, body, byClient: false, internal: false });
    const comments = [
      ...ids.map((id) => comment(id, news(id))),
      ...inReview.map((id) => comment(id, `${news(id)}. It stays in review until the reviewer decides.`)),
      ...reviewed.map((id) => comment(id, `${news(id)}. It stays open until the reviewer approves it.`)),
    ];
    if (comments.length) await tx.taskComment.createMany({ data: comments });
    if (ids.length) {
      await tx.auditEvent.createMany({
        data: ids.map((id) => ({ workspaceId, brandId, actorUserId: null, action: "task.cleared-by-audit", entityType: "Task", entityId: id, metadata: { title: titleOf.get(id), auditReportId: reportId } })),
      });
    }
  }, TX);
}

/** ponytail: at most 50 tasks from one report, in report order (most important first); the rest come with later reports. */
const TASKS_PER_REPORT = 50;

/**
 * FINDING_TASKS_JOB: a task for each finding of the report, made by the system (no creator, owner, reviewer or due day;
 * the audit event names the run and who started it). Skipped: the AI content review's findings, which wait for a person
 * to make them tasks (text on a page can talk the AI into one); GEO's robots.txt finding when the SEO report has it and its task isn't finished (leftToSeo); a finding with an open task; one whose latest task was
 * cancelled (a person decided not to fix it); one whose latest task was finished since the run started, or waits for a
 * re-check. A finding whose task was done before the run but which the audit still reports gets a new task.
 * Each task in its own transaction; a "Make a task" click that wins the race is skipped, so running twice is harmless.
 * A report with a newer one of its kind does nothing: the newer report's job decides.
 */
export async function tasksFromReport(payload: unknown): Promise<void> {
  await fileFindingTasks(ReportPayload.parse(payload), null);
}

/**
 * The work of tasksFromReport, and "Make all tasks" on the reports page (tasks.manage) with the person's `userId`: their
 * tasks are theirs (creator, audit actor), like "Make a task", and include the AI content review's findings.
 * Returns how many tasks it made; null when the report isn't found or a newer one of its kind exists.
 */
export async function fileFindingTasks(ids: z.infer<typeof ReportPayload>, userId: string | null): Promise<number | null> {
  const report = await prisma.auditReport.findFirst({ where: { id: ids.reportId, workspaceId: ids.workspaceId, brandId: ids.brandId } });
  if (!report) return null;
  const { workspaceId, brandId, kind } = report;
  if (await newerReport(report)) return null;
  const run = report.agentRunId
    ? await prisma.agentRun.findFirst({ where: { id: report.agentRunId, workspaceId, brandId }, select: { id: true, triggeredByUserId: true, createdAt: true } })
    : null;
  const findings = findingsOf(report.findings);
  // Every earlier task of these findings, newest first (the (brand, kind, finding, createdAt) index).
  const history = await prisma.task.findMany({
    where: { workspaceId, brandId, findingKind: kind, findingId: { in: findings.map((f) => f.id) } },
    orderBy: { createdAt: "desc" },
    select: { id: true, findingId: true, status: true, completedAt: true, recheckOn: true },
  });
  // Cancelled by the system (a duplicate of the SEO task, or by an earlier version of this job when a newer GEO review
  // reworded its findings): not a person's decision against the finding.
  const cancelledIds = history.filter((t) => t.status === "CANCELLED").map((t) => t.id);
  const replaced = new Set(
    cancelledIds.length
      ? (await prisma.auditEvent.findMany({ where: { workspaceId, brandId, entityType: "Task", entityId: { in: cancelledIds }, action: "task.replaced-by-audit" }, select: { entityId: true } })).map((e) => e.entityId)
      : [],
  );
  const started = run?.createdAt ?? report.createdAt;
  const now = new Date();
  const hasTask = (findingId: string) => {
    const past = history.filter((t) => t.findingId === findingId);
    if (past.some((t) => (OPEN as string[]).includes(t.status))) return true;
    const last = past[0];
    if (!last) return false;
    if (last.status === "CANCELLED") return !replaced.has(last.id);
    return last.status === "DONE" && ((last.completedAt !== null && last.completedAt > started) || (last.recheckOn !== null && last.recheckOn > now));
  };
  const scope = { workspaceId, brandId, userId };
  const robots = findings.find((f) => ROBOTS_BLOCKS.includes(f.id));
  const onSeo = robots && (await leftToSeo({ workspaceId, brandId }, kind, robots, started)) ? robots.id : null;
  const metadata = userId ? { source: "report-page" } : { source: "audit", agentRunId: run?.id ?? null, triggeredByUserId: run?.triggeredByUserId ?? null };
  let made = 0;
  // The cap counts only findings that get a task, so findings already handled don't hold back the ones after them.
  for (const finding of findings.filter((f) => (userId !== null || !isAiWorded(f.id)) && f.id !== onSeo && !hasTask(f.id)).slice(0, TASKS_PER_REPORT)) {
    try {
      await prisma.$transaction((tx) => createFindingTask(tx, scope, report, finding, metadata), TX);
      made++;
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
    }
  }
  await closeGeoRobotsTask({ workspaceId, brandId });
  return made;
}

/**
 * GEO's own robots.txt task, closed as a duplicate once the SEO report has an open task for it (leftToSeo); without one
 * it stays, as the only task. Runs after each filing, SEO's and GEO's: when both finish together, the later one sees
 * both tasks. Both are locked and read again, so an SEO task closed meanwhile keeps the GEO one open. One in review or
 * with a reviewer is left to them.
 */
async function closeGeoRobotsTask(scope: FindingScope) {
  const tasks = await prisma.task.findMany({ where: { ...scope, findingKind: "GEO", findingId: { in: ROBOTS_BLOCKS }, status: { in: OPEN } }, select: { id: true, title: true, findingId: true } });
  for (const geo of tasks) {
    const seo = (await leftToSeo(scope, "GEO", { id: geo.findingId!, title: geo.title }))?.open;
    if (seo) await closeAsDuplicate(scope, geo.id, seo.id);
  }
}

async function closeAsDuplicate(scope: FindingScope, geoId: string, seoId: string) {
  await prisma.$transaction(async (tx) => {
    for (const id of [seoId, geoId].sort()) await lockRow(tx, "task", id);
    const kept = await tx.task.findFirst({ where: { id: seoId, ...scope, status: { in: OPEN } }, select: { title: true } });
    if (!kept) return;
    // The same fields the cancel action writes (status, block cleared).
    const closed = await tx.$queryRaw<{ id: string; title: string }[]>`UPDATE "Task" t SET status = 'CANCELLED', "blockedReason" = NULL, "blockedOnId" = NULL, "updatedAt" = ${new Date()} WHERE t.id = ${geoId} AND ${CLOSABLE_BY_AUDIT} AND t."reviewerId" IS NULL RETURNING t.id, t.title`;
    if (!closed.length) return;
    await tx.taskComment.create({
      data: { ...scope, taskId: geoId, authorId: null, kind: "SYSTEM", body: `Closed as a duplicate: the SEO task "${kept.title}" covers this`, byClient: false, internal: false },
    });
    await taskAudit(tx, { ...scope, userId: null }, "task.replaced-by-audit", { type: "Task", id: geoId, title: closed[0]!.title }, { keptTaskId: seoId });
  }, TX);
}
