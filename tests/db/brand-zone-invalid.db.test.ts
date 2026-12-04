import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/server/db/prisma";
import type { PermissionKey } from "@/server/auth/permissions.catalog";
import { campaignsForPlanning } from "@/server/catalog/campaigns";
import { postsWithMetrics } from "@/server/data/post-metrics-read";
import { salesSummary } from "@/server/data/sales-read";
import { taskViewer } from "@/server/tasks/access";
import { listTasks, todayTasks } from "@/server/tasks/list";

/**
 * A stored zone that canonicalZone refuses (saved before it was checked) reads as UTC in the JS and in the SQL alike
 * (resolveBrandZone, the zone passed to SQL as a value), instead of failing the query or being read by Postgres with
 * the sign reversed.
 */
let ws: string;
let offset: string;
let unknown: string;
let staff: string;
const STAFF: PermissionKey[] = ["brand.read", "tasks.read", "tasks.manage", "tasks.all"];
const scopeOf = (brandId: string) => ({ workspaceId: ws, brandId, userId: staff, perms: new Set(STAFF), clientReviewer: false });
// 03:00 UTC on 23 Nov: the 23rd in UTC (and in real UTC+05:30), the 22nd in Postgres' reading of '+05:30' (UTC−05:30).
const NOW = new Date("2026-11-23T03:00:00Z");

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-zone-invalid" } })).id;
  [offset, unknown] = (
    await Promise.all([
      prisma.brand.create({ data: { workspaceId: ws, slug: "offset", displayName: "Offset" } }),
      prisma.brand.create({ data: { workspaceId: ws, slug: "unknown", displayName: "Unknown" } }),
    ])
  ).map((b) => b.id);
  await prisma.brandProfile.createMany({
    data: [
      { workspaceId: ws, brandId: offset, timeZone: "+05:30" },
      { workspaceId: ws, brandId: unknown, timeZone: "Mars/Olympus" },
    ],
  });
  staff = (await prisma.user.create({ data: { email: "staff@zone-invalid.test" } })).id;
});

describe("an invalid stored zone", () => {
  it("an offset gives the UTC day in the task lists, not Postgres' sign-reversed one", async () => {
    const [today] = await prisma.task.createManyAndReturn({
      data: [{ workspaceId: ws, brandId: offset, title: "t", ownerId: staff, dueOn: new Date("2026-11-23T00:00:00Z") }],
      select: { id: true },
    });
    const s = scopeOf(offset);
    expect((await listTasks(s, taskViewer(s), { view: "due-today" }, NOW)).tasks.map((t) => t.id)).toEqual([today!.id]);
    expect((await listTasks(s, taskViewer(s), { view: "overdue" }, NOW)).tasks).toEqual([]);
    expect((await todayTasks(s, taskViewer(s), NOW)).mine.count).toBe(1);
  });

  it("an unknown name reads as UTC everywhere instead of failing the query", async () => {
    const s = scopeOf(unknown);
    const range = { from: "2026-11-01", to: "2026-11-23" };
    await expect(listTasks(s, taskViewer(s), { view: "due-today" }, NOW)).resolves.toMatchObject({ tasks: [] });
    await expect(todayTasks(s, taskViewer(s), NOW)).resolves.toBeDefined();
    await expect(postsWithMetrics(s, range, NOW)).resolves.toEqual([]);
    await expect(salesSummary(s, range)).resolves.toBeDefined();
    expect((await campaignsForPlanning(prisma, s, NOW, NOW)).timeZone).toBe("UTC");
  });
});
