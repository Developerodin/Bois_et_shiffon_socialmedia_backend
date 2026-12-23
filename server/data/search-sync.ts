import type { DataSource, IntegrationConnection, Prisma } from "@prisma/client";
import { SEARCH_CONSOLE_ZONE, type SearchSitesDto } from "@/shared";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { prisma } from "@/server/db/prisma";
import { fetchSearchWindow, listSites, SearchConsoleError, type SearchDayResult } from "@/server/data/search-console";
import { backfillPlan, dailyWindow, dayOf, enqueueBackfill, firstIncompleteOf, registerSync, stopReason, switchSource, zoneToday } from "@/server/data/sources";
import type { SyncStop } from "@/server/data/sync-stop";
import { ProviderError } from "@/server/integrations/providers";
import { accessToken, renewed } from "@/server/services/connections";
import { reportFault } from "@/server/services/our-faults";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";
import { enqueueSeoDeclines } from "@/server/seo/declines";
import { enqueueSearchAiDays } from "./analytics-days";
import { readSearchHistory } from "./search-history";

/**
 * Search Console's side of the data sync (docs/superpowers/plans/2026-11-23-phase-2-data.md, Task 2): the SEARCH_CONSOLE
 * runner that writes SearchDay, and the site picker (GET google/sites, PUT data-sources/search-console). The client
 * (search-console.ts) only fetches; this module owns every write and every route-facing check.
 */

/** The sites the connection's Google account can read; a client stop comes back as SearchSitesStop. */
async function readSites(conn: IntegrationConnection) {
  const token = await accessToken(conn);
  try {
    return await listSites(token, conn.scopes);
  } catch (e) {
    if (e instanceof SearchConsoleError) throw new SearchSitesStop(e.reason);
    throw e;
  }
}

// ---- sync --------------------------------------------------------------------------------------------------------

/** Query rows (SearchQueryDay) older than this many days are deleted by housekeeping (13 months: same month last year). */
export const QUERY_RETENTION_DAYS = 400;

/** Backfill on a new site: 90 Google days, read 30 at a time, oldest first. Older days follow in the background (search-history.ts). */
export const BACKFILL_DAYS = 90;
export const BACKFILL_WINDOW_DAYS = 30;

type SourceKey = Pick<DataSource, "workspaceId" | "brandId" | "externalId">;
const asDate = (day: string) => new Date(`${day}T00:00:00Z`);

/**
 * Replaces each given (complete) day of a site: per day and dimension, delete then insert. A repeated or overlapping
 * run writes the same rows; a page Google dropped for a day is gone. A day's query rows (SearchQueryDay) are replaced
 * only when its query calls succeeded (`queriesComplete`): a failed query call never wipes rows an earlier run stored.
 * `queriesOnly`: the SITE and PAGE rows stay as they are (the history read's days that lack only queries).
 * Call inside a transaction.
 */
export async function replaceDays(tx: Prisma.TransactionClient, source: SourceKey, days: SearchDayResult[], { queriesOnly = false } = {}) {
  const { workspaceId, brandId, externalId: siteUrl } = source;
  let count = 0;
  for (const d of days) {
    const day = asDate(d.day);
    const base = { workspaceId, brandId, siteUrl, day };
    if (!queriesOnly) {
      for (const dimension of ["SITE", "PAGE"] as const) {
        await tx.searchDay.deleteMany({ where: { brandId, siteUrl, dimension, day, workspaceId } });
      }
      // The SITE row is written even at zero: it marks the day as read.
      const rows: Prisma.SearchDayCreateManyInput[] = [
        { ...base, dimension: "SITE", page: "", ...d.site },
        ...d.pages.map((p) => ({ ...base, dimension: "PAGE" as const, page: p.page, clicks: p.clicks, impressions: p.impressions, positionSum: p.positionSum })),
      ];
      await tx.searchDay.createMany({ data: rows });
      count += rows.length;
    }
    if (!d.queriesComplete) continue;
    // Per dimension, as SearchDay above: (brandId, siteUrl, dimension, day) is then a range on the unique index.
    for (const dimension of ["QUERY", "QUERY_PAGE"] as const) {
      await tx.searchQueryDay.deleteMany({ where: { brandId, siteUrl, dimension, day, workspaceId } });
    }
    const queryRows: Prisma.SearchQueryDayCreateManyInput[] = [
      ...d.queries.map((q) => ({ ...base, dimension: "QUERY" as const, query: q.query, page: "", clicks: q.clicks, impressions: q.impressions, positionSum: q.positionSum })),
      ...d.queryPages.map((q) => ({ ...base, dimension: "QUERY_PAGE" as const, query: q.query, page: q.page, clicks: q.clicks, impressions: q.impressions, positionSum: q.positionSum })),
    ];
    if (queryRows.length) await tx.searchQueryDay.createMany({ data: queryRows });
    count += queryRows.length;
  }
  return count;
}

/**
 * Daily and manual runs re-read Google's last 3 days (the newest ~2 are preliminary); backfill reads its window.
 * Each complete day is written in its own transaction, in day order, so a failure keeps the days before it (up to
 * ~1,500 rows a day with queries; one window-sized transaction would grow with the window). A permission stop writes nothing; a rate-limit (or time-cap)
 * stop writes the complete days before it ("rate_limited" or "partial"); the window is incomplete, so the backfill
 * chain retries it later.
 * A failed stop writes the complete days, then throws (retried). A refused access (401) is renewed and the window read
 * once more (renewed); refused again, it counts as failed.
 * halveOnCap: two query calls a day make a 30-day backfill window likelier to hit the client's time cap; a window
 * still capped after its retries is read again at half length.
 */
registerSync("SEARCH_CONSOLE", async (ctx) => {
  if (!ctx.connection) throw new ReconnectNeeded("Search Console source has no Google connection");
  const { from, to } = ctx.window ?? dailyWindow(zoneToday(SEARCH_CONSOLE_ZONE));
  const token = await accessToken(ctx.connection);
  let read = await fetchSearchWindow(token, ctx.source.externalId, from, to);
  if (read.stoppedReason === "reconnect") read = await fetchSearchWindow(await renewed(ctx.connection, token), ctx.source.externalId, from, to);
  const { days, problem } = read;
  const stop = read.stoppedReason === "reconnect" ? "failed" : read.stoppedReason;
  // The login works, so it isn't marked: the site, a permission left off, or our own project (ours).
  if (problem === "ours") await reportFault("search-console-off");
  if (stop === "permission") return { count: 0, reason: "permission", ...(problem && { cause: problem }) };
  const complete = days.filter((d) => d.complete);
  let count = 0;
  for (const d of complete) count += await prisma.$transaction((tx) => replaceDays(tx, ctx.source, [d]), { timeout: 30_000 });
  // After the write: a failed stop throws here (retried) with the finished days already kept.
  const reason = stopReason(stop, problem);
  // Where the figures end (searchReportedThrough). Google naming none clears it, but only a read up to the last synced
  // day says so of them all: an older backfill window has nothing to say about the newest days.
  // A stopped run leaves it: the days it would free weren't all read again. When only the search terms failed, it moves no
  // further than the first day without them: that day's old terms are still half counted. A day before it isn't waited
  // for, as no run reads it again.
  const before = firstIncompleteOf(ctx.source.settings);
  const unread = days.find((d) => !d.queriesComplete)?.day;
  const held = before && unread ? (before > unread ? before : unread) : null;
  const firstIncomplete = [read.firstIncomplete, held].filter((d) => !!d).sort()[0];
  const settings = stop ? undefined : firstIncomplete ? { set: { firstIncomplete } } : read.firstIncomplete === null && to >= (dayOf(ctx.source.syncedThrough) ?? "") ? { unset: ["firstIncomplete"] } : undefined;
  return { count, complete: !stop && complete.length === days.length, reason, settings, ...(ctx.window ? {} : { window: { from, to } }) };
  // Arrows: search-history.ts and analytics-days.ts import this module, so they may still be loading here.
}, { halveOnCap: true, afterRun: async (source, outcome, through) => {
  await enqueueSeoDeclines(source, outcome, through);
  await enqueueSearchAiDays(source);
}, history: (ctx) => readSearchHistory(ctx) });

// ---- site picker -------------------------------------------------------------------------------------------------

/** A picker request that can't go on, with the status and fixed text the route returns. */
export class SearchSiteError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 429 | 502 | 503, message: string) {
    super(message);
  }
}
class SearchSitesStop extends Error {
  constructor(readonly stop: SyncStop) {
    super(stop);
  }
}

type Scope = { workspaceId: string; brandId: string; userId: string };

/** Each live list call hits Google; per brand and person, shared by GET sites and PUT. */
export const PICKER_LIMIT = { limit: 20, windowMs: 60 * 60_000 };

async function liveSites(scope: Scope, connectionId: string) {
  // The connection must be this brand's Google connection; any other id is "not found", never "forbidden".
  const conn = await prisma.integrationConnection.findFirst({
    where: { id: connectionId, brandId: scope.brandId, workspaceId: scope.workspaceId, provider: "GOOGLE" },
  });
  if (!conn) throw new SearchSiteError(404, "Google connection not found");
  if (!(await hitRateLimit(`google-sites:${scope.brandId}:${scope.userId}`, PICKER_LIMIT.limit, PICKER_LIMIT.windowMs)).allowed) {
    throw new SearchSiteError(429, "Google sites were loaded too often. Try again later.");
  }
  try {
    return { conn, sites: await readSites(conn) };
  } catch (e) {
    if (e instanceof ReconnectNeeded) throw new SearchSiteError(409, "Reconnect Google to allow Search Console.");
    if (e instanceof ProviderError) throw new SearchSiteError(502, "Search Console didn't answer. Try again later."); // the access couldn't be renewed
    if (!(e instanceof SearchSitesStop)) throw e;
    if (e.stop === "reconnect" || e.stop === "missing_scope") throw new SearchSiteError(409, "Reconnect Google to allow Search Console.");
    if (e.stop === "rate_limited") throw new SearchSiteError(503, "Search Console is busy. Try again later.");
    if (e.stop === "permission") throw new SearchSiteError(409, "This Google account can't read Search Console. Reconnect it and allow access.");
    throw new SearchSiteError(502, "Search Console didn't answer. Try again later.");
  }
}

/** GET google/sites: the verified sites of this Google connection, and the brand's chosen site if any (none while its login doesn't work: choosing it again reads it through this one). */
export async function listSearchSites(scope: Scope, connectionId: string): Promise<SearchSitesDto> {
  const { sites } = await liveSites(scope, connectionId);
  const chosen = await prisma.dataSource.findFirst({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "SEARCH_CONSOLE", status: { not: "OFF" } },
    select: { externalId: true, connectionId: true },
  });
  const read = chosen?.connectionId ? await prisma.integrationConnection.count({ where: { id: chosen.connectionId, brandId: scope.brandId, status: "ACTIVE" } }) : 0;
  return { sites: sites.map((s) => ({ siteUrl: s.siteUrl, permissionLevel: s.permissionLevel })), chosen: read ? chosen!.externalId : null };
}

/**
 * PUT data-sources/search-console: the site must be in the connection's live list. As saveAdSource does: the same site
 * through the same login while it's on changes nothing; else the brand's source for it (re)starts, any other site's goes
 * OFF (its rows are kept and read by siteUrl), their queued backfill windows are dropped, the change is audited with the
 * site before it, and the first backfill window is queued. The caller kicks the runner.
 * ponytail: two people picking different sites in the same instant can leave both on; the next pick settles it.
 */
export async function chooseSearchSite(scope: Scope, body: { connectionId: string; siteUrl: string }, now = new Date()) {
  const { conn, sites } = await liveSites(scope, body.connectionId);
  if (!sites.some((s) => s.siteUrl === body.siteUrl)) throw new SearchSiteError(400, "That site isn't one this Google account can read.");
  const where = { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "SEARCH_CONSOLE" as const };
  const plan = backfillPlan(zoneToday(SEARCH_CONSOLE_ZONE, now), BACKFILL_DAYS, BACKFILL_WINDOW_DAYS);
  const fields = { connectionId: conn.id, label: body.siteUrl, settings: { reportsIn: SEARCH_CONSOLE_ZONE, backfill: plan } };
  const { source, restarted } = await prisma.$transaction(async (tx) => {
    const isSame = (s: DataSource) => s.status !== "OFF" && s.connectionId === conn.id;
    const { source, changed, others, existing } = await switchSource(tx, where, body.siteUrl, isSame, () => fields);
    if (!changed) return { source, restarted: false };
    const same = existing && existing.status !== "OFF" ? existing : null;
    await tx.auditEvent.create({
      data: {
        workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId,
        action: "analytics.search_site.chosen", entityType: "IntegrationConnection", entityId: conn.id,
        metadata: { siteUrl: body.siteUrl, previous: (others[0] ?? same)?.externalId ?? null },
      },
    });
    return { source, restarted: true };
  });
  if (restarted) await enqueueBackfill(source, plan);
  return source;
}
