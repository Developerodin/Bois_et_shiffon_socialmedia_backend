import { ContentChannel } from "@prisma/client";
import { fromAccessError } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { disconnectedPosts } from "@/server/content/disconnected";
import { prisma } from "@/server/db/prisma";
import { xPremium } from "@/server/integrations/x-api";
import { brandConnections, CHANNEL_PROVIDER, framesOut, handChannels } from "@/server/services/publishing";
import { wontGoOut } from "@/server/services/x-allowed";
import { OPEN_STATUSES, STATUS_GROUPS } from "@/shared";

/** A dated post that can still go out: open, and not blocked. */
const UPCOMING = OPEN_STATUSES.filter((s) => s !== "BLOCKED");

/**
 * Per channel, for the Social & Content landing (web /social): how many posts wait for approval and the next planned
 * post (dated from now, open, not blocked), with its status so a dated draft reads differently from a scheduled post.
 * `disconnected`: its future open posts that can't go out because the channel isn't connected (owner answer 6,
 * server/content/disconnected.ts), the row's attention badge. `byHand`: the brand
 * posts this channel by hand now (postsByHand). `premium`: only on X, when its account has X Premium. Every channel is listed, empty ones with 0 and null. Read straight from the table, not the calendar's 200-row
 * window, so many undated posts can't hide the dated ones.
 * ponytail: two reads: a groupBy, and the brand's open dated posts from now on (five columns) on the
 * (brandId, scheduledFor) index, the first per channel kept here. Fine at hundreds of future posts; past a few thousand
 * use one `DISTINCT ON (channel)` query with a (brandId, channel, scheduledFor) index.
 */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    const brand = { workspaceId: scope.workspaceId, brandId: scope.brandId };
    const now = new Date();
    const channels = Object.values(ContentChannel);
    const connections = brandConnections(brand);
    const [awaiting, upcoming, disconnected, byHand] = await Promise.all([
      prisma.contentItem.groupBy({ by: ["channel"], where: { ...brand, status: { in: [...STATUS_GROUPS.awaiting] } }, _count: { _all: true } }),
      prisma.contentItem.findMany({
        where: { ...brand, status: { in: [...UPCOMING] }, scheduledFor: { gte: now } },
        orderBy: [{ scheduledFor: "asc" }, { createdAt: "asc" }],
        select: { id: true, title: true, scheduledFor: true, status: true, channel: true },
      }),
      disconnectedPosts(now, brand, connections),
      handChannels(brand, undefined, connections),
    ]);
    // Booked on a channel that was switched off since: why it won't go out.
    const { off, connections: accounts } = await connections;
    const stopped = (channel: ContentChannel, status: string) => {
      const provider = CHANNEL_PROVIDER[channel];
      return status === "SCHEDULED" && provider && off(provider, channel) ? { wontGoOut: wontGoOut(provider, channel) } : {};
    };
    // Whether the X account takes more than 280, for a text being written.
    const premium = !off("X") && accounts.some((c) => c.provider === "X" && xPremium(c.xTier));
    const cut = new Map<string, number>();
    for (const p of disconnected) cut.set(p.channel, (cut.get(p.channel) ?? 0) + 1);
    const counts = new Map(awaiting.map((g) => [g.channel, g._count._all]));
    // Sorted by date: the first row seen per channel is its next post.
    const first = new Map<string, { id: string; title: string; scheduledFor: Date | null; status: string; wontGoOut?: string }>();
    for (const { channel, ...post } of upcoming) if (!first.has(channel)) first.set(channel, { ...post, ...stopped(channel, post.status) });
    // A Facebook story's booked rest: some frames are out, so it says that instead (one read, for that one post).
    const story = first.get("FACEBOOK_STORY");
    if (story?.wontGoOut) {
      const booked = await prisma.publicationAttempt.findFirst({ where: { ...brand, contentItemId: story.id, status: "SCHEDULED" }, select: { provider: true, target: true } });
      if (booked) story.wontGoOut = wontGoOut(booked.provider, "FACEBOOK_STORY", framesOut(booked.target));
    }
    return Response.json({ channels: channels.map((channel) => ({ channel, awaiting: counts.get(channel) ?? 0, next: first.get(channel) ?? null, disconnected: cut.get(channel) ?? 0, byHand: byHand(channel), ...(channel === "X_POST" && premium && { premium }) })) });
  } catch (error) {
    return fromAccessError(error);
  }
}
