import "server-only";
import { type AdPlatform, type NotificationKind, Prisma } from "@prisma/client";
import { z } from "zod";
import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { requireWorkspaceMember } from "@/server/auth/access";
import { requestUserId } from "@/server/auth/request-user";
import { TEAM_MEMBER, personName } from "@/server/content/person-name";
import { prisma } from "@/server/db/prisma";
import { clientMemberSql, visibleNotificationsSql } from "@/server/tasks/access";
import { adAlertText } from "@/server/ads/alerts";
import { shownAdPlatforms } from "@/server/data/sources";
import { problemOfNotice } from "@/server/notifications/problems";
import { AD_BUDGET_PLATFORMS } from "@/shared";
import { seoAlertGroupText, seoAlertUrl } from "@/server/seo/declines";
import { fromCursor, toCursor } from "@/server/tasks/cursor";
import { taskProblem } from "@/server/tasks/errors";
import type { WorkflowNoticeData } from "@/server/notifications/workflow";
import { GROUPED_POST_EVENTS, notificationMeta } from "@/shared";
import type { AdAlertKind, NotificationDto, NotificationPageDto, SeoAlertKind, StartWorkflowRequest } from "@/shared";

const PAGE = 20; // the query reads PAGE + 1 (LIMIT 21) to know if there is more
// The count stops at 100 (LIMIT 100): the bell shows "99+" past that, so counting further is wasted work.

/**
 * Every notification read left-joins its task as `t` (an alert notice has none), so the task visibility rule
 * applies to task notices and the alert rules to alert notices (visibleNotificationsSql).
 */
const FROM = Prisma.sql`FROM "Notification" n LEFT JOIN "Task" t ON t.id = n."taskId"`;

/**
 * The person's notifications in one workspace that they may still see: task notices about tasks they can still see
 * (tasksAcrossSql's multi-brand rule, through visibleNotificationsSql), ads alerts on brands where they still hold brand.read and ads.read. List
 * and count use it, so they always agree, also after someone loses access. An ads alert of a platform switched off
 * (Google Ads while GOOGLE_ADS_ENABLED is off) is left out; the clause is only added then.
 * `problems`: the caller can show ACCOUNT_PROBLEM notices. A web from before them words a kind it doesn't know as "A
 * task changed", so they are left out of its list and its count unless it asks. Drop this once every web asks.
 */
export async function notificationWhereSql(userId: string, workspaceId: string, problems = false): Promise<Prisma.Sql> {
  const shown = shownAdPlatforms();
  const hidden = AD_BUDGET_PLATFORMS.length === shown.length ? Prisma.empty : Prisma.sql` AND NOT (n.kind = 'AD_ALERT' AND EXISTS (
    SELECT 1 FROM "AdAlert" x WHERE x.id = n."adAlertId" AND x.platform::text NOT IN (${Prisma.join(shown)})))`;
  return Prisma.sql`n."userId" = ${userId} AND n."workspaceId" = ${workspaceId} AND ${await visibleNotificationsSql(userId, workspaceId)}${hidden}${problems ? Prisma.empty : Prisma.sql` AND n.kind <> 'ACCOUNT_PROBLEM'`}`;
}

const Cursor = z.object({ createdAt: z.iso.datetime(), id: z.string().min(1).max(100) });

type Row = {
  id: string; kind: string; brandId: string; taskId: string | null; taskTitle: string | null; actorId: string | null;
  actorName: string | null; actorEmail: string | null; actorGone: boolean | null; actorClient: boolean | null; readAt: Date | null; createdAt: Date;
  alertKind: AdAlertKind | null; alertPlatform: AdPlatform | null; alertAccountId: string | null; alertCampaignName: string | null; alertCurrency: string | null; alertValues: unknown;
  seoKind: SeoAlertKind | null; seoPageKey: string | null; seoValues: unknown; seoRunCount: number | null;
  brandName: string | null; workflowId: string | null; workflowData: WorkflowNoticeData | null; workflowInput: Partial<StartWorkflowRequest> | null;
  count?: number;
};

const COLUMNS = (n: Prisma.Sql) => Prisma.sql`n.id, n.kind::text AS kind, n."brandId", n."taskId", t.title AS "taskTitle", n."actorId", a.name AS "actorName",
           a.email AS "actorEmail", (a."deletedAt" IS NOT NULL OR a.status <> 'ACTIVE') AS "actorGone",
           ${n} AS "actorClient", n."readAt", n."createdAt", al.kind::text AS "alertKind", al.platform::text AS "alertPlatform", al."accountId" AS "alertAccountId",
           al."campaignName" AS "alertCampaignName", al.currency AS "alertCurrency", al."values" AS "alertValues",
           sa.kind::text AS "seoKind", sa."pageKey" AS "seoPageKey", sa."values" AS "seoValues",
           (SELECT count(DISTINCT x."pageKey")::int FROM "SeoAlert" x WHERE x."brandId" = sa."brandId" AND x."runKey" = sa."runKey") AS "seoRunCount",
           (SELECT b."displayName" FROM "Brand" b WHERE b.id = n."brandId") AS "brandName", n."workflowId", n.data AS "workflowData", w.input AS "workflowInput"`;
/**
 * An alert notice's alert, for its text: AD_ALERT's AdAlert (same brand), SEO_ALERT's lead SeoAlert (same workspace and
 * brand), so a notice can't show another brand's alert. A SEO notice counts its run's alerts by runKey. A WORKFLOW
 * notice's workflow (same workspace and brand), for its scope line.
 */
const ALERT = Prisma.sql`LEFT JOIN "AdAlert" al ON al.id = n."adAlertId" AND al."brandId" = n."brandId"
  LEFT JOIN "SeoAlert" sa ON sa.id = n."seoAlertId" AND sa."brandId" = n."brandId" AND sa."workspaceId" = n."workspaceId"
  LEFT JOIN "ContentWorkflow" w ON w.id = n."workflowId" AND w."brandId" = n."brandId" AND w."workspaceId" = n."workspaceId"`;

/**
 * The person's unread notices in the workspace as `n`, with the columns the visibility rule and the group pick read.
 * Fenced (OFFSET 0) so the planner reads them through the (userId, workspaceId, readAt) index before any join or
 * LIMIT: without it, the LIMIT over the join made countUnread seq-scan Notification on every bell poll (38 ms at 1M
 * rows, 0 unread). Both reads (the bell groups and the badge count) take each notice's data, for what a group counts
 * (GROUP_KEY).
 */
const unreadRows = (userId: string, workspaceId: string) => Prisma.sql`(
        SELECT id, "taskId", "userId", "workspaceId", kind, "brandId", "adAlertId", "seoAlertId", "workflowId", "createdAt", data FROM "Notification"
        WHERE "userId" = ${userId} AND "workspaceId" = ${workspaceId} AND "readAt" IS NULL OFFSET 0
      ) n`;

/** A post notice that shares its line with the others of its event (GROUPED_POST_EVENTS, the one list). */
const SHARED_LINE = Prisma.sql`n.data->>'event' IN (${Prisma.raw(GROUPED_POST_EVENTS.map((e) => `'${e}'`).join(", "))})`;

/**
 * What a bell group counts: one per notice, except where several notices can be about the same thing. A disconnected
 * channel is noticed once a week (server/content/disconnected.ts) and a refused post once per version (automations.ts),
 * so those count distinct networks and posts ("N channels need connecting", "N posts have a publishing problem").
 * A post waiting in its second round has two notices and is one post, so those count posts too (by event: the badge
 * counts these keys over all events at once).
 * Counted as the number of distinct keys in the partition (Postgres has no count(DISTINCT) OVER): the rank of a key from
 * either end, minus one, is the same for every row.
 */
const GROUP_KEY = Prisma.sql`(CASE n.kind WHEN 'CHANNEL_DISCONNECTED' THEN coalesce(n.data->>'provider', n.id) WHEN 'PUBLISH_PROBLEM' THEN coalesce(n.data->>'itemId', n.id) WHEN 'POST_NOTICE' THEN CASE WHEN ${SHARED_LINE} THEN n.data->>'event' || ':' || coalesce(n.data->>'itemId', n.id) ELSE n.id END ELSE n.id END)`;

/**
 * An ACCOUNT_PROBLEM notice is a bell row of its own: each has its own way to fix it. So is a POST_NOTICE, a message or a
 * decision (owner, 2026-12-25: every approval its own line), except the steps that share a line per project
 * (SHARED_LINE), one row an event. NULL for every other kind, so their groups are as they were.
 */
const ALONE = Prisma.sql`(CASE n.kind WHEN 'ACCOUNT_PROBLEM' THEN n.id WHEN 'POST_NOTICE' THEN CASE WHEN ${SHARED_LINE} THEN n.data->>'event' ELSE n.id END END)`;

/**
 * Unread notices come first, one row per kind and business (the newest, with `count`), so a morning of overdue tasks
 * or a burst of assignments is one line (WORKFLOW notices one per workflow: its newest says where it stands; workflowId
 * is NULL for every other kind, so their groups are as before); then read ones newest first, 20 a page (`nextCursor` pages the read ones).
 * The groups pick one id per group from the fenced unread rows (unreadRows), visibility checked there, and join the
 * task, actor and alert for those ids only.
 * ponytail: groups are recounted on every open and not paged: kinds × businesses rows, plus one for each unread message
 * and decision on a post. Fine for hundreds; page the unread ones when somebody leaves thousands.
 */
export async function listNotifications(userId: string, workspaceId: string, cursor?: string, problems = false): Promise<NotificationPageDto> {
  const after = cursor ? fromCursor(Cursor, cursor) : null;
  const base = await notificationWhereSql(userId, workspaceId, problems);
  const actorClient = clientMemberSql(Prisma.sql`n."actorId"`, Prisma.sql`n."brandId"`, Prisma.sql`n."workspaceId"`);
  const where = [base, Prisma.sql`n."readAt" IS NOT NULL`];
  if (after) where.push(Prisma.sql`(n."createdAt", n.id) < (${after.createdAt}::timestamp, ${after.id})`);
  const [groups, rows] = await Promise.all([
    after
      ? Promise.resolve([] as Row[])
      : prisma.$queryRaw<Row[]>(Prisma.sql`
    SELECT ${COLUMNS(actorClient)}, g.count
    FROM (
      SELECT DISTINCT ON (n.kind, n."brandId", n."workflowId", ${ALONE}) n.id,
        (dense_rank() OVER (PARTITION BY n.kind, n."brandId", n."workflowId", ${ALONE} ORDER BY ${GROUP_KEY})
          + dense_rank() OVER (PARTITION BY n.kind, n."brandId", n."workflowId", ${ALONE} ORDER BY ${GROUP_KEY} DESC) - 1)::int AS count
      FROM ${unreadRows(userId, workspaceId)} LEFT JOIN "Task" t ON t.id = n."taskId"
      WHERE ${base}
      ORDER BY n.kind, n."brandId", n."workflowId", ${ALONE}, n."createdAt" DESC, n.id DESC
    ) g JOIN "Notification" n ON n.id = g.id LEFT JOIN "Task" t ON t.id = n."taskId" LEFT JOIN "User" a ON a.id = n."actorId" ${ALERT}
    ORDER BY n."createdAt" DESC, n.id DESC`),
    prisma.$queryRaw<Row[]>(Prisma.sql`
    SELECT ${COLUMNS(actorClient)}
    ${FROM} LEFT JOIN "User" a ON a.id = n."actorId" ${ALERT}
    WHERE ${Prisma.join(where, " AND ")}
    ORDER BY n."createdAt" DESC, n.id DESC
    LIMIT 21`),
  ]);
  const page = rows.slice(0, PAGE);
  const last = page.at(-1);
  return {
    notifications: [...groups, ...page].map(toDto),
    nextCursor: rows.length > PAGE && last ? toCursor({ createdAt: last.createdAt.toISOString(), id: last.id }) : null,
  };
}

function toDto(r: Row): NotificationDto {
  const actor = r.actorId
    ? r.actorEmail === null
      ? { id: r.actorId, name: TEAM_MEMBER, gone: true, client: !!r.actorClient }
      : { id: r.actorId, name: personName({ name: r.actorName, email: r.actorEmail }, { reveal: false }), gone: !!r.actorGone, client: !!r.actorClient }
    : null;
  const seoUrl = r.seoPageKey ? seoAlertUrl(r.seoPageKey) : null;
  const alert = r.alertKind
    ? { kind: r.alertKind, text: adAlertText({ kind: r.alertKind, platform: r.alertPlatform ?? undefined, accountId: r.alertAccountId, campaignName: r.alertCampaignName, currency: r.alertCurrency ?? "", values: r.alertValues }) }
    : r.seoKind
      ? { kind: r.seoKind, text: seoAlertGroupText({ kind: r.seoKind, pageKey: r.seoPageKey ?? "", values: r.seoValues }, r.seoRunCount ?? 1), ...(seoUrl ? { seoUrl } : {}) }
      : null;
  const workflow = workflowOf(r);
  const count = r.count ?? 1;
  const postDate = postDateOf(r);
  const publishProblem = publishProblemOf(r);
  const disconnected = disconnectedOf(r);
  const problem = r.kind === "ACCOUNT_PROBLEM" ? problemOfNotice(r.workflowData) : null;
  const review = reviewOf(r);
  const reviewReply = reviewReplyOf(r);
  const postNotice = postNoticeOf(r);
  const meta = notificationMeta({ kind: r.kind, count, taskId: r.taskId, workflow, alert, adPlatform: r.alertPlatform, postDate, publishProblem, problem, review, postNotice });
  return { id: r.id, kind: r.kind, count, brandId: r.brandId, taskId: r.taskId, taskTitle: r.taskTitle, actor, alert, workflow, workflowId: r.workflowId, postDate, publishProblem, disconnected, problem, review, reviewReply, postNotice, ...meta, readAt: r.readAt?.toISOString() ?? null, createdAt: r.createdAt.toISOString() };
}

/** A WORKFLOW notice's workflow: what it stored when written, and the workflow's products and destinations (scope line). */
function workflowOf(r: Row): NotificationDto["workflow"] {
  const d = r.workflowData;
  const i = r.workflowInput;
  if (r.kind !== "WORKFLOW" || !r.workflowId || !d || !i) return null;
  return {
    id: r.workflowId, event: d.event, count: d.count ?? 0,
    ...(d.ready !== undefined ? { ready: d.ready } : {}),
    ...(d.stage ? { stage: d.stage } : {}),
    input: { productMode: i.productMode ?? "catalogue", productIds: i.productIds ?? [], targets: i.targets ?? [], ...(i.start ? { start: i.start } : {}) },
  };
}

/** A POST_DATE notice's post and dates, as stored when written (server/services/post-date.ts). */
function postDateOf(r: Row): NotificationDto["postDate"] {
  const d = r.workflowData as unknown as { itemId?: unknown; title?: unknown; op?: unknown; from?: unknown; to?: unknown; timeZone?: unknown } | null;
  if (r.kind !== "POST_DATE" || !d || typeof d.itemId !== "string") return null;
  const iso = (v: unknown) => (typeof v === "string" ? v : null);
  const op = d.op === "move" || d.op === "clear" ? d.op : "set";
  return { itemId: d.itemId, title: typeof d.title === "string" ? d.title : "", op, from: iso(d.from), to: iso(d.to), timeZone: typeof d.timeZone === "string" ? d.timeZone : "UTC" };
}

/** A PUBLISH_PROBLEM notice's post and reason, as stored when written (server/services/automations.ts; a booking lost to a disconnect: connections.ts). */
function publishProblemOf(r: Row): NotificationDto["publishProblem"] {
  const d = r.workflowData as unknown as { itemId?: unknown; title?: unknown; message?: unknown; cause?: unknown } | null;
  if (r.kind !== "PUBLISH_PROBLEM" || !d || typeof d.itemId !== "string") return null;
  return { itemId: d.itemId, title: typeof d.title === "string" ? d.title : "", message: typeof d.message === "string" ? d.message : "", ...(d.cause === "disconnected" && { cause: "disconnected" as const }), ...((r.count ?? 1) > 1 && r.brandName ? { project: r.brandName } : {}) };
}

/** A CHANNEL_DISCONNECTED notice's network and post count, as stored when written (server/content/disconnected.ts). */
function disconnectedOf(r: Row): NotificationDto["disconnected"] {
  const d = r.workflowData as unknown as { provider?: unknown; count?: unknown } | null;
  if (r.kind !== "CHANNEL_DISCONNECTED" || !d || typeof d.provider !== "string") return null;
  return { provider: d.provider, count: typeof d.count === "number" ? d.count : 0 };
}

/** A REVIEW_ALERT notice's review, as stored when written (server/notifications/reviews.ts): Google's id and stars only. */
function reviewOf(r: Row): NotificationDto["review"] {
  const d = r.workflowData as unknown as { reviewId?: unknown; rating?: unknown; changed?: unknown } | null;
  if (r.kind !== "REVIEW_ALERT" || !d || typeof d.reviewId !== "string" || typeof d.rating !== "number") return null;
  return { reviewId: d.reviewId, rating: d.rating, changed: d.changed === true };
}

/** A POST_NOTICE notice's event and message, as stored when written (server/content/post-messages.ts, server/notifications/post-steps.ts), and the project of one that shares a line. The client's id stays here. */
function postNoticeOf(r: Row): NotificationDto["postNotice"] {
  const d = r.workflowData as unknown as Record<string, unknown> | null;
  if (r.kind !== "POST_NOTICE" || !d || typeof d.itemId !== "string") return null;
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  return { event: text(d.event), itemId: d.itemId, title: text(d.title), text: text(d.text), ...(d.clientName ? { clientName: text(d.clientName) } : {}),
    ...(d.state === "ready" || d.state === "scheduled" || d.state === "edit" || d.state === "teamEdits" ? { state: d.state } : {}), ...(d.wasScheduled === true ? { wasScheduled: true as const } : {}), ...((GROUPED_POST_EVENTS as string[]).includes(text(d.event)) && r.brandName ? { project: r.brandName } : {}) };
}

/** A REVIEW_REPLY notice's event and count, as stored when written (server/google/review-drafts.ts): counts only. */
function reviewReplyOf(r: Row): NotificationDto["reviewReply"] {
  const d = r.workflowData as unknown as { event?: unknown; count?: unknown } | null;
  if (r.kind !== "REVIEW_REPLY" || !d || (d.event !== "drafts" && d.event !== "ai_failed" && d.event !== "problems")) return null;
  return { event: d.event, count: typeof d.count === "number" ? d.count : 0 };
}

/**
 * The bell's red number: what the bell's unread lines count, one per member of a bell group (listNotifications). A
 * network once for CHANNEL_DISCONNECTED (noticed weekly per network), a post once for PUBLISH_PROBLEM (noticed per
 * version), a post once for each step it waits at, a workflow's newest notice only (its "started" and later "ready for review" are one line), and each other
 * notice once. Counted as distinct keys: the group's partition (kind, brand, workflow) plus GROUP_KEY. The newer
 * workflow notice needs no visibility check of its own: a workflow's notices share its brand, so they are visible or
 * hidden together.
 * Counted exactly up to 100 groups, so the web shows "99+" from 100. The first read takes at most 101 rows (each with
 * its group key) and counts rows and groups: with 100 rows or fewer nothing was cut and the groups are the answer. Only
 * past 100 unread rows does a second read count distinct groups over all of them, LIMIT 100 on the groups (a LIMIT on
 * the rows let grouped rows crowd the 100: 132 unread showed "99" or less).
 * Why two reads, not one: without a row LIMIT the planner's estimate (each unread row times the visibility subplans)
 * passes jit_above_cost, and every poll paid ~30 ms of JIT for a 3-10 ms query. EXPLAIN ANALYZE on the test DB,
 * 2026-12-08, one person among 200,000 others' unread rows and 20,000 of their own read: the first read ~3 ms, no JIT
 * (cost ~37k); the distinct read ~35-50 ms, of it ~30 ms JIT (cost ~300k), 132 to 5,000 unread alike.
 * Again 2026-12-25, with 20,000 posts and mostly post notices: 8 ms (cost ~44k), 50 ms (~40 of it JIT, cost ~150k), and a
 * page of read notices 9 ms at cost ~79k: measure again before adding a condition to visibleNotificationsSql.
 * ceiling: a person past 100 unread pays the second read on each poll (one line for each decision on a post makes that
 * likelier); when that matters, keep a counter.
 * The same grouping lives in countUnread, listNotifications (the groups) and the web bell's header count (noticesIn in
 * web components/shell/notification-bell.tsx, which the DB check's bellUnread mirrors): change the three together. The
 * badge equals the sum of noticesIn over the unread rows.
 */
export async function countUnread(userId: string, workspaceId: string, problems = false): Promise<number> {
  const keys = Prisma.sql`
      SELECT n.kind::text || ':' || coalesce(n."brandId", '') || ':' || coalesce(n."workflowId", '') || ':' || ${GROUP_KEY} AS k
      FROM ${unreadRows(userId, workspaceId)} LEFT JOIN "Task" t ON t.id = n."taskId"
      WHERE ${await notificationWhereSql(userId, workspaceId, problems)}
        AND NOT (n.kind = 'WORKFLOW' AND n."workflowId" IS NOT NULL AND EXISTS (
          SELECT 1 FROM "Notification" m
          WHERE m."userId" = n."userId" AND m."workspaceId" = n."workspaceId" AND m."workflowId" = n."workflowId"
            AND m."readAt" IS NULL AND (m."createdAt", m.id) > (n."createdAt", n.id)))`;
  const [first] = await prisma.$queryRaw<{ rows: number; groups: number }[]>(Prisma.sql`
    SELECT count(*)::int AS rows, count(DISTINCT k)::int AS groups FROM (${keys} LIMIT 101) x`);
  if (!first || first.rows <= 100) return first?.groups ?? 0;
  const [all] = await prisma.$queryRaw<{ groups: number }[]>(Prisma.sql`SELECT count(*)::int AS groups FROM (SELECT DISTINCT k FROM (${keys}) r LIMIT 100) x`);
  return all?.groups ?? 0;
}

/** Mark the person's own notifications read in this workspace; ids of anyone else's match nothing. */
export type ReadWhich = string[] | "all" | { kind: NotificationKind; brandId: string; upTo: string; workflowId?: string; event?: string };

/**
 * Mark the person's own unread notices read: by id, all, or a bell group (one kind on one business, up to its newest;
 * a WORKFLOW group also names its workflow, so another workflow's stay unread, a POST_NOTICE group its event). Read all and a group leave the alerts of
 * a platform switched off (hidden by notificationWhereSql) unread: the person never saw them.
 */
export async function markRead(userId: string, workspaceId: string, which: ReadWhich, problems = false) {
  const filter: Prisma.NotificationWhereInput =
    which === "all" ? (problems ? {} : { kind: { not: "ACCOUNT_PROBLEM" } }) // a web that can't show them hasn't read them
    : Array.isArray(which) ? { id: { in: which } }
    : { kind: which.kind, brandId: which.brandId, createdAt: { lte: new Date(which.upTo) }, ...(which.workflowId ? { workflowId: which.workflowId } : {}), ...(which.event ? { data: { path: ["event"], equals: which.event } } : {}) };
  const shown = shownAdPlatforms();
  const unseen: Prisma.NotificationWhereInput = Array.isArray(which) || AD_BUDGET_PLATFORMS.length === shown.length ? {} : { NOT: { adAlert: { is: { platform: { notIn: [...shown] } } } } };
  const { count } = await prisma.notification.updateMany({
    where: { userId, workspaceId, readAt: null, ...filter, ...unseen },
    data: { readAt: new Date() },
  });
  return count;
}

/**
 * The /me/notifications routes: signed in, and a member of the workspace named by X-Workspace-Id (the current one).
 * Runs `handler` with the scope and answers its errors as problem+json.
 */
export async function notificationRoute(request: Request, handler: (userId: string, workspaceId: string) => Promise<Response>) {
  const userId = await requestUserId(request);
  if (!userId) return problemResponse({ type: "https://api.brandpilot/errors/unauthorized", title: "Unauthorized", status: 401, detail: "Sign in required" });
  const workspaceId = request.headers.get("X-Workspace-Id");
  if (!workspaceId) return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 400, detail: "X-Workspace-Id is required" });
  try {
    await requireWorkspaceMember(workspaceId, userId);
    return await handler(userId, workspaceId);
  } catch (error) {
    return taskProblem(error) ?? fromAccessError(error);
  }
}
