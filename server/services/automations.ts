import { z } from "zod";
import { startAgentRun } from "@/server/agents/engine";
import { prisma } from "@/server/db/prisma";
import { isStory, typeChanges, typeOfVersion } from "@/server/content/post-type";
import { channelsOff } from "@/server/services/x-allowed";
import { CREDIT_COSTS, InsufficientCreditsError, refundCharge, spendCredits } from "@/server/services/credits";
import { publishRequirements, PublishingError, schedulePublication } from "@/server/services/publishing";
import { requirePlan } from "@/server/services/subscriptions";
import { autoPublishNeedsAccount } from "@/shared";

/**
 * The owner's automations (mobile Business M10), on BrandProfile.automations:
 * - monthlyPlan: on the 1st of each month the daily sweep runs Generate calendar (Planner → Brief → Creator →
 *   Quality), charged like the app's button (5 credits); a month without enough credits is skipped.
 * - autoPublish: a post approved with a future date is scheduled straight away on the brand's connected account.
 * Review before publishing stays required: nothing here posts a draft nobody approved.
 */
export const Automations = z.object({ monthlyPlan: z.boolean().default(false), autoPublish: z.boolean().default(false) });
export type Automations = z.infer<typeof Automations>;
/** A change: only the switches sent (no defaults, so turning one on never turns the other off). */
export const AutomationsChange = z.object({ monthlyPlan: z.boolean().optional(), autoPublish: z.boolean().optional() }).strict();

type Scope = { workspaceId: string; brandId: string };

export async function readAutomations(scope: Scope): Promise<Automations> {
  const profile = await prisma.brandProfile.findFirst({ where: { brandId: scope.brandId, workspaceId: scope.workspaceId }, select: { automations: true } });
  return Automations.parse(profile?.automations ?? {});
}

/** Merges the change in one statement, so two switches flipped at once both stick. Null when there's no profile. */
export async function saveAutomations(scope: Scope, change: Partial<Automations>) {
  const rows = await prisma.$executeRaw`
    UPDATE "BrandProfile" SET "updatedAt" = now(), "automations" = COALESCE("automations", '{}'::jsonb) || ${JSON.stringify(change)}::jsonb
    WHERE "brandId" = ${scope.brandId} AND "workspaceId" = ${scope.workspaceId}`;
  return rows ? readAutomations(scope) : null;
}

/**
 * Daily sweep: on the 1st, Generate calendar for every brand that asked for it. The charge is keyed by brand and
 * month, so a retried sweep can't charge twice. ponytail: only the 1st; a sweep that misses that day skips the month.
 */
export async function runMonthlyPlans(now = new Date()) {
  if (now.getUTCDate() !== 1) return;
  const month = now.toISOString().slice(0, 7);
  const brands = await prisma.brandProfile.findMany({
    where: { automations: { path: ["monthlyPlan"], equals: true }, brand: { status: "ACTIVE" } },
    select: { workspaceId: true, brandId: true },
  });
  const planned = new Map<string, boolean>();
  const monthStart = new Date(`${month}-01T00:00:00Z`);
  for (const b of brands) {
    // Once a month: a retried sweep finds this month's run and leaves it (the charge's refId alone can't tell,
    // since a refunded charge is found again without charging).
    // Generating the calendar needs a plan: a workspace without one skips the month.
    if (!planned.has(b.workspaceId)) planned.set(b.workspaceId, await requirePlan(b.workspaceId).then(() => true, () => false));
    if (!planned.get(b.workspaceId)) continue;
    const already = await prisma.agentRun.count({ where: { brandId: b.brandId, agentKey: "planner", trigger: "schedule", createdAt: { gte: monthStart } } });
    if (already) continue;
    let chargeId: string | undefined;
    try {
      chargeId = await spendCredits({ workspaceId: b.workspaceId, amount: CREDIT_COSTS.manualRun, reason: "agent-run:planner", refId: `monthly-plan:${b.brandId}:${month}` });
      const run = await startAgentRun({ workspaceId: b.workspaceId, brandId: b.brandId, agentKey: "planner", trigger: "schedule", input: { chain: true }, prepaidChargeId: chargeId });
      // Folded into a Planner run already going: that one is paid for, so this charge goes back.
      if ((run.input as { chargeId?: string } | null)?.chargeId !== chargeId) await refundCharge(b.workspaceId, chargeId);
    } catch (e) {
      if (chargeId && !(e instanceof InsufficientCreditsError)) await refundCharge(b.workspaceId, chargeId).catch(() => null);
      // Not enough credits, or the Planner is off for this brand: this month is skipped.
    }
  }
}

/**
 * After an approval: with auto-publish on, schedule the post for its planned date on its planned account (a workflow
 * target), else the brand's first connected account for that channel, with the approved draft's photos. Never throws: anything missing (no account, the date
 * has passed, a Pinterest board to choose) leaves the post approved for the person to schedule. A studio reel is never
 * booked: its approval (Download, or Publish's approve-first) is not a schedule, and a date left from a cancelled
 * schedule would post it on its own. The clients also send noAutoPublish; this holds for any client.
 */
export async function autoPublish(scope: Scope & { userId: string }, itemId: string) {
  let booking: { version: number; title: string; ownerId: string | null } | null = null;
  try {
    if (!(await readAutomations(scope)).autoPublish) return;
    const item = await prisma.contentItem.findFirst({
      where: { id: itemId, workspaceId: scope.workspaceId, brandId: scope.brandId, status: "APPROVED" },
      select: { title: true, ownerId: true, channel: true, studio: true, scheduledFor: true, workflowId: true, connectionId: true, publications: { orderBy: { createdAt: "desc" }, take: 1, select: { status: true } }, versions: { orderBy: { version: "desc" }, take: 1, select: { version: true, body: true } } },
    });
    const latest = item?.versions[0];
    if (!item || !latest || !item.scheduledFor || item.scheduledFor.getTime() < Date.now() + 5 * 60_000) return;
    // Taken off the schedule (sent back, cancelled, its account disconnected) or failed: a person schedules it again
    // (owner, 2026-12-25). The post doesn't keep its account, so this would book the oldest one.
    const last = item.publications?.[0]?.status;
    if (last === "CANCELLED" || last === "FAILED") return;
    if (isStory(item.channel)) return; // stories are packaged and posted by a person
    if (item.studio) return; // reels made in the studio are published from the reel page or the phone
    const req = publishRequirements(item.channel);
    if (!req.provider || req.needsBoard || (await channelsOff(scope.workspaceId))(req.provider, item.channel)) return;
    if (!item.connectionId && autoPublishNeedsAccount(item.channel)) return; // LinkedIn, X: a person chooses the account
    // A post planned for an account goes out on that account or not at all (never another one of the brand's).
    // A workflow post with none: its target for the channel says whether it was planned draft-only (draftOnly true:
    // the account was missing or broken; a person schedules it) or bound to no account (false: the wizard couldn't
    // read the connections), which keeps the first active one. A "brief" start carries on posts planned outside a
    // workflow, so those keep the first active one too. Ceiling: a workflow stored before the flag (or started by a
    // client that doesn't send it) can't tell the two apart, so it stays draft-only, as it always was.
    // With several targets on the channel (two accounts, or an account and draft only) a post with none is never booked:
    // the first active account may be one another copy of it goes out on.
    if (!item.connectionId && item.workflowId) {
      const wf = await prisma.contentWorkflow.findFirst({ where: { id: item.workflowId, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { input: true } });
      const input = wf?.input as { start?: string; targets?: { channel: string; draftOnly?: boolean }[] } | null | undefined;
      // A post whose type a person changed since keeps the plan of the type it was made as.
      const planned = typeOfVersion(await typeChanges(prisma, itemId), 0, item.channel);
      const on = (channel: string) => input?.targets?.filter((t) => t.channel === channel) ?? [];
      if (on(planned).length > 1 || on(item.channel).length > 1) return;
      const draftOnly = on(planned)[0]?.draftOnly;
      if (draftOnly === true) return;
      if (draftOnly === undefined && input?.start !== "brief") return;
    }
    const account = item.connectionId
      ? await prisma.integrationConnection.findFirst({ where: { id: item.connectionId, workspaceId: scope.workspaceId, brandId: scope.brandId, provider: req.provider, status: "ACTIVE" }, select: { id: true } })
      : await prisma.integrationConnection.findFirst({ where: { brandId: scope.brandId, provider: req.provider, status: "ACTIVE" }, orderBy: { createdAt: "asc" }, select: { id: true } });
    if (!account) return;
    // No pictures sent: scheduling posts exactly the approved draft's (approvedMedia).
    booking = { version: latest.version, title: item.title, ownerId: item.ownerId };
    await schedulePublication({ ...scope, itemId, version: latest.version, connectionId: account.id, runAt: item.scheduledFor });
  } catch (e) {
    // The person can still schedule it by hand. Once a booking was tried, its refusal is kept so they hear why
    // (releaseState's autoPublishProblem, and the bell).
    // A post deleted meanwhile (404) has nothing to tell.
    if (booking && !(e instanceof PublishingError && e.status === 404)) await autoPublishFailed(scope, itemId, booking, e).catch(() => null);
  }
}

/**
 * Auto-publish tried to book an approved post and was refused: an audit row (the post panel's line names the latest
 * one while it is about the latest version and no booking came after it) and a PUBLISH_PROBLEM notice for the approver
 * and the post's owner. Only a refusal's own message is shown; anything else is a plain sentence.
 */
async function autoPublishFailed(scope: Scope & { userId: string }, itemId: string, b: { version: number; title: string; ownerId: string | null }, e: unknown) {
  const message = e instanceof PublishingError ? e.message : "It couldn't be scheduled automatically.";
  await prisma.$transaction([
    prisma.auditEvent.create({
      data: { workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action: "content.autopublish.failed", entityType: "ContentItem", entityId: itemId, metadata: { version: b.version, message } },
    }),
    prisma.notification.createMany({
      data: [...new Set([scope.userId, ...(b.ownerId ? [b.ownerId] : [])])].map((userId) => ({
        userId, workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "PUBLISH_PROBLEM" as const,
        data: { itemId, title: b.title, version: b.version, message },
        dedupeKey: `PUBLISH_PROBLEM:${userId}:${itemId}:${b.version}`,
      })),
      skipDuplicates: true,
    }),
  ]);
}
