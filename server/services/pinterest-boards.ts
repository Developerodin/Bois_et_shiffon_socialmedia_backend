import { prisma } from "@/server/db/prisma";
import { pinterestBoards } from "@/server/integrations/publishers";
import { accessToken } from "@/server/services/connections";

export type Boards = { id: string; name: string }[] | null;

/**
 * Each Pinterest account's boards, by connection id, for a post's view and New post. Any failure (expired access, bad
 * key, Pinterest down) is null, "couldn't load boards", never an error or Pinterest's own words. Accounts load side by
 * side, so several accounts still wait at most one boards deadline (~20 s).
 */
export async function boardsByAccount(connectionIds: readonly string[]): Promise<Record<string, Boards>> {
  const boards: Record<string, Boards> = {};
  await Promise.all(connectionIds.map(async (id) => {
    const c = await prisma.integrationConnection.findUnique({ where: { id } });
    boards[id] = c ? await accessToken(c).then((t) => pinterestBoards(t)).catch(() => null) : null;
  }));
  return boards;
}
