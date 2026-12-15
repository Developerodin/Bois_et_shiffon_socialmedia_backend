import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { hasUnlimitedCredits } from "@/server/services/credits";

/**
 * Plans (mobile "06 No subscription"): a workspace's plan unlocks making videos (reel renders) and generating the
 * posts calendar, and adds its credits every month. No payments yet: a platform admin activates a plan
 * (the console, or `npm run set-plan -w server`); store purchases plug in here later. Workspaces with unlimited credits count as planned.
 * Raising a plan's credits here reaches a workspace with its next period. Setting its plan again inside the running one
 * adds nothing when that plan already added credits in it: the ledger key (grantPeriod) is taken.
 * ponytail: prices aren't set, so the app shows "Pricing is not available yet" instead of a purchase button.
 */
export const PLANS = {
  starter: { credits: 60 },
  professional: { credits: 200 },
} as const;
export type PlanId = keyof typeof PLANS;
export const isPlanId = (v: string): v is PlanId => Object.hasOwn(PLANS, v);
/** The plans as the console offers them. */
export const planOptions = () => Object.entries(PLANS).map(([id, p]) => ({ id, credits: p.credits }));

const PERIOD_DAYS = 30;
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);

export class PlanRequiredError extends Error {
  constructor() {
    super("This needs a plan. Choose one to make videos and plan your calendar.");
  }
}

/** The workspace's live plan, or null. */
export async function activePlan(workspaceId: string) {
  const sub = await prisma.subscription.findUnique({ where: { workspaceId } });
  return sub && sub.status === "ACTIVE" ? { id: sub.planId as PlanId, credits: PLANS[sub.planId as PlanId]?.credits ?? 0, renewsAt: sub.periodEnd } : null;
}

/** Rendering and calendar generation call this first. */
export async function requirePlan(workspaceId: string) {
  if (hasUnlimitedCredits(workspaceId)) return;
  if (!(await activePlan(workspaceId))) throw new PlanRequiredError();
}

const dayKey = (d: Date) => d.toISOString().slice(0, 10);
/**
 * A period's plan credits in the ledger: every row of this subscription whose key ends in the day (UTC) the period began,
 * whichever plan added it. Until 2026-12-15 every plan change began a period, so one day can hold two plans' full credits:
 * both count, so nothing more is added. Since then no two periods begin on one day. The rows are never deleted.
 */
const periodGrants = (s: { workspaceId: string; id: string; periodStart: Date }) =>
  ({ workspaceId: s.workspaceId, reason: "plan-credits", AND: [{ refId: { startsWith: `${s.id}:` } }, { refId: { endsWith: `:${dayKey(s.periodStart)}` } }] }) satisfies Prisma.CreditEntryWhereInput;

/**
 * Brings a period's credits up to this plan's: in full for a new period, the difference after moving up, nothing after
 * moving down or when they are there already. So a period never gets more than the biggest plan it has had (owner,
 * 2026-12-15). The caller holds lockPlan; the key (subscription, plan, day) also stops a second row for the same plan.
 * Returns the credits added.
 */
async function grantPeriod(tx: Prisma.TransactionClient, period: { workspaceId: string; id: string; periodStart: Date }, planId: PlanId) {
  const { _sum } = await tx.creditEntry.aggregate({ where: periodGrants(period), _sum: { delta: true } });
  const delta = PLANS[planId].credits - (_sum.delta ?? 0);
  if (delta <= 0) return 0;
  const { count } = await tx.creditEntry.createMany({
    data: [{ workspaceId: period.workspaceId, delta, reason: "plan-credits", refId: `${period.id}:${planId}:${dayKey(period.periodStart)}` }],
    skipDuplicates: true,
  });
  return count ? delta : 0;
}

export class UnknownWorkspaceError extends Error {}
/** The workspace's row stayed locked: nothing was changed, so trying again is safe. */
export class PlanBusyError extends Error {}

/**
 * One plan change at a time per workspace: the rest of the transaction holds the workspace's row, so a second admin, or
 * the daily renewal, waits (5 s at most, then PlanBusyError) and then sees what the first one did. False when there is no such workspace.
 */
async function lockPlan(tx: Prisma.TransactionClient, workspaceId: string) {
  await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
  const rows = await tx.$queryRaw<unknown[]>`SELECT id FROM "Workspace" WHERE id = ${workspaceId} FOR NO KEY UPDATE`.catch((e: { meta?: { code?: string } }) => {
    throw e.meta?.code === "55P03" ? new PlanBusyError(`The plan of ${workspaceId} is being changed`) : e; // 55P03: lock_not_available
  });
  return rows.length === 1;
}
const TX = { maxWait: 10_000, timeout: 10_000 };

/**
 * A platform admin (`actorUserId`; none for the script) turns a plan on or off (null). The plan, its credits
 * and the audit row are written together or not at all. While the last period hasn't ended, canceled or not, it goes on
 * with its dates and grantPeriod adds only what it lacks; after it, or without one, a new period starts with the plan's
 * full credits. Setting the plan a workspace already has changes nothing (one that is due waits for the renewal).
 * A change to another plan, or a cancel, before a long-overdue renewal drops the periods it missed: only the sweep
 * catches those up.
 */
export async function setPlan(workspaceId: string, planId: PlanId | null, actorUserId?: string) {
  return prisma.$transaction(async (tx) => {
    if (!(await lockPlan(tx, workspaceId))) throw new UnknownWorkspaceError(`No workspace ${workspaceId}`);
    const current = await tx.subscription.findUnique({ where: { workspaceId } });
    const audit = (to: PlanId | null, credits: number) =>
      tx.auditEvent.create({ data: { workspaceId, actorUserId, action: "plan.set", entityType: "Subscription", entityId: workspaceId, metadata: { from: current?.status === "ACTIVE" ? current.planId : null, to, credits } } });
    if (!planId) {
      await tx.subscription.updateMany({ where: { workspaceId }, data: { status: "CANCELED" } });
      await audit(null, 0);
      return null;
    }
    if (current?.status === "ACTIVE" && current.planId === planId) return current;
    const now = new Date();
    const period = current && current.periodEnd > now ? {} : { periodStart: now, periodEnd: addDays(now, PERIOD_DAYS) };
    const sub = await tx.subscription.upsert({
      where: { workspaceId },
      update: { planId, status: "ACTIVE", ...period },
      create: { workspaceId, planId, status: "ACTIVE", periodStart: now, periodEnd: addDays(now, PERIOD_DAYS) },
    });
    await audit(planId, await grantPeriod(tx, sub, planId));
    return sub;
  }, TX);
}

/** Daily sweep: plans whose period ended start the next one, with its credits. */
export async function renewDuePlans(now = new Date()) {
  const due = await prisma.subscription.findMany({ where: { status: "ACTIVE", periodEnd: { lte: now } }, select: { workspaceId: true } });
  for (const { workspaceId } of due) {
    try {
      await prisma.$transaction(async (tx) => {
        await lockPlan(tx, workspaceId);
        // Read again under the lock: an admin may have changed or canceled it since.
        const sub = await tx.subscription.findUnique({ where: { workspaceId } });
        if (!sub || sub.status !== "ACTIVE" || sub.periodEnd > now || !isPlanId(sub.planId)) return;
        // Catch up period by period if the sweep missed some days (each start is keyed, so nothing doubles).
        let start = sub.periodEnd;
        while (start <= now) {
          await grantPeriod(tx, { workspaceId, id: sub.id, periodStart: start }, sub.planId);
          start = addDays(start, PERIOD_DAYS);
        }
        await tx.subscription.update({ where: { id: sub.id }, data: { periodStart: addDays(start, -PERIOD_DAYS), periodEnd: start } });
      }, TX);
    } catch (e) {
      // One workspace's failure mustn't stop the others (or the rest of the daily sweep); tomorrow retries it.
      console.error(`Plan renewal failed for ${workspaceId}`, e);
    }
  }
}

/**
 * For the console: these workspaces' plans (canceled ones too), the plan credits added in the current period and the
 * credits used since it began. A charge that was refunded doesn't count, whenever the refund came.
 */
export async function planUse(workspaceIds: string[]) {
  const subs = await prisma.subscription.findMany({ where: { workspaceId: { in: workspaceIds } } });
  if (!subs.length) return new Map<string, never>();
  const ids = subs.map((s) => s.workspaceId);
  const [grants, spends] = await Promise.all([
    prisma.creditEntry.groupBy({ by: ["workspaceId"], where: { OR: subs.map(periodGrants) }, _sum: { delta: true } }),
    prisma.$queryRaw<{ workspaceId: string; spent: number }[]>`
      SELECT s."workspaceId", -SUM(e.delta)::int AS spent FROM "Subscription" s
      JOIN "CreditEntry" e ON e."workspaceId" = s."workspaceId" AND e.delta < 0 AND e."createdAt" >= s."periodStart" AND e."createdAt" < s."periodEnd"
      WHERE s."workspaceId" IN (${Prisma.join(ids)})
        AND NOT EXISTS (SELECT 1 FROM "CreditEntry" r WHERE r."workspaceId" = e."workspaceId" AND r.reason = 'refund' AND r."refId" = e."refId")
      GROUP BY 1`,
  ]);
  return new Map(
    subs.map((s) => [
      s.workspaceId,
      {
        plan: s.planId,
        status: s.status,
        periodStart: s.periodStart,
        periodEnd: s.periodEnd,
        granted: grants.find((g) => g.workspaceId === s.workspaceId)?._sum.delta ?? 0,
        spent: spends.find((x) => x.workspaceId === s.workspaceId)?.spent ?? 0,
      },
    ]),
  );
}
