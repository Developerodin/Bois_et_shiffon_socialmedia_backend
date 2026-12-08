import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// list.ts also holds the route handlers, whose auth import pulls next-auth (unloadable under vitest). Not used here.
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn() }));
import type { NotificationKind, Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { countUnread, listNotifications } from "@/server/notifications/list";

/**
 * The bell's red number counts what the bell's unread lines count (countUnread against listNotifications' groups): a
 * network once for CHANNEL_DISCONNECTED, a post once for PUBLISH_PROBLEM, a workflow's newest notice, each other notice.
 */
let ws: string;
let brand: string;
let owner: string;
let task: string;
let workflow: string;
let n = 0;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-notification-badge" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  const role = await prisma.role.create({
    data: { workspaceId: ws, slug: "owner", name: "Owner", isSystem: true, permissions: ["brand.read", "agents.read", "integrations.manage", "tasks.read", "tasks.all", "tasks.manage"] },
  });
  owner = (await prisma.user.create({ data: { email: "owner@notification-badge.test" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner, roleId: role.id } });
  task = (await prisma.task.create({ data: { workspaceId: ws, brandId: brand, title: "T", ownerId: owner } })).id;
  workflow = (await prisma.contentWorkflow.create({ data: { workspaceId: ws, brandId: brand, requestId: "r1", source: "agents", status: "REVIEW_PLAN", input: {} } })).id;
});

beforeEach(async () => {
  await prisma.notification.deleteMany({});
});

const notice = (kind: NotificationKind, extra: { data?: Prisma.InputJsonValue; taskId?: string; workflowId?: string } = {}) => ({
  userId: owner, workspaceId: ws, brandId: brand, kind, dedupeKey: `k${n++}`, createdAt: new Date(Date.now() - 1_000_000 + n * 1000), ...extra,
});
const add = (rows: ReturnType<typeof notice>[]) => prisma.notification.createMany({ data: rows });
/**
 * What the bell's header counts over its unread lines: a group's count, a workflow's line once. Mirrors the web's
 * noticesIn (components/shell/notification-bell.tsx); change them together.
 */
const bellUnread = async () => (await listNotifications(owner, ws)).notifications.filter((x) => !x.readAt).reduce((s, x) => s + (x.kind === "WORKFLOW" ? 1 : x.count), 0);

describe("countUnread counts the bell's groups", () => {
  it("three disconnected notices for one network on one brand count 1", async () => {
    await add([1, 2, 3].map(() => notice("CHANNEL_DISCONNECTED", { data: { provider: "META", count: 2 } })));
    expect(await countUnread(owner, ws)).toBe(1);
    expect(await bellUnread()).toBe(1);
  });

  it("disconnected notices for two networks count 2", async () => {
    await add([notice("CHANNEL_DISCONNECTED", { data: { provider: "META", count: 1 } }), notice("CHANNEL_DISCONNECTED", { data: { provider: "META", count: 1 } }), notice("CHANNEL_DISCONNECTED", { data: { provider: "PINTEREST", count: 1 } })]);
    expect(await countUnread(owner, ws)).toBe(2);
    expect(await bellUnread()).toBe(2);
  });

  it("the same network disconnected on two brands counts 2 (one bell line per brand)", async () => {
    const other = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b2", displayName: "B2" } })).id;
    await add([notice("CHANNEL_DISCONNECTED", { data: { provider: "META", count: 1 } }), { ...notice("CHANNEL_DISCONNECTED", { data: { provider: "META", count: 1 } }), brandId: other }]);
    expect(await countUnread(owner, ws)).toBe(2);
    expect(await bellUnread()).toBe(2);
  });

  it("two publish problems for one post count 1; another post counts again", async () => {
    await add([notice("PUBLISH_PROBLEM", { data: { itemId: "p1", title: "A", message: "x" } }), notice("PUBLISH_PROBLEM", { data: { itemId: "p1", title: "A", message: "y" } })]);
    expect(await countUnread(owner, ws)).toBe(1);
    await add([notice("PUBLISH_PROBLEM", { data: { itemId: "p2", title: "B", message: "x" } })]);
    expect(await countUnread(owner, ws)).toBe(2);
    expect(await bellUnread()).toBe(2);
  });

  it("task notices count one each, a workflow's two notices once, and the badge equals the bell over a mix", async () => {
    await add([
      notice("TASK_ASSIGNED", { taskId: task }), notice("TASK_ASSIGNED", { taskId: task }), notice("REVIEW_REQUESTED", { taskId: task }),
      notice("WORKFLOW", { workflowId: workflow, data: { event: "started", count: 0 } }), notice("WORKFLOW", { workflowId: workflow, data: { event: "plan", count: 1 } }),
      notice("CHANNEL_DISCONNECTED", { data: { provider: "META", count: 1 } }), notice("CHANNEL_DISCONNECTED", { data: { provider: "META", count: 1 } }),
    ]);
    expect(await countUnread(owner, ws)).toBe(5);
    expect(await bellUnread()).toBe(5);
  });

  it("stops at 100 groups: 150 task notices count 100", async () => {
    await add(Array.from({ length: 150 }, () => notice("TASK_ASSIGNED", { taskId: task })));
    expect(await countUnread(owner, ws)).toBe(100);
  });

  // Each post's refusal twice (one notice per version), so in any scan order the first 100 rows hold repeats: a LIMIT
  // on rows before the DISTINCT counted 70 or so here, and the web showed that instead of 99+.
  const refused = (item: string) => notice("PUBLISH_PROBLEM", { data: { itemId: item, title: item, message: "x" } });

  it("132 unread with grouped kinds in 101 groups count 100 (the web's 99+)", async () => {
    await add([
      ...Array.from({ length: 30 }, (_, i) => [refused(`twice${i}`), refused(`twice${i}`)]).flat(),
      ...Array.from({ length: 70 }, (_, i) => refused(`once${i}`)),
      notice("CHANNEL_DISCONNECTED", { data: { provider: "META", count: 1 } }), notice("CHANNEL_DISCONNECTED", { data: { provider: "META", count: 1 } }),
    ]);
    expect(await prisma.notification.count({ where: { userId: owner, readAt: null } })).toBe(132);
    expect(await countUnread(owner, ws)).toBe(100);
  });

  it("132 unread in 66 groups count 66, as the bell does", async () => {
    await add(Array.from({ length: 66 }, (_, i) => [refused(`p${i}`), refused(`p${i}`)]).flat());
    expect(await countUnread(owner, ws)).toBe(66);
    expect(await bellUnread()).toBe(66);
  });
});
