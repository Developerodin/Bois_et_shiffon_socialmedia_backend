import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/server/db/prisma";
import type { PermissionKey } from "@/server/auth/permissions.catalog";
import { taskViewer } from "@/server/tasks/access";
import { listTasks, todayTasks } from "@/server/tasks/list";

/**
 * Today's "mine" around midnight in zones on both sides of UTC: it holds the tasks due on the brand's day or before, as
 * the due-today and overdue lists do, though its query runs before the zone is known.
 */
let ws: string;
let me: string;
const day = (s: string) => new Date(`${s}T00:00:00Z`);
const DAYS = ["2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23", "2026-11-24", "2026-11-25"];

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-today-zone" } })).id;
  me = (await prisma.user.create({ data: { email: "today-zone@test.dev" } })).id;
});

async function brand(id: string, timeZone: string | null, days: (string | null)[]) {
  await prisma.brand.create({ data: { id, workspaceId: ws, slug: id, displayName: id } });
  if (timeZone) await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: id, timeZone } });
  for (const [i, d] of days.entries()) await prisma.task.create({ data: { id: `${id}-${i}`, workspaceId: ws, brandId: id, title: d ?? "undated", ownerId: me, createdById: me, dueOn: d ? day(d) : null } });
  const perms = new Set<PermissionKey>(["brand.read", "tasks.read", "tasks.all"]);
  return { workspaceId: ws, brandId: id, userId: me, perms, clientReviewer: false };
}

describe("today around midnight", () => {
  it.each([
    ["Pacific/Kiritimati", "2026-11-23T09:59:00Z", "2026-11-23"],
    ["Pacific/Kiritimati", "2026-11-23T10:00:00Z", "2026-11-24"],
    ["Pacific/Pago_Pago", "2026-11-23T10:59:00Z", "2026-11-22"],
    ["Pacific/Pago_Pago", "2026-11-23T11:00:00Z", "2026-11-23"],
    ["Asia/Kolkata", "2026-11-23T18:29:00Z", "2026-11-23"],
    ["Asia/Kolkata", "2026-11-23T18:30:00Z", "2026-11-24"],
    ["America/New_York", "2026-11-23T04:59:00Z", "2026-11-22"],
    [null, "2026-11-23T23:59:59Z", "2026-11-23"],
    [null, "2026-11-24T00:00:00Z", "2026-11-24"],
    ["not/a-zone", "2026-11-23T23:59:59Z", "2026-11-23"],
  ])("%s at %s is %s", async (zone, at, today) => {
    const s = await brand(`z-${zone}-${at}`.replace(/\W/g, "-"), zone, [...DAYS, null]);
    const v = taskViewer(s);
    const now = new Date(at);
    const due = DAYS.filter((d) => d <= today);
    const { mine } = await todayTasks(s, v, now);
    expect(mine.count).toBe(due.length);
    expect(mine.tasks.map((t) => t.title)).toEqual(due.slice(0, 5));
    const lists = [...(await listTasks(s, v, { view: "overdue" }, now)).tasks, ...(await listTasks(s, v, { view: "due-today" }, now)).tasks];
    expect(lists.map((t) => t.title)).toEqual(due);
  });

  it("tasks due later never take the place of earlier ones in the first five", async () => {
    const s = await brand("z-many", "Pacific/Pago_Pago", [...Array(4).fill("2026-11-24"), ...Array(4).fill("2026-11-22"), ...Array(3).fill("2026-11-23")]);
    const { mine } = await todayTasks(s, taskViewer(s), new Date("2026-11-23T10:00:00Z")); // the 22nd there
    expect(mine.count).toBe(4);
    expect(mine.tasks.map((t) => t.title)).toEqual(Array(4).fill("2026-11-22"));
  });

  it("blocked and to-approve tasks don't look at the day", async () => {
    const s = await brand("z-other", "Pacific/Pago_Pago", []);
    const base = { workspaceId: ws, brandId: "z-other", createdById: me, dueOn: day("2027-01-01") };
    await prisma.task.create({ data: { ...base, title: "blocked", ownerId: me, blockedReason: "Waiting" } });
    await prisma.task.create({ data: { ...base, title: "review", reviewerId: me, status: "IN_REVIEW" } });
    const out = await todayTasks(s, taskViewer(s), new Date("2026-11-23T10:00:00Z"));
    expect(out).toMatchObject({ mine: { count: 0, tasks: [] }, approvals: { count: 1, tasks: [{ title: "review" }] }, blockers: { count: 1, tasks: [{ title: "blocked" }] } });
  });
});
