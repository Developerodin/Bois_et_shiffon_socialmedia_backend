import type { ContentChannel, IntegrationProvider, Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { publishingOff } from "@/server/integrations/linkedin-api";
import { xEnabled } from "@/server/integrations/x-api";
import { UnknownWorkspaceError } from "@/server/services/subscriptions";

/**
 * Who may use X: a workspace a platform admin allowed it (Workspace.xAllowed, off by default; owner, 2026-12-18), as
 * every X post is on our bill. Anywhere else X is as if X_ENABLED were off: not connectable, its account not shown, its
 * posts by hand, and a booked one refused before it is sent. A connected account can still be seen and disconnected
 * (stoppedConnections). X_ENABLED stays the master switch.
 */
export async function xAllowedIn(workspaceIds: readonly string[], db: Prisma.TransactionClient = prisma): Promise<ReadonlySet<string>> {
  if (!xEnabled() || !workspaceIds.length) return new Set();
  return new Set((await db.workspace.findMany({ where: { id: { in: [...workspaceIds] }, xAllowed: true }, select: { id: true } })).map((w) => w.id));
}

/** Channels the app knows but can't post yet, by the name people see: off for everyone, though their Page's other posts go out. */
const NOT_YET: Partial<Record<ContentChannel, string>> = { FACEBOOK_REEL: "Facebook Reels", FACEBOOK_STORY: "Facebook stories" };
/** The name of a channel that is off by itself, whatever its provider; undefined for every other. */
export const offByName = (channel?: ContentChannel): string | undefined => channel && NOT_YET[channel];

/**
 * publishingOff for one workspace: the switches, and X where it isn't allowed. With the post's channel, also a channel
 * that is off by itself (offByName); a question about the account leaves it out.
 */
export async function channelsOff(workspaceId: string, db?: Prisma.TransactionClient): Promise<(provider: IntegrationProvider | null, channel?: ContentChannel) => boolean> {
  const x = (await xAllowedIn([workspaceId], db)).has(workspaceId);
  return (provider, channel) => publishingOff(provider) || (provider === "X" && !x) || offByName(channel) !== undefined;
}

/** Where a provider (or channel) that channelsOff says is off is off: everywhere here, or (X) for this workspace alone. */
export const offWhere = (provider: IntegrationProvider, channel?: ContentChannel) => (publishingOff(provider) || offByName(channel) ? "on this server" : "for this workspace");
/** Why a booked post won't go out: its provider was switched off since. Its status and booking stay; it is refused at its time. */
export const wontGoOut = (provider: IntegrationProvider, channel?: ContentChannel) =>
  `This post won't go out at its time: posting to ${offByName(channel) ?? (provider === "X" ? "X" : "LinkedIn")} is switched off ${offWhere(provider, channel)}. Cancel the schedule and post it by hand.`;

/** Platform admin: allow a workspace X, or take it away (its booked X posts then go back to Approved at their time). The same again changes nothing. */
export async function setXAllowed(workspaceId: string, allowed: boolean, actorUserId: string) {
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.workspace.updateMany({ where: { id: workspaceId, xAllowed: !allowed }, data: { xAllowed: allowed } });
    if (count) await tx.auditEvent.create({ data: { workspaceId, actorUserId, action: "platform.x_allowed_set", entityType: "Workspace", entityId: workspaceId, metadata: { from: !allowed, to: allowed } } });
    else if (!(await tx.workspace.findUnique({ where: { id: workspaceId }, select: { id: true } }))) throw new UnknownWorkspaceError(`No workspace ${workspaceId}`);
  });
}
