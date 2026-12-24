import type { ContentChannel, IntegrationProvider, Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { facebookReelsOn, facebookStoriesOn, publishingOff } from "@/server/integrations/linkedin-api";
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

/** Channels with a switch of their own, and the name people see: their Page's other posts go out while these are off. */
const OWN_SWITCH: Partial<Record<ContentChannel, { name: string; on: (workspaceId?: string) => boolean }>> = {
  FACEBOOK_REEL: { name: "Facebook Reels", on: facebookReelsOn },
  FACEBOOK_STORY: { name: "Facebook stories", on: facebookStoriesOn },
};
const ownSwitch = (channel?: ContentChannel) => channel && OWN_SWITCH[channel];
/** The name of a channel with its own switch, on or off; undefined for every other. */
export const ownSwitchName = (channel?: ContentChannel): string | undefined => ownSwitch(channel)?.name;
/** A channel that is off by itself here, whatever its provider: Facebook Reels or stories where they aren't on. */
export const offByItself = (workspaceId: string, channel?: ContentChannel): boolean => ownSwitch(channel)?.on(workspaceId) === false;

/**
 * publishingOff for one workspace: the switches, and X where it isn't allowed. With the post's channel, also a channel
 * that is off by itself (offByItself); a question about the account leaves it out.
 */
export async function channelsOff(workspaceId: string, db?: Prisma.TransactionClient): Promise<(provider: IntegrationProvider | null, channel?: ContentChannel) => boolean> {
  const x = (await xAllowedIn([workspaceId], db)).has(workspaceId);
  return (provider, channel) => publishingOff(provider) || (provider === "X" && !x) || offByItself(workspaceId, channel);
}

/** Where a provider (or channel) that channelsOff says is off is off: everywhere here, or (X, Facebook Reels and stories on for others) for this workspace alone. */
export const offWhere = (provider: IntegrationProvider, channel?: ContentChannel) =>
  publishingOff(provider) || ownSwitch(channel)?.on() === false ? "on this server" : "for this workspace";
/** Said of a post whose channel is off by itself here (offByItself), before anything is booked. */
export const switchedOff = (provider: IntegrationProvider, channel?: ContentChannel) => `Posting to ${ownSwitchName(channel) ?? "this channel"} is switched off ${offWhere(provider, channel)}.`;
/** How many of a story's frames are out already (publishing.ts framesOut). */
export type FramesOut = { posted: number; total: number };
/** Part of a Facebook story is out and stories were switched off since: never "post it by hand", which would post those frames again. `booked`: Post the rest is still to run, and only a cancelled one can be marked as done. */
export const restSwitchedOff = ({ posted, total }: FramesOut, booked = false) =>
  `${posted} of ${total} frames ${posted === 1 ? "is" : "are"} already on Facebook. The other ${total - posted === 1 ? "one" : total - posted} can't be posted while Facebook stories are switched off. Don't post the whole story again. ${booked ? "Cancel the schedule, then wait or mark it as done." : "Wait, or mark it as done."}`;
/** Why a booked post won't go out: its provider was switched off since. Its status and booking stay; it is refused at its time. `out`: a Facebook story's. */
export const wontGoOut = (provider: IntegrationProvider, channel?: ContentChannel, out?: FramesOut | null) =>
  channel === "FACEBOOK_STORY" && out?.posted ? restSwitchedOff(out, true)
  : `This post won't go out at its time: posting to ${ownSwitchName(channel) ?? (provider === "X" ? "X" : "LinkedIn")} is switched off ${offWhere(provider, channel)}. Cancel the schedule and post it by hand.`;

/** Platform admin: allow a workspace X, or take it away (its booked X posts then go back to Approved at their time). The same again changes nothing. */
export async function setXAllowed(workspaceId: string, allowed: boolean, actorUserId: string) {
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.workspace.updateMany({ where: { id: workspaceId, xAllowed: !allowed }, data: { xAllowed: allowed } });
    if (count) await tx.auditEvent.create({ data: { workspaceId, actorUserId, action: "platform.x_allowed_set", entityType: "Workspace", entityId: workspaceId, metadata: { from: !allowed, to: allowed } } });
    else if (!(await tx.workspace.findUnique({ where: { id: workspaceId }, select: { id: true } }))) throw new UnknownWorkspaceError(`No workspace ${workspaceId}`);
  });
}
