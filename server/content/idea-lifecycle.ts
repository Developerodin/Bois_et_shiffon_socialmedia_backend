import { Prisma, type OpportunityStatus } from "@prisma/client";
import { z } from "zod";
import { problemResponse } from "@/server/api/http-error";
import { brandZone } from "@/server/brand-zone";
import { dayStart, wallTime } from "@/server/content/offer-checks";
import { prisma } from "@/server/db/prisma";

/**
 * An idea's lifecycle: what a person may do to it, and the sweep that moves it on its own. Every change is guarded on
 * the status it was read in, stamps statusAt/statusByUserId and writes one AuditEvent per idea in the same transaction.
 * Nothing here deletes an idea.
 *
 * NEW ─shortlist→ SHORTLISTED ─(Planner)→ PLANNED            DISMISSED, EXPIRED: History
 * NEW/SHORTLISTED/NEEDS_REFRESH ─snooze→ SNOOZED ─(snoozedUntil)→ NEW
 * any but PLANNED/EXPIRED ─dismiss→ DISMISSED ─restore→ NEW
 * time-sensitive past validUntil ─(sweep)→ EXPIRED;  evergreen NEW with evidence older than REFRESH_AFTER_DAYS → NEEDS_REFRESH
 */

type Scope = { workspaceId: string; brandId: string };

/** The most ideas one bulk request changes (all or none). */
export const BULK_MAX = 100;
/** An evergreen idea's evidence older than this asks for a re-check (NEEDS_REFRESH). */
export const REFRESH_AFTER_DAYS = 90;
/** The furthest a snooze may go. */
export const SNOOZE_MAX_DAYS = 365;
const DAY_MS = 86_400_000;

export const IdeaAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("shortlist") }),
  z.object({ action: z.literal("restore") }),
  z.object({ action: z.literal("dismiss"), reason: z.string().trim().max(500).optional() }),
  // tomorrow / next_week (7 days) / a brand-local day "YYYY-MM-DD": it returns to To review at that day's start.
  z.object({ action: z.literal("snooze"), until: z.union([z.literal("tomorrow"), z.literal("next_week"), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]) }),
]);
export type IdeaAction = z.infer<typeof IdeaAction>;

const TARGET = { shortlist: "SHORTLISTED", restore: "NEW", dismiss: "DISMISSED", snooze: "SNOOZED" } as const satisfies Record<IdeaAction["action"], OpportunityStatus>;
/** The statuses each action applies to. PLANNED is locked (its posts exist); EXPIRED stays in History. */
const FROM: Record<IdeaAction["action"], OpportunityStatus[]> = {
  shortlist: ["NEW", "SNOOZED", "NEEDS_REFRESH", "DISMISSED"],
  restore: ["SHORTLISTED", "SNOOZED", "DISMISSED", "NEEDS_REFRESH"],
  dismiss: ["NEW", "SHORTLISTED", "SNOOZED", "NEEDS_REFRESH"],
  snooze: ["NEW", "SHORTLISTED", "NEEDS_REFRESH", "SNOOZED"],
};

export type ActionResult = { ok: true; changed: number } | { ok: false; status: 404 | 409 | 422; detail: string; ids?: string[] };

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** The instant a snooze ends: the start of the chosen brand-local day; a string when the day is refused. */
export function snoozeEnd(until: string, now: Date, timeZone: string): Date | string {
  const today = wallTime(now, timeZone).slice(0, 10);
  const day = until === "tomorrow" ? addDays(today, 1) : until === "next_week" ? addDays(today, 7) : until;
  if (Number.isNaN(Date.parse(`${day}T00:00:00Z`)) || addDays(day, 0) !== day) return "until: not a date";
  if (day <= today) return "until: a day after today";
  if (day > addDays(today, SNOOZE_MAX_DAYS)) return `until: at most ${SNOOZE_MAX_DAYS} days ahead`;
  return dayStart(day, timeZone);
}

/** validUntil for an idea good through a brand-local day: the start of the next day (Scout writes it; expiry compares instants). */
export const validUntilFor = (lastDay: string, timeZone: string) => dayStart(addDays(lastDay, 1), timeZone);

/** The problem response for a refused action. */
export const actionProblem = (r: Exclude<ActionResult, { ok: true }>) =>
  problemResponse({ type: `https://api.brandpilot/errors/${r.status === 404 ? "not-found" : r.status === 409 ? "conflict" : "validation"}`, title: r.status === 404 ? "Not found" : r.status === 409 ? "Can't change these ideas" : "Invalid request", status: r.status, detail: r.detail, ...(r.ids ? { ids: r.ids } : {}) });

class Conflict extends Error {}

/**
 * Applies one action to one or more of the brand's ideas, all or none: an id that isn't the brand's is a 404, an idea
 * the action can't apply to (or one past its window, except for dismiss) a 409 naming them, and nothing changes. An idea
 * already in the target status counts as done (a retried request changes nothing), except snooze, which moves the date.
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
      const rows = await tx.opportunity.findMany({ where: { id: { in: ids }, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { id: true, status: true, validUntil: true } });
      if (rows.length !== ids.length) return { ok: false, status: 404, detail: "Not found", ids: ids.filter((id) => !rows.some((r) => r.id === id)) } as const;
      const blocked = rows.filter((r) => (r.status !== to && !FROM[act.action].includes(r.status)) || (act.action !== "dismiss" && r.status !== to && r.validUntil && r.validUntil <= now));
      if (blocked.length) return { ok: false, status: 409, detail: "Planned, expired or past its window", ids: blocked.map((r) => r.id) } as const;
      const change = rows.filter((r) => r.status !== to || act.action === "snooze");
      if (!change.length) return { ok: true, changed: 0 } as const;
      const data: Prisma.OpportunityUpdateManyMutationInput = {
        status: to, statusAt: now, statusByUserId: scope.userId, snoozedUntil,
        dismissReason: act.action === "dismiss" ? act.reason || null : null,
      };
      // Per status read, guarded on it: a concurrent change (the Planner marking it PLANNED) makes the count short → 409.
      for (const from of new Set(change.map((r) => r.status))) {
        const these = change.filter((r) => r.status === from).map((r) => r.id);
        // A person shortlisting or restoring an idea that asked for a re-check vouches for its evidence.
        const vouch = from === "NEEDS_REFRESH" && (to === "SHORTLISTED" || to === "NEW") ? { evidenceAt: now } : {};
        const { count } = await tx.opportunity.updateMany({ where: { id: { in: these }, brandId: scope.brandId, status: from }, data: { ...data, ...vouch } });
        if (count !== these.length) throw new Conflict();
      }
      await tx.auditEvent.createMany({
        data: change.map((r) => ({
          workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action: `opportunity.${to.toLowerCase()}`, entityType: "Opportunity", entityId: r.id,
          metadata: { from: r.status, to, ...(act.action === "dismiss" && act.reason ? { reason: act.reason } : {}), ...(snoozedUntil ? { until: snoozedUntil.toISOString() } : {}), ...(ids.length > 1 ? { bulk: ids.length } : {}) },
        })),
      });
      return { ok: true, changed: change.length } as const;
    });
  } catch (e) {
    if (e instanceof Conflict) return { ok: false, status: 409, detail: "Changed by someone else meanwhile; nothing was changed" };
    throw e;
  }
}

const SWEEP_BATCH = 1000;

/** Moves every matching idea to `to` as the system (no user), in batches, each guarded and audited in one transaction. */
async function moveAll(where: Prisma.OpportunityWhereInput, to: OpportunityStatus, now: Date, reason: string): Promise<number> {
  let moved = 0;
  for (;;) {
    const n = await prisma.$transaction(async (tx) => {
      const rows = await tx.opportunity.findMany({ where, select: { id: true, workspaceId: true, brandId: true, status: true }, take: SWEEP_BATCH });
      if (!rows.length) return 0;
      // Guarded on the same predicate: a row a person changed meanwhile is left alone (and not audited as moved).
      const { count } = await tx.opportunity.updateMany({ where: { AND: [where, { id: { in: rows.map((r) => r.id) } }] }, data: { status: to, statusAt: now, statusByUserId: null, snoozedUntil: null } });
      if (count !== rows.length) throw new Error("idea sweep: rows changed meanwhile"); // the transaction rolls back; the next sweep retries
      await tx.auditEvent.createMany({
        data: rows.map((r) => ({ workspaceId: r.workspaceId, brandId: r.brandId, actorUserId: null, action: `opportunity.${to.toLowerCase()}`, entityType: "Opportunity", entityId: r.id, metadata: { from: r.status, to, reason } })),
      });
      return rows.length;
    });
    moved += n;
    if (n < SWEEP_BATCH) return moved;
  }
}

/**
 * The idea sweep, for one brand (before its ideas are listed) or every brand (the daily sweep). Idempotent. In order:
 * time-sensitive ideas past validUntil expire (a snoozed one too: it would return already stale); due snoozes return to
 * NEW; evergreen NEW ideas whose evidence is older than REFRESH_AFTER_DAYS ask for a re-check. Shortlisted ideas don't
 * go to NEEDS_REFRESH: a person chose them, and the Planner plans from the shortlist.
 * Expiry follows the brand-local day because validUntil is stored as the start of the brand-local day after the last.
 */
export async function settleIdeas(scope: Scope | null, now = new Date()) {
  const brand: Prisma.OpportunityWhereInput = scope ? { workspaceId: scope.workspaceId, brandId: scope.brandId } : {};
  const expired = await moveAll({ ...brand, status: { in: ["NEW", "SHORTLISTED", "SNOOZED", "NEEDS_REFRESH"] }, validUntil: { lte: now } }, "EXPIRED", now, "past validUntil");
  const woke = await moveAll({ ...brand, status: "SNOOZED", snoozedUntil: { lte: now } }, "NEW", now, "snooze ended");
  const stale = await moveAll({ ...brand, status: "NEW", validUntil: null, evidenceAt: { lt: new Date(now.getTime() - REFRESH_AFTER_DAYS * DAY_MS) } }, "NEEDS_REFRESH", now, "evidence older than refresh age");
  return { expired, woke, stale };
}
