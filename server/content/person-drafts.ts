import { prisma } from "@/server/db/prisma";
import { personDrafts, sentBack } from "@/server/content/draft-author";
import { STORIES } from "@/server/content/post-type";
import { lock, TX } from "@/server/services/publishing";

/** A person's draft left at review from before its check became optional: on to approval, unless it changed meanwhile. */
export const toApproval = (itemId: string, versionId: string) =>
  prisma.$transaction(async (tx) => {
    await lock(tx, itemId);
    const now = await tx.contentItem.findUnique({ where: { id: itemId }, select: { status: true, versions: { orderBy: { version: "desc" }, take: 1, select: { id: true } }, decisions: { orderBy: { createdAt: "desc" }, take: 1, select: { verdict: true, contentVersionId: true } } } });
    if (now?.status !== "DRAFT_REVIEW" || now.versions[0]?.id !== versionId || sentBack(now.decisions[0], versionId)) return false;
    await tx.contentItem.update({ where: { id: itemId }, data: { status: "AWAITING_APPROVAL" } });
    return true;
  }, TX);

const BATCH = 200;
/**
 * A step of the daily sweep (server/jobs/runner.ts): people's drafts still stored at DRAFT_REVIEW from before their
 * check became optional go to AWAITING_APPROVAL, so the counts that read the stored status (the channel summary, the
 * digest, chat, workflows) see them as the posts list does. One an approver sent back stays. Nothing makes new ones
 * (saveDraft), so after its first run it finds none; run twice it moves nothing more. Each move is under the post's
 * lock and skipped when the post changed meanwhile. No notice: these are old posts. Returns how many moved.
 * ponytail: reads every brand's person-saved drafts at review each day; delete this step once it has run everywhere.
 */
export async function settlePersonDrafts(): Promise<number> {
  let moved = 0;
  for (let after = ""; ; ) {
    const items = await prisma.contentItem.findMany({
      where: { id: { gt: after }, status: "DRAFT_REVIEW", studio: false, channel: { notIn: STORIES }, versions: { some: { createdBy: { not: "agent" } } } },
      orderBy: { id: "asc" }, take: BATCH,
      select: {
        id: true, channel: true, studio: true,
        versions: { orderBy: { version: "desc" }, take: 1, select: { id: true, createdBy: true, body: true } },
        decisions: { orderBy: { createdAt: "desc" }, take: 1, select: { verdict: true, contentVersionId: true } },
      },
    });
    const mine = await personDrafts(prisma, items);
    for (const i of items) {
      if (mine.has(i.id) && !sentBack(i.decisions[0], i.versions[0]!.id) && (await toApproval(i.id, i.versions[0]!.id))) moved++;
    }
    if (items.length < BATCH) return moved;
    after = items.at(-1)!.id;
  }
}
