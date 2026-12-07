import { Prisma, type OpportunityStatus } from "@prisma/client";
import { z } from "zod";
import { brandZone } from "@/server/brand-zone";
import { dayStart, wallTime, WallTimeError, zonedInstant } from "@/server/content/offer-checks";
import { heldWorkflowIds, ideasInWorkflow } from "@/server/content/workflow-ideas";
import { prisma } from "@/server/db/prisma";

/**
 * An idea's lifecycle: a person's decisions on it, and the sweep that moves it on its own. A person's change locks the
 * rows (FOR UPDATE), repeats the full predicate in the write, stamps statusAt/statusByUserId and writes one AuditEvent
 * per idea with its `from`, all in one transaction. Nothing deletes an idea. Transitions:
 *
 *   person   NEW|SNOOZED|NEEDS_REFRESH|DISMISSED|ARCHIVED → SHORTLISTED   (shortlist)
 *   person   SHORTLISTED|SNOOZED|NEEDS_REFRESH|DISMISSED|ARCHIVED → NEW   (restore; from NEEDS_REFRESH "keep as is": evidenceAt = now)
 *   person   NEW|SHORTLISTED|NEEDS_REFRESH|SNOOZED → SNOOZED              (snooze; again moves the date)
 *   person   any but PLANNED → DISMISSED (reason?) | ARCHIVED              (EXPIRED only goes these two ways)
 *   person   an idea a workflow holds, or PLANNED: refused for every action
 *   sweep    NEW|SHORTLISTED|SNOOZED with validUntil passed → EXPIRED   (only ideas with a validUntil; PLANNED never)
 *   sweep    SNOOZED with snoozedUntil passed → NEW                     (the lists read it as To review before that)
 *   sweep    NEW, EVERGREEN, evidenceAt older than REFRESH_AFTER_DAYS → NEEDS_REFRESH (UNKNOWN timing never)
 *   Planner  NEW|SHORTLISTED → PLANNED (planner.ts)
 *   workflow PLANNED → SHORTLISTED when a cancelled workflow leaves it no live post (workflow-ideas.ts reopenIdeas)
 *   Scout    refreshes only NEW ideas on found-again (scout.ts); a DISMISSED one is never rewritten or resurfaced
 */

type Scope = { workspaceId: string; brandId: string };

/** The most ideas one bulk request changes (all or none). */
export const BULK_MAX = 100;
/** An evergreen idea whose evidence is older than this asks for a re-check (NEEDS_REFRESH). */
export const REFRESH_AFTER_DAYS = 90;
/** The furthest a snooze may go. */
export const SNOOZE_MAX_DAYS = 180;
/** A snooze ends at this brand-local time on its day. */
const SNOOZE_WAKE = "09:00";
const DAY_MS = 86_400_000;

const reasonText = z.preprocess((v) => (typeof v === "string" ? v.replace(/\p{Cc}+/gu, " ").trim() : v), z.string().max(300));

export const IdeaAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("shortlist") }),
  z.object({ action: z.literal("restore") }),
  z.object({ action: z.literal("archive") }),
  // Control characters and newlines become spaces: shown on one line, and read by Scout as negative feedback.
  z.object({ action: z.literal("dismiss"), reason: reasonText.optional() }),
  // tomorrow / next_week (7 days) / a brand-local day "YYYY-MM-DD": back in To review at 09:00 brand time that day.
  z.object({ action: z.literal("snooze"), until: z.union([z.literal("tomorrow"), z.literal("next_week"), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]) }),
]);
export type IdeaAction = z.infer<typeof IdeaAction>;

const TARGET = { shortlist: "SHORTLISTED", restore: "NEW", dismiss: "DISMISSED", snooze: "SNOOZED", archive: "ARCHIVED" } as const satisfies Record<IdeaAction["action"], OpportunityStatus>;
const FROM: Record<IdeaAction["action"], OpportunityStatus[]> = {
  shortlist: ["NEW", "SNOOZED", "NEEDS_REFRESH", "DISMISSED", "ARCHIVED"],
  restore: ["SHORTLISTED", "SNOOZED", "NEEDS_REFRESH", "DISMISSED", "ARCHIVED"],
  snooze: ["NEW", "SHORTLISTED", "NEEDS_REFRESH", "SNOOZED"],
  dismiss: ["NEW", "SHORTLISTED", "SNOOZED", "NEEDS_REFRESH", "EXPIRED", "ARCHIVED"],
  archive: ["NEW", "SHORTLISTED", "SNOOZED", "NEEDS_REFRESH", "EXPIRED", "DISMISSED"],
};
/** Actions that put an idea back in play: refused once its window has passed. */
const REVIVES = new Set<IdeaAction["action"]>(["shortlist", "restore", "snooze"]);

/** changed: each idea this request moved, with the status it had before (the web's Undo restores it); none on a retry. */
export type ActionResult = { ok: true; changed: { id: string; from: OpportunityStatus }[] } | { ok: false; status: 404 | 409 | 422; detail: string; ids?: string[] };

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** The instant a snooze ends (09:00 brand time on the chosen day, the day's start if 09:00 doesn't exist), or why not. */
export function snoozeEnd(until: string, now: Date, timeZone: string): Date | string {
  const today = wallTime(now, timeZone).slice(0, 10);
  const day = until === "tomorrow" ? addDays(today, 1) : until === "next_week" ? addDays(today, 7) : until;
  if (Number.isNaN(Date.parse(`${day}T00:00:00Z`)) || addDays(day, 0) !== day) return "until: not a date";
  if (day <= today) return "until: a day after today";
  if (day > addDays(today, SNOOZE_MAX_DAYS)) return `until: at most ${SNOOZE_MAX_DAYS} days ahead`;
  try {
    return zonedInstant(`${day}T${SNOOZE_WAKE}`, timeZone);
  } catch (e) {
    if (e instanceof WallTimeError) return dayStart(day, timeZone);
    throw e;
  }
}

/** validUntil for an idea good through a brand-local day: the end of that day (the next brand-local midnight). */
export const validUntilFor = (lastDay: string, timeZone: string) => dayStart(addDays(lastDay, 1), timeZone);

const blocked = (r: { status: OpportunityStatus; validUntil: Date | null }, a: IdeaAction["action"], now: Date) =>
  !FROM[a].includes(r.status) || (REVIVES.has(a) && r.validUntil !== null && r.validUntil <= now);

class Conflict extends Error {}

/**
 * One action on one or more of the brand's ideas, all or none. An id that isn't this brand's (missing, or another
 * brand's or workspace's: the same answer) is a 404 naming them; an idea the action can't take (planned, held by a
 * workflow, expired for a revive) a 409 naming them; nothing changes either way. An idea already in the target status
 * counts as done without a write (a retried request changes nothing), except a snooze, which moves the date.
 */
export async function applyIdeaAction(scope: Scope & { userId: string }, rawIds: string[], act: IdeaAction, now = new Date()): Promise<ActionResult> {
  const ids = [...new Set(rawIds)];
  if (!ids.length || ids.length > BULK_MAX) return { ok: false, status: 422, detail: `ids: 1 to ${BULK_MAX}` };
  const to = TARGET[act.action];
  let snoozedUntil: Date | null = null;
  if (act.action === "snooze") {
    const end = snoozeEnd(act.until, now, (await brandZone(scope)).timeZone);
    if (typeof end === "string") return { ok: false, status: 422, detail: end };
    snoozedUntil = end;
  }
  try {
    return await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string; status: OpportunityStatus; validUntil: Date | null; workflowId: string | null }[]>`
        SELECT id, status, "validUntil", "workflowId" FROM "Opportunity"
        WHERE id = ANY(${ids}::text[]) AND "workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId}
        FOR UPDATE`;
      if (rows.length !== ids.length) return { ok: false, status: 404, detail: "Not found", ids: ids.filter((id) => !rows.some((r) => r.id === id)) } as const;
      const held = await ideasInWorkflow(scope, rows);
      const refused = rows.filter((r) => r.status !== to && (held.has(r.id) || blocked(r, act.action, now)));
      if (refused.length) return { ok: false, status: 409, detail: "Planned, waiting in a workflow, or past its window", ids: refused.map((r) => r.id) } as const;
      const change = rows.filter((r) => r.status !== to || act.action === "snooze");
      if (!change.length) return { ok: true, changed: [] } as const;
      const holding = await heldWorkflowIds(scope);
      const data: Prisma.OpportunityUpdateManyMutationInput = {
        status: to, statusAt: now, statusByUserId: scope.userId, snoozedUntil,
        dismissReason: act.action === "dismiss" ? act.reason || null : null,
      };
      // The full predicate again, per status read, never only the ids: scope, from-status, no workflow hold, the window
      // for a revive. Rows are locked, so a short count means a hold appeared meanwhile: all of it rolls back.
      for (const from of new Set(change.map((r) => r.status))) {
        const these = change.filter((r) => r.status === from).map((r) => r.id);
        const where: Prisma.OpportunityWhereInput = {
          id: { in: these }, workspaceId: scope.workspaceId, brandId: scope.brandId, status: from,
          OR: [{ workflowId: null }, { workflowId: { notIn: holding } }],
          ...(REVIVES.has(act.action) ? { AND: [{ OR: [{ validUntil: null }, { validUntil: { gt: now } }] }] } : {}),
        };
        // "Keep as is" on an idea asking for a re-check: the person vouches for its evidence.
        const vouch = from === "NEEDS_REFRESH" && (to === "NEW" || to === "SHORTLISTED") ? { evidenceAt: now } : {};
        const { count } = await tx.opportunity.updateMany({ where, data: { ...data, ...vouch } });
        if (count !== these.length) throw new Conflict();
      }
      await tx.auditEvent.createMany({
        data: change.map((r) => ({
          workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action: `opportunity.${to.toLowerCase()}`, entityType: "Opportunity", entityId: r.id,
          metadata: { from: r.status, to, ...(act.action === "dismiss" && act.reason ? { reason: act.reason } : {}), ...(snoozedUntil ? { until: snoozedUntil.toISOString() } : {}), ...(ids.length > 1 ? { bulk: true } : {}) },
        })),
      });
      return { ok: true, changed: change.map((r) => ({ id: r.id, from: r.status })) } as const;
    });
  } catch (e) {
    if (e instanceof Conflict) return { ok: false, status: 409, detail: "An idea changed meanwhile; nothing was changed" };
    throw e;
  }
}

/** The problem (for problemResponse) of a refused request: plain data, so the sweep's importers don't load next/server. */
export const actionProblem = (r: Extract<ActionResult, { ok: false }>) => ({
  type: `https://api.brandpilot/errors/${r.status === 404 ? "not-found" : r.status === 409 ? "conflict" : "validation"}`,
  title: r.status === 404 ? "Not found" : r.status === 409 ? "Can't change these ideas" : "Invalid request",
  status: r.status, detail: r.detail, ...(r.ids ? { ids: r.ids } : {}),
});

const SWEEP_BATCH = 1000;

/**
 * Moves every idea matching `where` to `to` as the system, in batches: guarded on the same predicate and audited
 * (actorUserId null, metadata { from, to, sweep: true }) in one transaction. statusAt/statusByUserId stay the last
 * person's decision.
 */
async function moveAll(where: Prisma.OpportunityWhereInput, to: OpportunityStatus, now: Date, why: string): Promise<number> {
  let moved = 0;
  for (;;) {
    const n = await prisma.$transaction(async (tx) => {
      const rows = await tx.opportunity.findMany({ where, select: { id: true, workspaceId: true, brandId: true, status: true }, take: SWEEP_BATCH });
      if (!rows.length) return 0;
      const { count } = await tx.opportunity.updateMany({ where: { AND: [where, { id: { in: rows.map((r) => r.id) } }] }, data: { status: to } });
      // A person changed one meanwhile: roll the batch back (no audit for a move that didn't happen); the next sweep retries.
      if (count !== rows.length) throw new Error("idea sweep: an idea changed meanwhile");
      await tx.auditEvent.createMany({
        data: rows.map((r) => ({ workspaceId: r.workspaceId, brandId: r.brandId, actorUserId: null, action: `opportunity.${to.toLowerCase()}`, entityType: "Opportunity", entityId: r.id, metadata: { from: r.status, to, why, sweep: true, at: now.toISOString() } })),
      });
      return rows.length;
    });
    moved += n;
    if (n < SWEEP_BATCH) return moved;
  }
}

/**
 * The idea sweep: a step of the daily sweep (server/jobs/runner.ts, once a UTC day; off where WORKER_DAILY_SWEEP is).
 * The lists read snooze dates and windows in their queries (opportunity-list.ts), so the sweep only catches the stored
 * status up; it is idempotent. Ideas a workflow holds are left alone. `scope` limits it to one brand (tests).
 * ponytail: one global pass; past ~1M ideas make the status indexes partial.
 */
export async function settleIdeas(scope: Scope | null = null, now = new Date()) {
  const holding = await heldWorkflowIds(scope);
  const base: Prisma.OpportunityWhereInput = { ...(scope ? { workspaceId: scope.workspaceId, brandId: scope.brandId } : {}), OR: [{ workflowId: null }, { workflowId: { notIn: holding } }] };
  const expired = await moveAll({ ...base, status: { in: ["NEW", "SHORTLISTED", "SNOOZED"] }, validUntil: { lte: now } }, "EXPIRED", now, "past validUntil");
  const woke = await moveAll({ ...base, status: "SNOOZED", snoozedUntil: { lte: now } }, "NEW", now, "snooze ended");
  const stale = await moveAll({ ...base, status: "NEW", timingKind: "EVERGREEN", evidenceAt: { lt: new Date(now.getTime() - REFRESH_AFTER_DAYS * DAY_MS) } }, "NEEDS_REFRESH", now, `evidence older than ${REFRESH_AFTER_DAYS} days`);
  return { expired, woke, stale };
}

type Decided = "SHORTLISTED" | "DISMISSED" | "SNOOZED" | "ARCHIVED";
type Tally = Record<Decided, number>;
export type IdeaDecisionSummary = {
  /** Per catalogue product id, per channel, and in all: how many ideas people moved to each decision. */
  byProduct: Record<string, Tally>;
  byChannel: Record<string, Tally>;
  total: Tally;
  /** Mean snooze length in days (SNOOZED decisions with an until). */
  snoozeDays: number | null;
  /** The latest dismissal reasons, newest first, with the idea's title. */
  dismissReasons: { title: string; reason: string; at: string }[];
};
const SUMMARY_ROWS = 2000;
const SUMMARY_REASONS = 20;

/**
 * People's decisions on the brand's ideas since a date, for Scout's prompt (scout-smart): from the AuditEvents the
 * lifecycle writes (person actors only; the sweep's are left out). ARCHIVED is counted apart from DISMISSED: it is a
 * neutral "put away", not negative feedback. A dismissal counts against the idea's products, never blacklists them.
 * Bounded: the latest SUMMARY_ROWS decisions and SUMMARY_REASONS reasons. No theme yet (no theme column).
 */
export async function ideaDecisionSummary(scope: Scope, since: Date): Promise<IdeaDecisionSummary> {
  const events = await prisma.auditEvent.findMany({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, entityType: "Opportunity", actorUserId: { not: null }, createdAt: { gte: since }, action: { in: ["opportunity.shortlisted", "opportunity.dismissed", "opportunity.snoozed", "opportunity.archived"] } },
    select: { entityId: true, action: true, metadata: true, createdAt: true },
    orderBy: { createdAt: "desc" },
    take: SUMMARY_ROWS,
  });
  const ideas = await prisma.opportunity.findMany({
    where: { id: { in: [...new Set(events.map((e) => e.entityId))] }, workspaceId: scope.workspaceId, brandId: scope.brandId },
    select: { id: true, title: true, productIds: true, channels: true },
  });
  const byIdea = new Map(ideas.map((i) => [i.id, i]));
  const zero = (): Tally => ({ SHORTLISTED: 0, DISMISSED: 0, SNOOZED: 0, ARCHIVED: 0 });
  const out: IdeaDecisionSummary = { byProduct: {}, byChannel: {}, total: zero(), snoozeDays: null, dismissReasons: [] };
  let snoozeSum = 0;
  let snoozes = 0;
  for (const e of events) {
    const idea = byIdea.get(e.entityId);
    if (!idea) continue;
    const to = e.action.slice("opportunity.".length).toUpperCase() as Decided;
    out.total[to]++;
    for (const p of idea.productIds) (out.byProduct[p] ??= zero())[to]++;
    for (const c of idea.channels) (out.byChannel[c] ??= zero())[to]++;
    const meta = (e.metadata ?? {}) as { until?: string; reason?: string };
    if (to === "SNOOZED" && meta.until) {
      snoozeSum += (Date.parse(meta.until) - e.createdAt.getTime()) / DAY_MS;
      snoozes++;
    }
    if (to === "DISMISSED" && meta.reason && out.dismissReasons.length < SUMMARY_REASONS) out.dismissReasons.push({ title: idea.title, reason: meta.reason, at: e.createdAt.toISOString() });
  }
  out.snoozeDays = snoozes ? Math.round((snoozeSum / snoozes) * 10) / 10 : null;
  return out;
}
