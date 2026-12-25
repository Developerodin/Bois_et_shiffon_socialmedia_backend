import type { ApprovalVerdict, Prisma } from "@prisma/client";
import { keyHolders } from "@/server/auth/permissions";
import { draftStanding } from "@/server/content/draft-author";
import { prisma } from "@/server/db/prisma";
import { alertRecipients } from "@/server/notifications/ads";

/**
 * POST_NOTICE notices for a post passing from one person to the next: it waits for approval (`waiting`), an agent's
 * draft failed its quality check (`check`), it was decided (`approved`, `changes`, `rejected`), it can be scheduled
 * (`ready`). The first two and the last leave the bell once they aren't true any more (visibleNotificationsSql).
 *
 * Written after the change is saved and never throwing, so a notice can't undo or refuse it.
 * shortcut: the process stopping between the two loses that notice; the post is on Overview all the same. Write them in
 * the change's own transaction when that matters.
 */
type Scope = { workspaceId: string; brandId: string };

/** How much of a note the bell shows. Whole characters: half an emoji isn't valid in jsonb. */
const cut = (note: string | null) => [...(note ?? "").toWellFormed()].slice(0, 140).join("");

async function safely({ brandId }: Scope, tell: () => Promise<unknown>) {
  try {
    await tell();
  } catch (e) {
    console.error("[notifications] post step not told", brandId, e);
  }
}

/** Who approves here: everybody, and the team without clients. */
export async function approversOf(scope: Scope) {
  const keys = ["brand.read", "content.approve"] as const;
  const [all, team] = await Promise.all([alertRecipients(scope, keys), keyHolders(prisma, scope.workspaceId, scope.brandId, keys, { clients: false, activeOnly: true })]);
  return { all, team };
}

/**
 * These posts' approvers hear that they wait for a decision, once a round: the key names the post's newest decision, so
 * saving a waiting draft again tells nobody and a draft made after "Request changes" is told anew. A failed check is the
 * team's to decide (draftStanding), so clients aren't told. Not told: who wrote the draft, `by` (who put it there), and
 * `except` (people another notice already tells). `approvers`: read once by a caller that tells of many posts.
 */
export const tellWaiting = (scope: Scope, posts: { id: string } | { workflowId: string }, { by, except = [], approvers = () => approversOf(scope) }: { by?: string; except?: readonly string[]; approvers?: () => ReturnType<typeof approversOf> } = {}) =>
  safely(scope, async () => {
    const items = await prisma.contentItem.findMany({
      where: { ...posts, workspaceId: scope.workspaceId, brandId: scope.brandId, status: { in: ["AWAITING_APPROVAL", "DRAFT_REVIEW"] } },
      select: {
        id: true, title: true, channel: true, studio: true, status: true,
        versions: { orderBy: { version: "desc" }, take: 1, select: { id: true, createdBy: true, body: true, checks: { orderBy: { createdAt: "desc" }, take: 1, select: { overall: true } } } },
        decisions: { orderBy: { createdAt: "desc" }, take: 1, select: { id: true } },
      },
    });
    const blocked = await Promise.all(items.map(async (i) => i.status === "DRAFT_REVIEW" && (await draftStanding(prisma, i, i.versions[0] ?? null)).blocked));
    const steps = items.flatMap((i, n) => (i.status === "AWAITING_APPROVAL" || blocked[n] ? [{ ...i, event: blocked[n] ? "check" : "waiting" }] : []));
    if (!steps.length) return;
    const { all, team } = await approvers();
    await prisma.notification.createMany({
      data: steps.flatMap((i) =>
        all
          .filter((id) => id !== by && id !== i.versions[0]?.createdBy && !except.includes(id) && (i.event === "waiting" || team.includes(id)))
          .map((userId) => ({
            userId, workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "POST_NOTICE" as const,
            // forClient: a client reads only what was written to them as one (visibleNotificationsSql).
            data: { event: i.event, itemId: i.id, title: i.title, ...(team.includes(userId) ? {} : { forClient: true }) },
            dedupeKey: `POST_NOTICE:${userId}:${i.event}:${i.id}:${i.decisions[0]?.id ?? "none"}`,
          }))),
      skipDuplicates: true,
    });
  });

const DECIDED: Record<ApprovalVerdict, "approved" | "changes" | "rejected"> = { APPROVED: "approved", CHANGES_REQUESTED: "changes", REJECTED: "rejected" };

/**
 * Who wrote the draft and who looks after the post hear what was decided; the team's publishers that an approved post
 * can be scheduled, unless they are told of the approval anyway. An agent's draft without an owner: whoever started its
 * run. Called once auto-publish has had its turn, as the post's status says which of the two it is. `edit`: the changes
 * are the person's to make, no agent rewrites it. Never to clients: the note is the team's.
 * `undone`: a send-back of an approved or scheduled post, so whoever approved and booked it hears it too, and when none of
 * them is left, the publishers.
 */
export const tellDecided = (
  scope: Scope,
  decision: { id: string; contentItemId: string; contentVersionId: string; verdict: ApprovalVerdict; note: string | null; userId: string; undone?: { approvedBy: string; bookedBy: string | null } | null },
  { edit = false } = {},
) =>
  safely(scope, async () => {
    const item = await prisma.contentItem.findFirst({
      where: { id: decision.contentItemId, workspaceId: scope.workspaceId, brandId: scope.brandId },
      select: { id: true, title: true, status: true, studio: true, ownerId: true, versions: { where: { id: decision.contentVersionId }, select: { createdBy: true, agentRunId: true } } },
    });
    if (!item) return;
    const event = DECIDED[decision.verdict];
    const undone = event === "changes" ? decision.undone : null;
    // Sent back: that it didn't go out, or couldn't be scheduled, is settled.
    if (event === "changes") await prisma.notification.deleteMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "PUBLISH_PROBLEM", data: { path: ["itemId"], equals: item.id } } });
    const version = item.versions[0];
    const byAgent = version?.createdBy === "agent";
    const starter = byAgent && !item.ownerId && version.agentRunId ? (await prisma.agentRun.findFirst({ where: { id: version.agentRunId }, select: { triggeredByUserId: true } }))?.triggeredByUserId : null;
    // A Studio reel is approved by sending it, so nobody is asked to schedule it.
    const ready = event === "approved" && item.status === "APPROVED" && !item.studio;
    const holding = (...keys: Parameters<typeof keyHolders>[3]) => keyHolders(prisma, scope.workspaceId, scope.brandId, keys, { clients: false, activeOnly: true });
    const [readers, publishers, editors] = await Promise.all([holding("brand.read"), ready || undone ? holding("brand.read", "publish.execute") : [], event === "changes" && edit ? holding("brand.read", "content.create") : []]);
    const others = (ids: readonly (string | null | undefined)[]) => [...new Set(ids)].filter((id): id is string => !!id && id !== decision.userId && readers.includes(id));
    const authors = others([byAgent ? starter : version?.createdBy, item.ownerId, undone?.approvedBy, undone?.bookedBy]);
    if (undone && !authors.length) authors.push(...others(publishers));
    const state = ready ? "ready" : event === "approved" && item.status === "SCHEDULED" ? "scheduled" : null;
    const next = (id: string) => (event === "changes" && edit ? (editors.some((e) => e === id) ? "edit" : "teamEdits") : state);
    const notice = (userId: string, of: string, data: Prisma.InputJsonObject) => ({
      userId, workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "POST_NOTICE" as const, actorId: decision.userId,
      data: { event: of, itemId: item.id, title: item.title, ...data }, dedupeKey: `POST_NOTICE:${userId}:${of}:${decision.id}`,
    });
    await prisma.notification.createMany({
      data: [
        // An approval's note is why it was approved anyway: it stays with the post.
        ...authors.map((id) => notice(id, event, { text: event === "approved" ? "" : cut(decision.note), ...(next(id) ? { state: next(id) } : {}), ...(undone?.bookedBy ? { wasScheduled: true } : {}) })),
        ...(ready ? others(publishers) : []).filter((id) => !authors.includes(id)).map((id) => notice(id, "ready", {})),
      ],
      skipDuplicates: true,
    });
  });
