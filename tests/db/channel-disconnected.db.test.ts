import { beforeAll, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import { prisma } from "@/server/db/prisma";
import { disconnectedPosts, notifyDisconnected, weekKey } from "@/server/content/disconnected";
import { listNotifications } from "@/server/notifications/list";
import { GET as summary } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/summary/route";

/**
 * Owner answer 6: a post planned with a future date for a channel that isn't connected counts on that channel's
 * /social row (the summary) and tells the people who can reconnect it, once a week; past dates, by-hand channels and
 * scheduled posts don't count.
 */
let ws: string;
let brand: string;
const owner = { id: "" };
const viewer = { id: "" };
const now = new Date();
const day = (n: number) => new Date(now.getTime() + n * 86_400_000);
const ids: Record<string, string> = {};

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-disconnected" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
  const manage = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "integrations.manage"] } });
  const read = await prisma.role.create({ data: { workspaceId: ws, slug: "viewer", name: "viewer", permissions: ["brand.read"] } });
  owner.id = (await prisma.user.create({ data: { email: "owner@disconnected.test", name: "Owner" } })).id;
  viewer.id = (await prisma.user.create({ data: { email: "viewer@disconnected.test", name: "Viewer" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner.id, roleId: manage.id } });
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: viewer.id, roleId: read.id } });
  const conn = (provider: "INSTAGRAM" | "META", externalAccountId: string, status: "ACTIVE" | "ERROR" | "REVOKED") =>
    prisma.integrationConnection.create({ data: { workspaceId: ws, brandId: brand, provider, externalAccountId, displayName: externalAccountId, status, scopes: [], credentialKeyVersion: 1, connectedByUserId: owner.id } }).then((c) => c.id);
  await conn("INSTAGRAM", "ig-broken", "ERROR");
  const page = await conn("META", "page", "ACTIVE");
  const oldPage = await conn("META", "old-page", "REVOKED");
  const post = (key: string, channel: string, status: string, when: Date | null, connectionId: string | null = null) =>
    prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: key, channel: channel as never, status: status as never, scheduledFor: when, connectionId } }).then((i) => (ids[key] = i.id));
  await post("ig-future", "INSTAGRAM_CAROUSEL", "PLANNED", day(3)); // no active Instagram account: counts
  await post("ig-past", "INSTAGRAM_POST", "AWAITING_APPROVAL", day(-1)); // past: no
  await post("ig-undated", "INSTAGRAM_POST", "PLANNED", null); // no date: no
  await post("fb-ok", "FACEBOOK_POST", "APPROVED", day(2), page); // its account works: no
  await post("fb-old", "FACEBOOK_POST", "DRAFT_REVIEW", day(2), oldPage); // planned on a disconnected Page: counts, though another works
  await post("fb-any", "FACEBOOK_POST", "PLANNED", day(4)); // no account named, one works: no
  await post("pin-future", "PINTEREST_PIN", "APPROVED", day(5)); // no Pinterest at all: counts
  await post("pin-scheduled", "PINTEREST_PIN", "SCHEDULED", day(5)); // scheduled: no
  await post("pin-cancelled", "PINTEREST_PIN", "CANCELLED", day(5)); // closed: no
  await post("li-future", "LINKEDIN_POST", "PLANNED", day(5)); // posted by hand: never
  // A story the person posts themselves from a downloaded package (byHand): never.
  await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "story-by-hand", channel: "INSTAGRAM_STORY", status: "APPROVED", scheduledFor: day(3), byHand: true } });
});

const scope = () => ({ workspaceId: ws, brandId: brand });

describe("disconnected channels", () => {
  it("finds the future open posts on a channel that isn't connected", async () => {
    const found = await disconnectedPosts(now, scope());
    expect(found.map((p) => p.id).sort()).toEqual([ids["ig-future"], ids["fb-old"], ids["pin-future"]].sort());
    expect(Object.fromEntries(found.map((p) => [p.id, p.provider]))).toEqual({ [ids["ig-future"]!]: "INSTAGRAM", [ids["fb-old"]!]: "META", [ids["pin-future"]!]: "PINTEREST" });
  });

  it("counts them per channel on the /social summary", async () => {
    who.userId = viewer.id;
    const res = await summary(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content/summary`), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
    const { channels } = (await res.json()) as { channels: { channel: string; disconnected: number }[] };
    const cut = Object.fromEntries(channels.filter((c) => c.disconnected).map((c) => [c.channel, c.disconnected]));
    expect(cut).toEqual({ INSTAGRAM_CAROUSEL: 1, FACEBOOK_POST: 1, PINTEREST_PIN: 1 });
  });

  it("tells the people who can reconnect, one notice per network, at most once a week", async () => {
    expect(await notifyDisconnected(now, scope())).toBe(3);
    expect(await notifyDisconnected(now, scope())).toBe(0);
    const rows = await prisma.notification.findMany({ where: { brandId: brand, kind: "CHANNEL_DISCONNECTED" } });
    expect(rows.map((r) => r.userId)).toEqual([owner.id, owner.id, owner.id]);
    expect(rows.map((r) => (r.data as { provider: string }).provider).sort()).toEqual(["INSTAGRAM", "META", "PINTEREST"]);
    expect(rows.every((r) => r.dedupeKey.endsWith(`:${weekKey(now)}`))).toBe(true);
  });

  it("shows in the bell for someone who can reconnect, not for someone who only reads the brand", async () => {
    await prisma.notification.create({ data: { kind: "CHANNEL_DISCONNECTED", workspaceId: ws, brandId: brand, userId: viewer.id, data: { provider: "INSTAGRAM", count: 1 }, dedupeKey: "manual-viewer" } });
    const mine = await listNotifications(owner.id, ws);
    const notice = mine.notifications.find((n) => n.kind === "CHANNEL_DISCONNECTED")!;
    expect(notice.action).toEqual({ label: "Open channels", href: "/social" });
    expect(notice.category).toBe("action");
    expect(notice.count).toBe(3);
    expect(notice.disconnected?.count).toBe(1);
    expect((await listNotifications(viewer.id, ws)).notifications.some((n) => n.kind === "CHANNEL_DISCONNECTED")).toBe(false);
  });

  it("says it again the next week while a post still can't go out; nothing once its date has passed", async () => {
    await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "later", channel: "PINTEREST_PIN", status: "PLANNED", scheduledFor: day(20) } });
    // A week on, only the Pinterest post is still ahead: one new notice, for Pinterest.
    expect(await notifyDisconnected(day(7), scope())).toBe(1);
    expect(await notifyDisconnected(day(30), scope())).toBe(0);
  });

  it("the bell counts channels, not weekly notices: one network noticed two weeks running is one channel", async () => {
    // Unread now: Instagram, Facebook, Pinterest from the first week, and Pinterest again from the next.
    const unread = await prisma.notification.count({ where: { userId: owner.id, brandId: brand, kind: "CHANNEL_DISCONNECTED", readAt: null } });
    expect(unread).toBe(4);
    const notice = (await listNotifications(owner.id, ws)).notifications.find((n) => n.kind === "CHANNEL_DISCONNECTED")!;
    expect(notice.count).toBe(3);
  });

  it("the bell counts posts that couldn't be scheduled, not notices: one post refused on two versions is one", async () => {
    const notice = (itemId: string, key: string) =>
      prisma.notification.create({ data: { kind: "PUBLISH_PROBLEM", workspaceId: ws, brandId: brand, userId: owner.id, data: { itemId, title: "t", message: "m" }, dedupeKey: key } });
    await notice("post-a", "pp-a-v1");
    await notice("post-a", "pp-a-v2");
    const one = (await listNotifications(owner.id, ws)).notifications.find((n) => n.kind === "PUBLISH_PROBLEM")!;
    expect(one.count).toBe(1);
    expect(one.action).toEqual({ label: "Open post", href: "/calendar?post=post-a" });
    await notice("post-b", "pp-b-v1");
    const two = (await listNotifications(owner.id, ws)).notifications.find((n) => n.kind === "PUBLISH_PROBLEM")!;
    expect(two.count).toBe(2);
    // Several at once name their project, one its post.
    const name = (await prisma.brand.findUniqueOrThrow({ where: { id: brand } })).displayName;
    expect([one.publishProblem?.project, two.publishProblem?.project]).toEqual([undefined, name]);
  });

  it("weeks start on Monday (UTC)", () => {
    expect(weekKey(new Date("2026-12-04T23:00:00Z"))).toBe("2026-11-30");
    expect(weekKey(new Date("2026-11-30T00:00:00Z"))).toBe("2026-11-30");
    expect(weekKey(new Date("2026-12-06T23:59:00Z"))).toBe("2026-11-30");
  });
});
