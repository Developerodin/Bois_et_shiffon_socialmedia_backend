import { createHash, randomUUID } from "node:crypto";
import { Prisma, type OpportunityStatus, type OpportunityTimingKind } from "@prisma/client";
import { z } from "zod";
import { hitRateLimit, limitKey } from "@/server/auth/rate-limit";
import { brandZone } from "@/server/brand-zone";
import { DAY_MS, dayStart, wallTime, WallTimeError, zonedInstant } from "@/server/content/offer-checks";
import { notHeld, resolveIdeasWhere, type IdeasQuery } from "@/server/content/opportunity-list";
import { heldWorkflowIds, liveIdea } from "@/server/content/workflow-ideas";
import { prisma } from "@/server/db/prisma";
import {
  IDEA_ACTION_FROM, IDEA_ACTION_TARGET, IDEA_BULK_MAX, IDEA_EXPIRABLE, IDEA_FILTER_BULK_MAX, IDEA_ROW_BUDGET, IDEA_ROWS_WINDOW_MS, IDEA_UNDO_HEADROOM, IDEA_PLANNABLE, IDEA_REASON_MAX, IDEA_REVIVES, IDEA_SNOOZE_MAX_DAYS, IDEA_SNOOZE_PRESET_DAYS,
  IDEA_SNOOZE_PRESETS, IDEA_STATUSES, ideaActionAllowed, type IdeaActionKey, type IdeaBulkResult, type IdeaFilterPreview, type IdeaFilterResult, type IdeaRowView, type IdeaStatus,
} from "@/shared";

/**
 * An idea's lifecycle: a person's decisions on it, and the sweep that moves it on its own. The rules a person's action
 * follows are pure and shared with the web (shared/ideas.ts: IDEA_ACTION_TARGET, IDEA_ACTION_FROM, IDEA_REVIVES,
 * ideaActionAllowed); this module applies them. A person's change locks the rows (FOR UPDATE), repeats the full
 * predicate in the write, stamps statusAt/statusByUserId and writes one AuditEvent per idea with its `from`, all in one
 * transaction. Nothing deletes an idea. Transitions:
 *
 *   person   NEW|SNOOZED|NEEDS_REFRESH|DISMISSED|ARCHIVED → SHORTLISTED   (shortlist)
 *   person   SHORTLISTED|SNOOZED|NEEDS_REFRESH|DISMISSED|ARCHIVED → NEW   (restore; from NEEDS_REFRESH "keep as is": evidenceAt = now)
 *   person   NEW|SHORTLISTED|NEEDS_REFRESH|SNOOZED → SNOOZED              (snooze, IDEA_EXPIRABLE; again moves the date)
 *   person   any but PLANNED → DISMISSED (reason?) | ARCHIVED              (a person moves EXPIRED only these two ways)
 *   person   PLANNED, or NEW|SHORTLISTED a running workflow holds: refused for every action
 *   person   shortlist|restore|snooze once validUntil has passed: refused
 *   sweep    NEW|SHORTLISTED|SNOOZED|NEEDS_REFRESH with validUntil passed → EXPIRED (IDEA_EXPIRABLE; PLANNED never)
 *   sweep    SNOOZED with snoozedUntil passed → NEW                     (the lists read it as To review before that)
 *   sweep    NEW, EVERGREEN, evidenceAt older than REFRESH_AFTER_DAYS → NEEDS_REFRESH (UNKNOWN timing never)
 *   Planner  NEW|SHORTLISTED in their window, that got a post → PLANNED (planner.ts)
 *   person   NEW|SHORTLISTED in their window, or PLANNED with no live post left → PLANNED ("Plan post", services/idea-plan.ts)
 *   workflow PLANNED → SHORTLISTED if a person had shortlisted it, else NEW, when a cancelled workflow or a plan edit
 *            leaves it no live post (workflow-ideas.ts reopenIdeas, told from the audit events of the moves above)
 *   Scout    found again: a NEW idea this run may rewrite is refreshed; a NEW one another workflow has gets at most the
 *            new sources, its evidenceAt kept; SHORTLISTED|SNOOZED get evidenceAt = now (reworded: with new sources),
 *            PLANNED|ARCHIVED|EXPIRED too under the same title (scout.ts)
 *   Scout    NEEDS_REFRESH → NEW, found again under the same title or reworded (scout.ts reviveIdea)
 *   Scout    EXPIRED → NEW, found again under the same title with a window still open, written in the same update
 *            (scout.ts reviveIdea; a reworded match of an expired idea is saved as a possible repeat)
 *   Scout    a DISMISSED idea is never rewritten or resurfaced
 * The sweep's and Scout's moves are the system's: guarded by the status read, no actor (statusAt/statusByUserId stay the
 * last person's decision), one AuditEvent each (actorUserId null) in the same transaction.
 */

type Scope = { workspaceId: string; brandId: string };

/** IDEA_STATUSES (shared, no Prisma) and the database's enums are the same sets: a value added to one side only fails here. */
type Same<A, B> = [Exclude<A, B>, Exclude<B, A>] extends [never, never] ? true : false;
type Assert<T extends true> = T;
export type IdeaStatusesMatchPrisma = Assert<Same<IdeaStatus, OpportunityStatus>>;
export type IdeaTimingKindsMatchPrisma = Assert<Same<IdeaRowView["timingKind"], OpportunityTimingKind>>;

/** An evergreen idea whose evidence is older than this asks for a re-check (NEEDS_REFRESH). */
export const REFRESH_AFTER_DAYS = 90;
/** A snooze ends at this brand-local time on its day. */
const SNOOZE_WAKE = "09:00";

// Control, format (zero-width, bidi), line and paragraph separator characters become spaces: shown on one line, and
// read by Scout as negative feedback.
const reasonText = z.preprocess((v) => (typeof v === "string" ? v.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim() : v), z.string().max(IDEA_REASON_MAX));
// The status the caller last saw (the web's Undo sends the `from` the bulk answer named): an idea this request would
// change that is in another status now is a 409 naming it, nothing changed. An idea already in the action's target
// counts as done whatever `expect` says, so a retried Undo is still a no-op.
const expected = { expect: z.enum(IDEA_STATUSES).optional() };

export const IdeaAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("shortlist"), ...expected }),
  z.object({ action: z.literal("restore"), ...expected }),
  z.object({ action: z.literal("archive"), ...expected }),
  z.object({ action: z.literal("dismiss"), reason: reasonText.optional(), ...expected }),
  // tomorrow / next_week / a brand-local day "YYYY-MM-DD": back in To review at 09:00 brand time that day.
  z.object({ action: z.literal("snooze"), until: z.union([z.enum(IDEA_SNOOZE_PRESETS), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]), ...expected }),
]);
export type IdeaAction = z.infer<typeof IdeaAction>;
export type IdeaActionsMatchShared = Assert<Same<IdeaAction["action"], IdeaActionKey>>;

/** changed: each idea this request moved, with the status it had before (the web's Undo restores it); none on a retry. */
export type ActionResult = IdeaBulkResult | { ok: false; status: 404 | 409 | 422 | 429 | 503; detail: string; ids?: string[]; count?: number; digest?: string };
type Refused = Extract<ActionResult, { ok: false }>;

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

/** The instant a snooze ends (09:00 brand time on the chosen day, the day's start if 09:00 doesn't exist), or why not. */
export function snoozeEnd(until: string, now: Date, timeZone: string): Date | string {
  const today = wallTime(now, timeZone).slice(0, 10);
  const day = Object.hasOwn(IDEA_SNOOZE_PRESET_DAYS, until) ? addDays(today, IDEA_SNOOZE_PRESET_DAYS[until as keyof typeof IDEA_SNOOZE_PRESET_DAYS]) : until;
  if (Number.isNaN(Date.parse(`${day}T00:00:00Z`)) || addDays(day, 0) !== day) return "until: not a date";
  if (day <= today) return "until: a day after today";
  if (day > addDays(today, IDEA_SNOOZE_MAX_DAYS)) return `until: at most ${IDEA_SNOOZE_MAX_DAYS} days ahead`;
  try {
    return zonedInstant(`${day}T${SNOOZE_WAKE}`, timeZone);
  } catch (e) {
    if (e instanceof WallTimeError) return dayStart(day, timeZone);
    throw e;
  }
}

/** validUntil for an idea good through a brand-local day: the end of that day (the next brand-local midnight). */
export const validUntilFor = (lastDay: string, timeZone: string) => dayStart(addDays(lastDay, 1), timeZone);

const isPlannable = (s: OpportunityStatus) => (IDEA_PLANNABLE as readonly OpportunityStatus[]).includes(s);
const revives = (a: IdeaActionKey) => (IDEA_REVIVES as readonly IdeaActionKey[]).includes(a);

class Conflict extends Error {}
/** A refusal inside the transaction: thrown, so it rolls back everything the transaction did (the row budget's charge). */
class Refusal extends Error {
  constructor(readonly result: Refused) {
    super(result.detail);
  }
}

/** The shared row budget (IDEA_ROW_BUDGET, both bulk routes): charged inside the write's transaction, so a refused request isn't charged. */
export type RowBudget = { userId: string; undo: boolean };
const ROWS_OVER = `Row limit: at most ${IDEA_ROW_BUDGET.toLocaleString("en")} ideas changed in bulk every ${IDEA_ROWS_WINDOW_MS / 60_000} minutes; try again later`;

/** The snooze's end for an action, or the 422. */
async function actionDates(scope: Scope, act: IdeaAction, now: Date): Promise<{ snoozedUntil: Date | null } | Refused> {
  if (act.action !== "snooze") return { snoozedUntil: null };
  const end = snoozeEnd(act.until, now, (await brandZone(scope)).timeZone);
  return typeof end === "string" ? { ok: false, status: 422, detail: end } : { snoozedUntil: end };
}

// Postgres's deadlock (40P01) and serialization failure (40001), as Prisma surfaces them: P2034 from a query, P2010
// with the database code from a raw one. Rows are locked in id order, so two bulk requests shouldn't deadlock; if one
// does, it is the same answer as any change meanwhile.
const isLockConflict = (e: unknown) => {
  if (!(e instanceof Prisma.PrismaClientKnownRequestError)) return false;
  const code = (e.meta as { code?: string } | undefined)?.code;
  return e.code === "P2034" || (e.code === "P2010" && (code === "40P01" || code === "40001"));
};

/** Runs a transaction of a person's change: a Refusal or a race comes back as the answer, nothing changed. */
async function inTransaction<T>(run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T | Refused> {
  try {
    return await prisma.$transaction(run);
  } catch (e) {
    if (e instanceof Refusal) return e.result;
    if (e instanceof Conflict || isLockConflict(e)) return { ok: false, status: 409, detail: "An idea changed meanwhile; nothing was changed" };
    // The transaction ran past its timeout waiting for a lock (P2028), or no connection was free in time (P2024).
    if (e instanceof Prisma.PrismaClientKnownRequestError && (e.code === "P2028" || e.code === "P2024")) return { ok: false, status: 503, detail: "Busy: nothing was changed; try again" };
    throw e;
  }
}

type TxOptions = {
  now: Date;
  /** The brand's holding workflows, read before the transaction. */
  holding: string[];
  snoozedUntil: Date | null;
  /** bulk-filter: each id's status when the group was read; a row in another status under the lock is a 409. */
  expectStatus?: Map<string, OpportunityStatus>;
  budget?: RowBudget;
  /** More metadata for each idea's AuditEvent. */
  audit?: Record<string, unknown>;
};
type LockedRow = { id: string; status: OpportunityStatus; validUntil: Date | null; workflowId: string | null; snoozedUntil: Date | null; dismissReason: string | null };

/**
 * One action on the given ideas inside a transaction the caller runs, all or none: every refusal throws (Refusal,
 * Conflict), so the caller's transaction rolls back. Returns the rows moved, with the values they had before. Uses only
 * `tx`: a read on the global client would take a second connection while this one holds the rows locked.
 */
export async function applyIdeaActionTx(tx: Prisma.TransactionClient, scope: Scope & { userId: string }, ids: string[], act: IdeaAction, o: TxOptions): Promise<LockedRow[]> {
  const { now, holding, snoozedUntil } = o;
  const to = IDEA_ACTION_TARGET[act.action];
  const holds = new Set(holding);
  // ideasInWorkflow's sense: only a NEW or SHORTLISTED idea naming a holding workflow is held.
  const isHeld = (r: { status: OpportunityStatus; workflowId: string | null }) => !!r.workflowId && holds.has(r.workflowId) && isPlannable(r.status);
  // Locked in id order, so two requests over overlapping ideas queue instead of deadlocking.
  const rows = await tx.$queryRaw<LockedRow[]>`
    SELECT id, status, "validUntil", "workflowId", "snoozedUntil", "dismissReason" FROM "Opportunity"
    WHERE id = ANY(${ids}::text[]) AND "workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId}
    ORDER BY id
    FOR UPDATE`;
  if (rows.length !== ids.length) throw new Refusal({ ok: false, status: 404, detail: "Not found", ids: ids.filter((id) => !rows.some((r) => r.id === id)) });
  const change = rows.filter((r) => r.status !== to || act.action === "snooze");
  const moved = act.expect ? change.filter((r) => r.status !== act.expect) : o.expectStatus ? change.filter((r) => o.expectStatus!.get(r.id) !== r.status) : [];
  if (moved.length) throw new Refusal({ ok: false, status: 409, detail: o.expectStatus ? "The group changed" : "Changed since you saw it", ids: moved.map((r) => r.id) });
  const refused = change.filter((r) => !ideaActionAllowed({ status: r.status, validUntil: r.validUntil, inWorkflow: isHeld(r) }, act.action, now));
  if (refused.length) throw new Refusal({ ok: false, status: 409, detail: "Planned, waiting in a workflow, or past its window", ids: refused.map((r) => r.id) });
  if (!change.length) return [];
  if (o.budget) {
    // An Undo may go IDEA_UNDO_HEADROOM past the budget (see shared/ideas.ts for its ceiling). The charge is in this
    // transaction: a refusal after it rolls it back.
    const limit = IDEA_ROW_BUDGET + (o.budget.undo ? IDEA_UNDO_HEADROOM : 0);
    const { allowed } = await hitRateLimit(limitKey("ideas-rows", o.budget.userId), limit, IDEA_ROWS_WINDOW_MS, change.length, tx);
    if (!allowed) throw new Refusal({ ok: false, status: 429, detail: ROWS_OVER });
  }
  const data: Prisma.OpportunityUpdateManyMutationInput = {
    status: to, statusAt: now, statusByUserId: scope.userId, snoozedUntil,
    dismissReason: act.action === "dismiss" ? act.reason || null : null,
  };
  // The full predicate again, per status read, never only the ids: scope, from-status (the expected one), no
  // workflow hold for a NEW or SHORTLISTED idea, the window for a revive. Rows are locked, so a short count means a
  // hold appeared meanwhile: all of it rolls back.
  for (const from of new Set(change.map((r) => r.status))) {
    const these = change.filter((r) => r.status === from).map((r) => r.id);
    const and: Prisma.OpportunityWhereInput[] = [];
    if (act.expect) and.push({ status: act.expect });
    if (isPlannable(from)) and.push({ OR: [{ workflowId: null }, { workflowId: { notIn: holding } }] });
    if (revives(act.action)) and.push(liveIdea(now));
    const where: Prisma.OpportunityWhereInput = { id: { in: these }, workspaceId: scope.workspaceId, brandId: scope.brandId, status: from, AND: and };
    // "Keep as is" on an idea asking for a re-check: the person vouches for its evidence.
    const vouch = from === "NEEDS_REFRESH" && (to === "NEW" || to === "SHORTLISTED") ? { evidenceAt: now } : {};
    const { count } = await tx.opportunity.updateMany({ where, data: { ...data, ...vouch } });
    if (count !== these.length) throw new Conflict();
  }
  await tx.auditEvent.createMany({
    data: change.map((r) => ({
      workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action: `opportunity.${to.toLowerCase()}`, entityType: "Opportunity", entityId: r.id,
      metadata: { from: r.status, to, ...(act.action === "dismiss" && act.reason ? { reason: act.reason } : {}), ...(snoozedUntil ? { until: snoozedUntil.toISOString() } : {}), ...(ids.length > 1 ? { bulk: true } : {}), ...o.audit },
    })),
  });
  return change;
}

/**
 * One action on one or more of the brand's ideas, all or none. An id that isn't this brand's (missing, or another
 * brand's or workspace's: the same answer) is a 404 naming them; an idea the action can't take (planned, held by a
 * workflow, expired for a revive, or not in the `expect`ed status) a 409 naming them; nothing changes either way. An
 * idea already in the target status counts as done without a write (a retried request changes nothing), except a
 * snooze, which moves the date. `budget`: charge the shared row budget (the bulk route), a 429 past it.
 */
export async function applyIdeaAction(scope: Scope & { userId: string }, rawIds: string[], act: IdeaAction, now = new Date(), budget?: RowBudget): Promise<ActionResult> {
  const ids = [...new Set(rawIds)];
  if (!ids.length || ids.length > IDEA_BULK_MAX) return { ok: false, status: 422, detail: `ids: 1 to ${IDEA_BULK_MAX}` };
  const dates = await actionDates(scope, act, now);
  if ("ok" in dates) return dates;
  // The brand's holding workflows, read before the transaction (see applyIdeaActionTx). ponytail: a hold that starts
  // after this read (Scout taking a NEW idea it found again for a workflow) isn't seen; the person's decision wins, as
  // it would a moment earlier.
  const holding = await heldWorkflowIds(scope);
  const out = await inTransaction((tx) => applyIdeaActionTx(tx, scope, ids, act, { now, holding, snoozedUntil: dates.snoozedUntil, budget }));
  return Array.isArray(out) ? { ok: true, changed: out.map((r) => ({ id: r.id, from: r.status })) } : out;
}

/** sha256 of the ids in code-unit order, one per line: the group a preview showed, sent back by the apply. */
export const idsDigest = (ids: string[]) => createHash("sha256").update([...ids].sort().join("\n")).digest("hex");

export type FilterApply = { preview: true } | { preview?: false; expectCount: number; digest: string };
export type FilterResult = IdeaFilterPreview | IdeaFilterResult | Refused;

/**
 * One action on every idea of the brand a list query matches that the action can take (the "All n matching" menu),
 * at most IDEA_FILTER_BULK_MAX, all or none. The preview counts them and digests their ids; the apply changes exactly
 * that group or nothing: a group of another size or digest is a 409 with the new count and digest, and a row whose
 * status moved between the read and the lock a 409 naming it. The query's filters, the action's from-statuses (not
 * already in its target, a snooze excepted), its window for a revive and no workflow hold make the group, so the
 * preview's count is what the apply changes. Reads (resolveIdeasWhere: holds, product, fit) run before the transaction;
 * inside it only `tx`. Audit: each idea's event carries { bulk, byFilter, batch }, and one opportunity.bulk_filter
 * event per run carries the batch, the filter (once), the action and the count. Charges the row budget (never an Undo).
 * Measured on the test database: the apply route for 500 ideas took 144 ms, inside the default 5 s transaction timeout.
 */
export async function applyIdeaActionToFilter(scope: Scope & { userId: string }, query: IdeasQuery, filter: Record<string, string>, act: IdeaAction, apply: FilterApply, now = new Date()): Promise<FilterResult> {
  const max = IDEA_FILTER_BULK_MAX;
  const to = IDEA_ACTION_TARGET[act.action];
  const dates = await actionDates(scope, act, now);
  if ("ok" in dates) return dates;
  const { where: listWhere, at } = await resolveIdeasWhere(scope, { ...query, sort: query.sort === "fit" ? "best" : query.sort }, now); // best: the same ideas as fit, without its product lookup
  const from = IDEA_ACTION_FROM[act.action].filter((s) => s !== to || act.action === "snooze");
  const where: Prisma.OpportunityWhereInput = { AND: [listWhere, { workspaceId: scope.workspaceId, brandId: scope.brandId, status: { in: [...from] } }, revives(act.action) ? liveIdea(now) : {}, notHeld(at.holding)] };
  const read = (db: Prisma.TransactionClient) => db.opportunity.findMany({ where, select: { id: true, status: true }, orderBy: { id: "asc" }, take: max + 1 });
  const tooMany = (count: number): Refused => ({ ok: false, status: 422, detail: `More than ${max} match: narrow the filters`, count });
  if (apply.preview) {
    const rows = await read(prisma);
    if (rows.length > max) return tooMany(await prisma.opportunity.count({ where }));
    return { ok: true, preview: true, count: rows.length, max, digest: idsDigest(rows.map((r) => r.id)) };
  }
  const batch = randomUUID();
  const out = await inTransaction(async (tx) => {
    const rows = await read(tx);
    if (rows.length > max) throw new Refusal(tooMany(await tx.opportunity.count({ where })));
    const ids = rows.map((r) => r.id);
    const digest = idsDigest(ids);
    if (rows.length !== apply.expectCount || digest !== apply.digest) throw new Refusal({ ok: false, status: 409, detail: "The group changed", count: rows.length, digest });
    const changed = await applyIdeaActionTx(tx, scope, ids, act, {
      now, holding: at.holding, snoozedUntil: dates.snoozedUntil, expectStatus: new Map(rows.map((r) => [r.id, r.status])),
      budget: { userId: scope.userId, undo: false }, audit: { bulk: true, byFilter: true, batch },
    });
    if (changed.length) {
      await tx.auditEvent.create({
        data: { workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action: "opportunity.bulk_filter", entityType: "Brand", entityId: scope.brandId, metadata: { batch, filter, action: act.action, to, count: changed.length } },
      });
    }
    return changed;
  });
  if (!Array.isArray(out)) return out;
  const iso = (d: Date | null) => d?.toISOString() ?? null;
  return { ok: true, batch, changed: out.map((r) => ({ id: r.id, from: r.status, snoozedUntil: iso(r.snoozedUntil), dismissReason: r.dismissReason, validUntil: iso(r.validUntil) })) };
}

/** The problem (for problemResponse) of a refused request: plain data, so the sweep's importers don't load next/server. */
export const actionProblem = (r: Extract<ActionResult, { ok: false }>) => ({
  type: `https://api.brandpilot/errors/${r.status === 404 ? "not-found" : r.status === 409 ? "conflict" : r.status === 429 ? "rate-limited" : r.status === 503 ? "busy" : r.count !== undefined ? "bulk-too-many" : "validation"}`,
  title: r.status === 404 ? "Not found" : r.status === 409 ? "Can't change these ideas" : r.status === 429 ? "Too many requests" : r.status === 503 ? "Busy" : "Invalid request",
  status: r.status, detail: r.detail, ...(r.ids ? { ids: r.ids } : {}), ...(r.count !== undefined ? { count: r.count } : {}), ...(r.digest ? { digest: r.digest } : {}),
});

const SWEEP_BATCH = 1000;

/**
 * The AuditEvent of a system move (the sweep's, or Scout's revival in scout.ts reviveIdea): no actor, and metadata
 * { from, to, why, sweep | scout: true, at }. One builder, so both read alike in the activity feed and the decision
 * summary (which counts person actors only).
 */
export const systemMoveAudit = (idea: { id: string; workspaceId: string; brandId: string }, from: OpportunityStatus, to: OpportunityStatus, why: string, by: "sweep" | "scout", now: Date) => ({
  workspaceId: idea.workspaceId, brandId: idea.brandId, actorUserId: null, action: `opportunity.${to.toLowerCase()}`, entityType: "Opportunity", entityId: idea.id,
  metadata: { from, to, why, [by]: true, at: now.toISOString() },
});

/**
 * Moves the ideas matching `match` (SQL on alias o) to `to` as the system, in batches. Each batch locks its rows with
 * SKIP LOCKED, so an idea a person is changing right now is left for the next sweep instead of stopping this one, and
 * a row changed since the batch's snapshot is re-checked against `match` on its new version (Postgres re-reads a row it
 * locks) and skipped if it no longer matches. Only the rows actually moved are audited (systemMoveAudit), in the same
 * transaction. statusAt/statusByUserId stay the last person's decision.
 */
async function moveAll(match: Prisma.Sql, to: OpportunityStatus, now: Date, why: string): Promise<number> {
  let moved = 0;
  for (;;) {
    const n = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: string; workspaceId: string; brandId: string; from: OpportunityStatus }[]>`
        UPDATE "Opportunity" AS u SET status = ${to}::"OpportunityStatus", "updatedAt" = CURRENT_TIMESTAMP
        FROM (SELECT o.id, o.status FROM "Opportunity" o WHERE ${match} ORDER BY o.id LIMIT ${SWEEP_BATCH} FOR UPDATE SKIP LOCKED) AS s
        WHERE u.id = s.id
        RETURNING u.id, u."workspaceId", u."brandId", s.status AS "from"`;
      if (rows.length) {
        await tx.auditEvent.createMany({
          data: rows.map((r) => systemMoveAudit(r, r.from, to, why, "sweep", now)),
        });
      }
      return rows.length;
    });
    moved += n;
    if (n < SWEEP_BATCH) return moved;
  }
}

/**
 * The idea sweep: a step of the daily sweep (server/jobs/runner.ts, once a UTC day; off where WORKER_DAILY_SWEEP is).
 * The lists read snooze dates and windows in their queries (opportunity-list.ts), so the sweep only catches the stored
 * status up; it is idempotent. A NEW or SHORTLISTED idea a workflow holds is left alone (ideasInWorkflow's sense).
 * Each pass runs whatever the others did; a failed one is rethrown at the end, after the rest ran. `scope` limits it
 * to one brand (tests). ponytail: one global pass; past ~1M ideas make the status indexes partial.
 */
export async function settleIdeas(scope: Scope | null = null, now = new Date()) {
  const holding = await heldWorkflowIds(scope);
  const base = Prisma.sql`${scope ? Prisma.sql`o."workspaceId" = ${scope.workspaceId} AND o."brandId" = ${scope.brandId} AND ` : Prisma.empty}(o.status NOT IN ('NEW', 'SHORTLISTED') OR o."workflowId" IS NULL OR NOT (o."workflowId" = ANY(${holding}::text[])))`;
  const passes = [
    ["expired", Prisma.sql`o.status = ANY(${[...IDEA_EXPIRABLE]}::"OpportunityStatus"[]) AND o."validUntil" <= ${now}`, "EXPIRED", "past validUntil"],
    ["woke", Prisma.sql`o.status = 'SNOOZED' AND o."snoozedUntil" <= ${now}`, "NEW", "snooze ended"],
    ["needsRefresh", Prisma.sql`o.status = 'NEW' AND o."timingKind" = 'EVERGREEN' AND o."evidenceAt" < ${new Date(now.getTime() - REFRESH_AFTER_DAYS * DAY_MS)}`, "NEEDS_REFRESH", `evidence older than ${REFRESH_AFTER_DAYS} days`],
  ] as const;
  const out = { expired: 0, woke: 0, needsRefresh: 0 };
  const failed: unknown[] = [];
  for (const [key, match, to, why] of passes) {
    try {
      out[key] = await moveAll(Prisma.sql`${base} AND ${match}`, to, now, why);
    } catch (e) {
      failed.push(e);
    }
  }
  if (failed.length) throw new AggregateError(failed, `idea sweep: ${failed.length} of ${passes.length} passes failed (the others ran): ${failed.map(String).join("; ")}`);
  return out;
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
 * People's decisions on the brand's ideas since a date, for Scout's prompt: from the AuditEvents the
 * lifecycle writes (person actors only; the sweep's and Scout's are left out). Each idea counts once, by its latest
 * person event: a decision undone (restore, audited as opportunity.new) or replaced (dismissed, then shortlisted) no
 * longer counts as what it was. The system moving an idea on (a snooze waking, an expiry, Planner) keeps the person's
 * decision. ARCHIVED is counted apart from DISMISSED: it is a neutral "put away", not negative feedback. A dismissal
 * counts against the idea's products, never blacklists them. Bounded: the latest SUMMARY_ROWS events and
 * SUMMARY_REASONS reasons; a reason given to many ideas at once is named once. No theme yet (no theme column).
 */
export async function ideaDecisionSummary(scope: Scope, since: Date): Promise<IdeaDecisionSummary> {
  const all = await prisma.auditEvent.findMany({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, entityType: "Opportunity", actorUserId: { not: null }, createdAt: { gte: since }, action: { in: ["opportunity.new", "opportunity.shortlisted", "opportunity.dismissed", "opportunity.snoozed", "opportunity.archived"] } },
    select: { entityId: true, action: true, metadata: true, createdAt: true },
    // Two events in one millisecond: the later cuid (time then counter) is taken as the later event.
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: SUMMARY_ROWS,
  });
  // Newest first: the first event read per idea is its latest; a restore (NEW) leaves the idea undecided.
  const seen = new Set<string>();
  const events = all.filter((e) => !seen.has(e.entityId) && seen.add(e.entityId) && e.action !== "opportunity.new");
  const ideas = await prisma.opportunity.findMany({
    where: { id: { in: [...new Set(events.map((e) => e.entityId))] }, workspaceId: scope.workspaceId, brandId: scope.brandId },
    select: { id: true, title: true, productIds: true, channels: true },
  });
  const byIdea = new Map(ideas.map((i) => [i.id, i]));
  const zero = (): Tally => ({ SHORTLISTED: 0, DISMISSED: 0, SNOOZED: 0, ARCHIVED: 0 });
  const out: IdeaDecisionSummary = { byProduct: {}, byChannel: {}, total: zero(), snoozeDays: null, dismissReasons: [] };
  let snoozeSum = 0;
  let snoozes = 0;
  const bulkReasons = new Set<string>();
  for (const e of events) {
    const idea = byIdea.get(e.entityId);
    if (!idea) continue;
    const to = e.action.slice("opportunity.".length).toUpperCase() as Decided;
    out.total[to]++;
    for (const p of idea.productIds) (out.byProduct[p] ??= zero())[to]++;
    for (const c of idea.channels) (out.byChannel[c] ??= zero())[to]++;
    const meta = (e.metadata ?? {}) as { until?: string; reason?: string; bulk?: boolean };
    if (to === "SNOOZED" && meta.until) {
      snoozeSum += (Date.parse(meta.until) - e.createdAt.getTime()) / DAY_MS;
      snoozes++;
    }
    if (to === "DISMISSED" && meta.reason && out.dismissReasons.length < SUMMARY_REASONS) {
      if (meta.bulk && bulkReasons.has(meta.reason)) continue;
      if (meta.bulk) bulkReasons.add(meta.reason);
      out.dismissReasons.push({ title: idea.title, reason: meta.reason, at: e.createdAt.toISOString() });
    }
  }
  out.snoozeDays = snoozes ? Math.round((snoozeSum / snoozes) * 10) / 10 : null;
  return out;
}
