import "server-only";
import type { ConnectionStatus, ContentChannel, IntegrationProvider } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { alertRecipients } from "@/server/notifications/ads";
import { publishingOff } from "@/server/integrations/linkedin-api";
import { type brandConnections, byHandNow, CHANNEL_PROVIDER } from "@/server/services/publishing";
import { xAllowedIn } from "@/server/services/x-allowed";

/**
 * Owner answer 6: a post planned for a channel that isn't connected stays a draft. If its date is still ahead, the
 * people who can reconnect hear about it (a CHANNEL_DISCONNECTED notice) and /social marks that channel's row (the
 * content summary's `disconnected` count); a past date says nothing.
 *
 * Disconnected, for one post: its channel publishes through an API (not by hand: byHandNow, so LinkedIn and X never count
 * while the brand has no account there), and
 *  - it is planned to an account (connectionId) that is no longer ACTIVE (needs reconnect, disconnected or gone), or
 *  - it names no account and the brand has no ACTIVE account for the channel's network.
 * A draft-only workflow target counts too: it was planned knowing, but it still can't go out until someone connects.
 * A story a person posts by hand (byHand) never counts. Scheduled posts don't count: they are booked on their own
 * account, and disconnecting it sends them back to Approved (counted then); a broken account fails them at their time,
 * which the post shows.
 */
export const DISCONNECT_STATUSES = ["PLANNED", "BRIEF_READY", "DRAFT_REVIEW", "AWAITING_APPROVAL", "APPROVED", "BLOCKED"] as const;

type Conn = { id: string; provider: IntegrationProvider; status: ConnectionStatus };

/** Pure: whether one post can't go out on its planned channel today (see above). `conns`: the brand's connections, without X where the workspace isn't allowed it. */
export function isDisconnected(item: { channel: ContentChannel; connectionId: string | null }, conns: readonly Conn[]): boolean {
  const provider = CHANNEL_PROVIDER[item.channel];
  if (!provider || byHandNow(item.channel, conns, publishingOff)) return false;
  if (item.connectionId) return conns.find((c) => c.id === item.connectionId)?.status !== "ACTIVE";
  return !conns.some((c) => c.provider === provider && c.status === "ACTIVE");
}

const API_CHANNELS = (Object.keys(CHANNEL_PROVIDER) as ContentChannel[]).filter((c) => CHANNEL_PROVIDER[c]);

/**
 * The future, still-open posts on a disconnected channel, with their brand and network. `brandId`: one brand (the
 * summary, a Planner run, a disconnect), else every brand (the daily sweep). Three queries; with `read` (that brand's
 * connections, which the summary reads anyway) one, beside it.
 * ponytail: the sweep reads every brand's open future posts on API channels (no index on scheduledFor alone); fine at
 * thousands. Past that, add a partial index on scheduledFor for these statuses or sweep brand by brand.
 */
export async function disconnectedPosts(now: Date, scope?: { workspaceId: string; brandId: string }, read?: ReturnType<typeof brandConnections>) {
  const [items, known] = await Promise.all([prisma.contentItem.findMany({
    where: { ...(scope ? { workspaceId: scope.workspaceId, brandId: scope.brandId } : {}), status: { in: [...DISCONNECT_STATUSES] }, scheduledFor: { gt: now }, channel: { in: API_CHANNELS }, byHand: false },
    select: { id: true, workspaceId: true, brandId: true, channel: true, connectionId: true },
  }), read]);
  if (!items.length) return [];
  const cut = (connsOf: (brandId: string) => readonly Conn[]) =>
    items.filter((i) => isDisconnected(i, connsOf(i.brandId))).map((i) => ({ ...i, provider: CHANNEL_PROVIDER[i.channel]! }));
  if (known) {
    const conns = known.connections.filter((c) => c.provider !== "X" || !known.off("X"));
    return cut(() => conns);
  }
  const brandIds = [...new Set(items.map((i) => i.brandId))];
  const [all, xAllowed] = await Promise.all([
    prisma.integrationConnection.findMany({ where: { brandId: { in: brandIds } }, select: { id: true, workspaceId: true, brandId: true, provider: true, status: true } }),
    xAllowedIn([...new Set(items.map((i) => i.workspaceId))]),
  ]);
  const conns = all.filter((c) => c.provider !== "X" || xAllowed.has(c.workspaceId));
  const byBrand = new Map<string, Conn[]>();
  for (const c of conns) byBrand.set(c.brandId, [...(byBrand.get(c.brandId) ?? []), c]);
  return cut((brandId) => byBrand.get(brandId) ?? []);
}

/** The Monday (UTC) of `now`'s week, yyyy-mm-dd: a notice is sent at most once a week per person, brand and network. */
export function weekKey(now: Date): string {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

export type DisconnectedNoticeData = { provider: IntegrationProvider; count: number };

/**
 * One CHANNEL_DISCONNECTED notice per person who can reconnect (integrations.manage on a live brand), brand and
 * network with future posts that can't go out, at most once a week (dedupe key), saying how many posts it was when
 * written. Run by the daily sweep (every brand), after a Planner run and after a disconnect (that brand). Returns how
 * many were written. Never throws for one brand: a notice can't fail the run or the disconnect that asked for it.
 */
export async function notifyDisconnected(now: Date, scope?: { workspaceId: string; brandId: string }): Promise<number> {
  const posts = await disconnectedPosts(now, scope);
  const groups = new Map<string, { workspaceId: string; brandId: string; provider: IntegrationProvider; count: number }>();
  for (const p of posts) {
    const key = `${p.brandId}:${p.provider}`;
    const g = groups.get(key) ?? { workspaceId: p.workspaceId, brandId: p.brandId, provider: p.provider, count: 0 };
    g.count++;
    groups.set(key, g);
  }
  const week = weekKey(now);
  let written = 0;
  for (const g of groups.values()) {
    try {
      const to = await alertRecipients(g, ["integrations.manage"]);
      if (!to.length) continue;
      const data: DisconnectedNoticeData = { provider: g.provider, count: g.count };
      written += (await prisma.notification.createMany({
        data: to.map((userId) => ({ kind: "CHANNEL_DISCONNECTED" as const, workspaceId: g.workspaceId, brandId: g.brandId, userId, data, dedupeKey: `CHANNEL_DISCONNECTED:${userId}:${g.brandId}:${g.provider}:${week}` })),
        skipDuplicates: true,
      })).count;
    } catch (e) {
      console.error("[notifications] disconnected channel notice failed", g.brandId, g.provider, e);
    }
  }
  return written;
}
