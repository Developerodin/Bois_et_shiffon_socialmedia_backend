import { period, type AdminLogsResponse, type LogKind } from "@/shared";
import { adminOnly, queryOf, usdInr, wire } from "@/server/api/admin-route";
import { LOG_FILTERS, pageCount, parseCursor, peopleMatching, pickerOptions, platformLogs, recordWorkspaceView } from "@/server/services/platform-admin";

/**
 * Platform admin → one log, newest first. Takes the Logs page's query (log, status, days, before, ws, who, tests);
 * `workspaceId` scopes it to one workspace (and then ws, who and tests don't apply). E-mails belong to no workspace, so with one that log falls back to the audit log, as an unknown one does; jobs have no person, so who doesn't apply to them. Narrowed to a workspace either way, it records that the admin opened it and sends the rows' texts, which platform-wide rows leave out (platformLogs).
 */
export async function GET(request: Request) {
  const admin = await adminOnly(request);
  if (admin instanceof Response) return admin;
  const q = queryOf(request);
  const scoped = q.workspaceId || undefined;
  const known = q.log && Object.hasOwn(LOG_FILTERS, q.log) && !(q.log === "email" && (scoped || q.ws));
  const kind = (known ? q.log : "audit") as LogKind;
  const status = LOG_FILTERS[kind].some((f) => f.value === q.status) ? q.status! : null;
  const tests = !scoped && kind === "calls" && q.tests === "1";
  const ws = scoped ? undefined : q.ws || undefined;
  const who = scoped ? undefined : q.who?.trim().slice(0, 254) || undefined; // as long as an address can be
  const opened = scoped ?? ws;
  const [l, workspaces, rate] = await Promise.all([
    peopleMatching(kind === "email" ? undefined : who).then((actorIds) => platformLogs({ kind, workspaceId: opened, actorIds, to: who, status: status ?? undefined, includeTests: tests, days: period(q.days).days, before: parseCursor(q.before) })),
    scoped ? null : pickerOptions().then((o) => o.workspaces),
    usdInr(),
    opened && recordWorkspaceView(opened, admin),
  ]);
  const body = wire({ kind, status, filters: LOG_FILTERS[kind], total: l.total, capped: l.capped, pages: pageCount(l.total), next: l.next ?? null, rows: l.rows, workspaces, usdInr: rate }) satisfies AdminLogsResponse;
  return Response.json(body);
}
