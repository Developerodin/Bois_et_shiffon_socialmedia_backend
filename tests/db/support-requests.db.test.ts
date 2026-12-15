import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/server/db/prisma";
import { pruneSupportRequests } from "@/server/services/support-requests";

let userId = "";
let workspaceId = "";
beforeEach(async () => {
  await prisma.user.deleteMany();
  await prisma.workspace.deleteMany();
  userId = (await prisma.user.create({ data: { email: "ana@x.test" } })).id;
  workspaceId = (await prisma.workspace.create({ data: { name: "W", slug: "w" } })).id;
});

describe("deletion", () => {
  it("goes with the account, and stays without its workspace when that goes", async () => {
    await prisma.supportRequest.create({ data: { userId, workspaceId, message: "m" } });
    await prisma.workspace.delete({ where: { id: workspaceId } });
    expect(await prisma.supportRequest.findMany()).toMatchObject([{ userId, workspaceId: null, message: "m" }]);
    await prisma.user.delete({ where: { id: userId } });
    expect(await prisma.supportRequest.count()).toBe(0);
  });

  it("is cleaned up 90 days after resolving or a year after sending, whichever is first", async () => {
    const now = new Date("2026-12-15T03:00:00Z");
    const ago = (days: number) => new Date(now.getTime() - days * 86_400_000);
    const deleted = await prisma.user.create({ data: { email: "gone@x.test", deletedAt: ago(1) } });
    await prisma.supportRequest.createMany({
      data: [
        { userId, message: "new", createdAt: ago(1) },
        { userId, message: "open, 363 days", createdAt: ago(363) },
        { userId, message: "open, a year", createdAt: ago(365) },
        { userId, message: "resolved 88 days ago", createdAt: ago(100), resolvedAt: ago(88) },
        { userId, message: "resolved 90 days ago", createdAt: ago(100), resolvedAt: ago(90) },
        { userId, message: "resolved yesterday, sent a year ago", createdAt: ago(365), resolvedAt: ago(1) },
        { userId: deleted.id, message: "deleted account", createdAt: ago(1) },
      ],
    });
    expect(await pruneSupportRequests(now)).toBe(4);
    expect((await prisma.supportRequest.findMany({ orderBy: { createdAt: "desc" } })).map((r) => r.message)).toEqual(["new", "resolved 88 days ago", "open, 363 days"]);
  });
});
