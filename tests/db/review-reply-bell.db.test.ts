import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => null) }));

import { prisma } from "@/server/db/prisma";
import { ensureSystemRoles } from "@/server/auth/permissions";
import { notifyReviewReplies } from "@/server/google/review-drafts";
import { listNotifications } from "@/server/notifications/list";

/** A REVIEW_REPLY notice reaches the bell with its event and the day's count, so the web can say what it is about. */
const B = "rrb-a";
let ws: string;
let owner: string;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-review-reply-bell" } })).id;
  await ensureSystemRoles(ws);
  await prisma.brand.create({ data: { id: B, workspaceId: ws, slug: B, displayName: "A", profile: { create: { locales: ["fr"], timeZone: "Europe/Paris" } } } });
  const role = await prisma.role.findFirstOrThrow({ where: { workspaceId: ws, slug: "owner" } });
  owner = (await prisma.user.create({ data: { email: "owner@review-reply-bell.test", name: "owner" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner, roleId: role.id } });
});

describe("REVIEW_REPLY in the bell list", () => {
  it("carries the event and the day's count, and nothing else about the reviews", async () => {
    const scope = { workspaceId: ws, brandId: B };
    await notifyReviewReplies(scope, "problems", 1);
    await notifyReviewReplies(scope, "problems", 2);
    const [n] = (await listNotifications(owner, ws)).notifications.filter((x) => x.kind === "REVIEW_REPLY");
    expect(n?.reviewReply).toEqual({ event: "problems", count: 3 });
    expect(n?.action).toEqual({ label: "Open reviews", href: "/reviews" });
    expect(n).toMatchObject({ taskId: null, taskTitle: null, alert: null, review: null });
  });

  it("is null for a stored event this server doesn't know", async () => {
    await prisma.notification.updateMany({ where: { kind: "REVIEW_REPLY" }, data: { data: { event: "something", count: 1 }, readAt: null } });
    const [n] = (await listNotifications(owner, ws)).notifications.filter((x) => x.kind === "REVIEW_REPLY");
    expect(n?.reviewReply).toBeNull();
  });
});
