import type { Prisma } from "@prisma/client";

/**
 * A new draft whose pictures differ from the one before: X's "Made with AI" label (ContentItem.madeWithAi), set by a person
 * for the pictures there were, goes back to its default. In the transaction that saves the draft; recorded like a
 * person's change.
 */
export async function resetAiLabel(tx: Prisma.TransactionClient, item: { id: string; workspaceId: string; brandId: string }, before: unknown, after: unknown, actorUserId: string | null) {
  const [a, b] = [before, after].map((body) => [...new Set((body as { photoKeys?: string[] } | null | undefined)?.photoKeys ?? [])].sort().join("\n"));
  if (before == null || a === b) return;
  const { count } = await tx.contentItem.updateMany({ where: { id: item.id, madeWithAi: { not: null } }, data: { madeWithAi: null } });
  if (count) await tx.auditEvent.create({ data: { workspaceId: item.workspaceId, brandId: item.brandId, actorUserId, action: "content.madeWithAi", entityType: "ContentItem", entityId: item.id, metadata: { to: null, because: "pictures" } } });
}
