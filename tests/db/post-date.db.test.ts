import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
// A switch to make the queue fail on the next enqueue: Move's last write, so a failure halfway can be forced.
const queueFault = vi.hoisted(() => ({ fail: false }));
vi.mock("@/server/jobs/queue", async (orig) => {
  const real = await orig<typeof import("@/server/jobs/queue")>();
  return {
    ...real,
    enqueueJob: vi.fn(async (...args: Parameters<typeof real.enqueueJob>) => {
      if (queueFault.fail) throw new Error("queue down");
      return real.enqueueJob(...args);
    }),
  };
});

import type { ContentStatus } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { POST as act, GET as view } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { executePublication, packageHash, schedulePublication } from "@/server/services/publishing";
import { listNotifications } from "@/server/notifications/list";
import { dayBounds } from "@/server/services/post-date";

/**
 * A post's planned date through the real route against a real database: every status rule, Move's booking swap and
 * its races with the publish worker, history, the approver's notice, and that a date change never publishes.
 * Nothing reaches a platform: fetch is stubbed to fail loudly, and the worker only ever finds a cancelled attempt.
 */
let ws: string;
let brand: string;
let conn: string;
const users: Record<string, string> = {};
const DAY = 86_400_000;
const future = (days: number, hour = 10) => {
  const d = new Date(Date.now() + days * DAY);
  d.setUTCHours(hour, 0, 0, 0);
  return d;
};
const fetchSpy = vi.fn(async () => {
  throw new Error("no network in tests");
});

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchSpy);
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-post-date" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: brand, timeZone: "Europe/Paris", automations: { autoPublish: true } } });
  const roles: Record<string, string[]> = {
    editor: ["brand.read", "content.create"],
    publisher: ["brand.read", "publish.execute"],
    approver: ["brand.read", "tasks.read", "content.approve", "content.create", "publish.execute"],
    viewer: ["brand.read"],
  };
  for (const [slug, permissions] of Object.entries(roles)) {
    const role = await prisma.role.create({ data: { workspaceId: ws, slug, name: slug, permissions } });
    const u = await prisma.user.create({ data: { email: `${slug}@post-date.test`, name: slug === "editor" ? "Harsh" : slug } });
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId: role.id } });
    users[slug] = u.id;
  }
  conn = (await prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: brand, provider: "META", externalAccountId: "pg1", displayName: "Bois page", status: "ACTIVE", scopes: [], connectedByUserId: users.approver!, encryptedCredentials: "x", credentialKeyVersion: 1 },
  })).id;
});
beforeEach(() => {
  queueFault.fail = false;
  fetchSpy.mockClear();
});

const as = (slug: string) => (who.userId = users[slug]!);
const params = (id: string) => ({ params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: id }) });
let seq = 0;
const rid = () => `req-${Date.now()}-${++seq}`;
async function setDate(id: string, from: Date | null, to: Date | null | string, requestId = rid()) {
  const res = await act(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content/${id}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "set-date", from: from?.toISOString() ?? null, scheduledFor: to instanceof Date ? to.toISOString() : to, requestId, timeZone: "Asia/Kolkata" }),
  }), params(id));
  return { status: res.status, body: (await res.json()) as { scheduledFor?: string | null; dateChange?: { warnings: { code: string }[]; replayed: boolean; timeZone: string }; title?: string; date?: { mode: string; refusal: string | null; history: { op: string; from: string | null; to: string | null; by: string }[] } } };
}

async function post(status: ContentStatus, opts: { scheduledFor?: Date | null; approved?: boolean; title?: string } = {}) {
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: opts.title ?? `TEST ${status}`, channel: "FACEBOOK_POST", status, scheduledFor: opts.scheduledFor ?? null } });
  const version = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: users.editor!, body: { hook: "", caption: "Oak.", hashtags: [], photoKeys: [`${ws}/${brand}/oak.jpg`] } } });
  if (opts.approved) {
    await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: version.id, verdict: "APPROVED", userId: users.approver!, packageHash: packageHash(item, version) } });
  }
  return item.id;
}
/** An approved post booked through the real schedule path, far in the future. */
async function booked(at = future(400)) {
  const id = await post("APPROVED", { approved: true, scheduledFor: at });
  const a = await schedulePublication({ workspaceId: ws, brandId: brand, userId: users.approver!, itemId: id, version: 1, connectionId: conn, mediaKeys: [`${ws}/${brand}/oak.jpg`], runAt: at });
  return { id, attemptId: a.id, at };
}
const stored = async (id: string) => (await prisma.contentItem.findUniqueOrThrow({ where: { id }, select: { scheduledFor: true, status: true } }));
const bookings = (id: string) => prisma.publicationAttempt.findMany({ where: { contentItemId: id }, orderBy: { createdAt: "asc" } });
const jobOf = (attemptId: string) => prisma.job.findUnique({ where: { idempotencyKey: `publish:${attemptId}` } });

describe("set-date before a post is booked", () => {
  const FREE: ContentStatus[] = ["PLANNED", "BRIEF_READY", "DRAFT_REVIEW", "AWAITING_APPROVAL", "APPROVED", "BLOCKED"];
  it.each(FREE)("%s: set, change and clear, any number of times, with every change in history", async (status) => {
    as("editor");
    const id = await post(status, { approved: status === "APPROVED" });
    const a = future(30), b = future(31, 14);
    expect((await setDate(id, null, a)).status).toBe(200);
    expect((await stored(id)).scheduledFor).toEqual(a);
    expect((await setDate(id, a, b)).status).toBe(200);
    const cleared = await setDate(id, b, null);
    expect(cleared.status).toBe(200);
    expect(cleared.body.scheduledFor).toBeNull();
    expect((await setDate(id, null, a)).status).toBe(200);
    expect(await stored(id)).toEqual({ scheduledFor: a, status });
    const history = (await setDate(id, a, a)).body.date!.history; // same date: no new row
    expect(history.map((h) => h.op)).toEqual(["set", "clear", "set", "set"]);
    expect(history[1]).toMatchObject({ from: b.toISOString(), to: null, by: "Harsh" });
    expect(await prisma.auditEvent.count({ where: { entityId: id, action: { startsWith: "content.date." } } })).toBe(4);
  });

  it.each(["PUBLISHED", "REVIEWED", "REJECTED", "CANCELLED"] as ContentStatus[])("%s: the date is read-only", async (status) => {
    as("approver");
    const at = future(-3);
    const id = await post(status, { scheduledFor: at });
    const res = await setDate(id, at, future(40));
    expect(res.status).toBe(409);
    expect((await stored(id)).scheduledFor).toEqual(at);
    as("viewer");
    const state = (await (await view(new Request("http://x"), params(id))).json()) as { date: { mode: string; refusal: string } };
    expect(state.date).toMatchObject({ mode: "final", refusal: "This post's date is history: it can't change." });
  });

  it("stores UTC: a Paris wall time sent with its offset lands on the right instant; the brand's zone is used and kept", async () => {
    as("editor");
    const id = await post("DRAFT_REVIEW");
    const res = await setDate(id, null, "2031-03-10T10:00:00+01:00");
    expect(res.status).toBe(200);
    expect((await stored(id)).scheduledFor?.toISOString()).toBe("2031-03-10T09:00:00.000Z");
    expect(res.body.dateChange!.timeZone).toBe("Europe/Paris"); // the brand's, not the browser's Asia/Kolkata
    const row = await prisma.auditEvent.findFirstOrThrow({ where: { entityId: id, action: "content.date.set" } });
    expect(row.metadata).toMatchObject({ from: null, to: "2031-03-10T09:00:00.000Z", timeZone: "Europe/Paris" });
    expect(row.actorUserId).toBe(users.editor);
  });

  it("a brand without a zone judges and records dates in UTC (not the browser's), and the post view says it is unset", async () => {
    as("editor");
    await prisma.brandProfile.update({ where: { brandId: brand }, data: { timeZone: null } });
    try {
      const id = await post("DRAFT_REVIEW");
      const res = await setDate(id, null, new Date("2031-04-10T09:00:00Z"));
      expect(res.body.dateChange!.timeZone).toBe("UTC"); // not the browser's Asia/Kolkata
      const state = (await (await view(new Request("http://x"), params(id))).json()) as { date: { timeZone: string; timeZoneSet: boolean } };
      expect(state.date).toMatchObject({ timeZone: "UTC", timeZoneSet: false });
    } finally {
      await prisma.brandProfile.update({ where: { brandId: brand }, data: { timeZone: "Europe/Paris" } });
    }
    const id = await post("DRAFT_REVIEW");
    const state = (await (await view(new Request("http://x"), params(id))).json()) as { date: { timeZone: string; timeZoneSet: boolean } };
    expect(state.date).toMatchObject({ timeZone: "Europe/Paris", timeZoneSet: true });
  });

  it("warns, without refusing, when another post on the same channel is planned that day in the brand's zone", async () => {
    as("editor");
    // 23:30 Paris on 12 Mar 2031 is 22:30 UTC.
    await post("PLANNED", { scheduledFor: new Date("2031-03-12T22:30:00Z") });
    const id = await post("PLANNED");
    const same = await setDate(id, null, new Date("2031-03-12T05:00:00Z")); // 06:00 Paris, same day
    expect(same.status).toBe(200);
    expect(same.body.dateChange!.warnings).toEqual([{ code: "sameDayChannel", message: "Another Facebook post is already planned for this day." }]);
    // 00:30 Paris on the 13th is 23:30 UTC on the 12th: the next day in Paris, so no warning.
    const next = await setDate(id, new Date("2031-03-12T05:00:00Z"), new Date("2031-03-12T23:30:00Z"));
    expect(next.body.dateChange!.warnings).toEqual([]);
    expect(dayBounds(new Date("2031-03-30T12:00:00Z"), "Europe/Paris").map((d) => d.toISOString())).toEqual(["2031-03-29T23:00:00.000Z", "2031-03-30T22:00:00.000Z"]); // the DST day is 23 hours
  });

  it("a past date on an approved post with auto-publish on is allowed, warned, and publishes nothing", async () => {
    as("editor");
    const id = await post("APPROVED", { approved: true });
    const past = future(-2);
    const res = await setDate(id, null, past);
    expect(res.status).toBe(200);
    expect(res.body.dateChange!.warnings.map((w) => w.code)).toEqual(["pastDate"]);
    expect(await stored(id)).toEqual({ scheduledFor: past, status: "APPROVED" });
    expect(await prisma.publicationAttempt.count({ where: { contentItemId: id } })).toBe(0);
  });

  it("a date change keeps the approval: no decision added, the approval still valid, the status unchanged", async () => {
    as("editor");
    const id = await post("APPROVED", { approved: true });
    await setDate(id, null, future(50));
    expect(await prisma.approvalDecision.count({ where: { contentItemId: id } })).toBe(1);
    as("approver"); // the approver reads the summary line (an editor gets no account name)
    const state = (await (await view(new Request("http://x"), params(id))).json()) as { approvalValid: boolean; goesOut: unknown };
    expect(state.approvalValid).toBe(true);
    expect(state.goesOut).toEqual({ channel: "Facebook", account: "Bois page" }); // the approver's summary line
    expect((await stored(id)).status).toBe("APPROVED");
  });

  it("needs content.create: a viewer or a publisher who can't edit is refused", async () => {
    const id = await post("DRAFT_REVIEW");
    for (const slug of ["viewer", "publisher"]) {
      as(slug);
      expect((await setDate(id, null, future(20))).status).toBe(403);
    }
    as("publisher");
    const state = (await (await view(new Request("http://x"), params(id))).json()) as { date: { mode: string; refusal: string } };
    expect(state.date).toMatchObject({ mode: "free", refusal: "Only people who edit posts can change the date." });
    expect((await stored(id)).scheduledFor).toBeNull();
  });

  it("refuses a stale view (409) and a malformed request (400)", async () => {
    as("editor");
    const id = await post("PLANNED");
    await setDate(id, null, future(10));
    const stale = await setDate(id, null, future(11)); // the person still saw no date
    expect(stale.status).toBe(409);
    expect((await stored(id)).scheduledFor).toEqual(future(10));
    expect((await setDate(id, future(10), "next tuesday")).status).toBe(400);
  });

  it("a retry with the same requestId changes nothing more and notifies once", async () => {
    as("editor");
    const id = await post("APPROVED", { approved: true });
    const r = "req-repeat-1";
    const first = await setDate(id, null, future(60), r);
    const again = await setDate(id, null, future(60), r);
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(again.body.dateChange!.replayed).toBe(true);
    expect(await prisma.auditEvent.count({ where: { entityId: id, action: { startsWith: "content.date." } } })).toBe(1);
    expect(await prisma.notification.count({ where: { kind: "POST_DATE", data: { path: ["itemId"], equals: id } } })).toBe(1);
  });

  it("the same requestId with a different date is refused, not replayed", async () => {
    as("editor");
    const id = await post("PLANNED");
    const r = "req-repeat-2";
    expect((await setDate(id, null, future(62), r)).status).toBe(200);
    expect((await setDate(id, null, future(63), r)).status).toBe(409);
    expect(await stored(id)).toMatchObject({ scheduledFor: future(62) });
  });

  it("two changes from the same view at once: exactly one wins", async () => {
    as("editor");
    const id = await post("PLANNED");
    const results = await Promise.all([setDate(id, null, future(70)), setDate(id, null, future(71))]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await prisma.auditEvent.count({ where: { entityId: id, action: { startsWith: "content.date." } } })).toBe(1);
  });

  it("never queues anything: no job, no agent run, no publication attempt", async () => {
    as("editor");
    const [jobs, runs, attempts] = await Promise.all([prisma.job.count(), prisma.agentRun.count(), prisma.publicationAttempt.count()]);
    const id = await post("AWAITING_APPROVAL");
    await setDate(id, null, future(80));
    await setDate(id, future(80), future(-1));
    await setDate(id, future(-1), null);
    expect(await Promise.all([prisma.job.count(), prisma.agentRun.count(), prisma.publicationAttempt.count()])).toEqual([jobs, runs, attempts]);
  });
});

describe("the approver's notice", () => {
  it("someone else changing an approved post's date notifies the approver, who sees Open post in the bell", async () => {
    as("editor");
    await prisma.notification.deleteMany({ where: { userId: users.approver } }); // earlier tests' notices would group with it
    const id = await post("APPROVED", { approved: true, title: "TEST notice" });
    // An older notice of another kind still lists beside it (backwards compatible).
    const task = await prisma.task.create({ data: { workspaceId: ws, brandId: brand, title: "Old task", ownerId: users.approver!, createdById: users.editor! } });
    await prisma.notification.create({ data: { userId: users.approver!, workspaceId: ws, brandId: brand, kind: "TASK_ASSIGNED", taskId: task.id, actorId: users.editor!, dedupeKey: `old:${task.id}` } });
    const at = new Date("2031-12-09T09:00:00Z");
    await setDate(id, null, at);
    const page = await listNotifications(users.approver!, ws);
    const notice = page.notifications.find((n) => n.kind === "POST_DATE");
    expect(notice).toMatchObject({
      brandId: brand, actor: { id: users.editor, name: "Harsh" }, category: "activity",
      postDate: { itemId: id, title: "TEST notice", op: "set", from: null, to: at.toISOString(), timeZone: "Europe/Paris" },
      action: { label: "Open post", href: `/calendar?post=${id}` },
    });
    expect(page.notifications.find((n) => n.kind === "TASK_ASSIGNED")).toMatchObject({ taskId: task.id, action: { label: "Open task" } });
    // A second unread one groups with it: the row then opens the calendar.
    const other = await post("APPROVED", { approved: true });
    await setDate(other, null, at);
    const grouped = (await listNotifications(users.approver!, ws)).notifications.find((n) => n.kind === "POST_DATE");
    expect(grouped).toMatchObject({ count: 2, action: { label: "Open calendar", href: "/calendar" } });
  });

  it("no notice when the approver changes it themselves, nor for a post that isn't approved", async () => {
    as("approver");
    const mine = await post("APPROVED", { approved: true });
    await setDate(mine, null, future(90));
    as("editor");
    const draft = await post("DRAFT_REVIEW");
    await setDate(draft, null, future(90));
    expect(await prisma.notification.count({ where: { kind: "POST_DATE", data: { path: ["itemId"], equals: mine } } })).toBe(0);
    expect(await prisma.notification.count({ where: { kind: "POST_DATE", data: { path: ["itemId"], equals: draft } } })).toBe(0);
  });
});

describe("Move (a scheduled post)", () => {
  it("swaps the booking in one go: old attempt cancelled and its job retired, one new booking at the new time", async () => {
    const { id, attemptId, at } = await booked();
    as("publisher");
    const to = future(401, 14);
    const res = await setDate(id, at, to);
    expect(res.status).toBe(200);
    const all = await bookings(id);
    expect(all.map((a) => a.status)).toEqual(["CANCELLED", "SCHEDULED"]);
    expect(all[1]!.runAt).toEqual(to);
    expect(all[1]!.packageHash).toBe(all[0]!.packageHash);
    expect((await jobOf(attemptId))?.status).toBe("COMPLETED");
    expect(await jobOf(all[1]!.id)).toMatchObject({ status: "PENDING", runAt: to });
    expect(await stored(id)).toEqual({ scheduledFor: to, status: "SCHEDULED" });
    expect(await prisma.approvalDecision.count({ where: { contentItemId: id } })).toBe(1);
    expect(res.body.date!.history[0]).toMatchObject({ op: "move", from: at.toISOString(), to: to.toISOString() });
    // The approver hears: "moved this approved post from … to …".
    expect(await prisma.notification.count({ where: { userId: users.approver, kind: "POST_DATE", data: { path: ["itemId"], equals: id } } })).toBe(1);
  });

  it("refuses to move a booking whose account was disconnected meanwhile; the booking stands", async () => {
    const { id, attemptId, at } = await booked(future(402));
    as("publisher");
    await prisma.integrationConnection.update({ where: { id: conn }, data: { status: "ERROR" } });
    try {
      const res = await setDate(id, at, future(403, 14));
      expect(res.status).toBe(409);
      expect((await bookings(id)).map((a) => [a.id, a.status])).toEqual([[attemptId, "SCHEDULED"]]);
      expect(await stored(id)).toMatchObject({ scheduledFor: at });
    } finally {
      await prisma.integrationConnection.update({ where: { id: conn }, data: { status: "ACTIVE" } });
    }
  });

  it("refuses a time in the past and clearing; the booking stands", async () => {
    const { id, attemptId, at } = await booked();
    as("publisher");
    const past = await setDate(id, at, future(-1));
    expect(past.status).toBe(400);
    expect((await setDate(id, at, null)).status).toBe(400);
    expect((await bookings(id)).map((a) => a.status)).toEqual(["SCHEDULED"]);
    expect((await jobOf(attemptId))?.status).toBe("PENDING");
  });

  it("needs publish.execute: an editor who can't schedule is refused", async () => {
    const { id, at } = await booked();
    as("editor");
    expect((await setDate(id, at, future(402))).status).toBe(403);
    const state = (await (await view(new Request("http://x"), params(id))).json()) as { date: { mode: string; refusal: string } };
    expect(state.date).toMatchObject({ mode: "move", refusal: "Only people who schedule posts can move a scheduled post." });
  });

  it("a failure halfway (the queue down) rolls back: the old booking, its job and the date are untouched", async () => {
    const { id, attemptId, at } = await booked();
    as("publisher");
    queueFault.fail = true;
    expect((await setDate(id, at, future(403))).status).toBe(500);
    queueFault.fail = false;
    const all = await bookings(id);
    expect(all.map((a) => [a.id, a.status])).toEqual([[attemptId, "SCHEDULED"]]);
    expect(await jobOf(attemptId)).toMatchObject({ status: "PENDING", runAt: at });
    expect(await stored(id)).toEqual({ scheduledFor: at, status: "SCHEDULED" });
    expect(await prisma.auditEvent.count({ where: { entityId: id, action: "content.date.move" } })).toBe(0);
  });

  it("Move wins, then the worker picks up the old job: its claim fails and nothing is published", async () => {
    const { id, attemptId, at } = await booked();
    as("publisher");
    expect((await setDate(id, at, future(404))).status).toBe(200);
    await executePublication({ attemptId });
    expect(fetchSpy).not.toHaveBeenCalled();
    const all = await bookings(id);
    expect(all.map((a) => a.status)).toEqual(["CANCELLED", "SCHEDULED"]);
    expect(await prisma.publicationAttempt.count({ where: { contentItemId: id, status: { in: ["PUBLISHING", "PUBLISHED"] } } })).toBe(0);
  });

  it("the worker's claim wins (the same compare-and-set executePublication makes), then Move is refused: no second booking", async () => {
    const { id, attemptId, at } = await booked();
    // executePublication's claim, verbatim: SCHEDULED → PUBLISHING on the attempt id.
    expect((await prisma.publicationAttempt.updateMany({ where: { id: attemptId, status: "SCHEDULED" }, data: { status: "PUBLISHING" } })).count).toBe(1);
    as("publisher");
    const res = await setDate(id, at, future(405));
    expect(res.status).toBe(409);
    expect((res.body as { title?: string }).title).toBe("This post is being published right now. It can't be moved.");
    expect((await bookings(id)).map((a) => a.status)).toEqual(["PUBLISHING"]);
    expect((await stored(id)).scheduledFor).toEqual(at);
  });

  it("Move and the worker's claim at the same instant: exactly one wins, never two bookings", async () => {
    for (let i = 0; i < 5; i++) {
      const { id, attemptId, at } = await booked(future(410 + i));
      as("publisher");
      const [claim, move] = await Promise.all([
        prisma.publicationAttempt.updateMany({ where: { id: attemptId, status: "SCHEDULED" }, data: { status: "PUBLISHING" } }),
        setDate(id, at, future(420 + i)),
      ]);
      expect(claim.count + (move.status === 200 ? 1 : 0)).toBe(1);
      const statuses = (await bookings(id)).map((a) => a.status);
      expect(statuses.filter((s) => s === "SCHEDULED" || s === "PUBLISHING")).toHaveLength(1);
    }
  });

  it("refuses while the outcome is unknown (PENDING_VERIFY) or a story is part posted (PARTIAL)", async () => {
    for (const status of ["PENDING_VERIFY", "PARTIAL"] as const) {
      const { id, attemptId, at } = await booked();
      await prisma.publicationAttempt.update({ where: { id: attemptId }, data: { status } });
      as("publisher");
      const res = await setDate(id, at, future(430));
      expect(res.status).toBe(409);
      expect((await bookings(id)).map((a) => a.status)).toEqual([status]);
    }
  });

  it("two Moves from the same view at once: exactly one wins, one booking left", async () => {
    const { id, at } = await booked();
    as("publisher");
    const results = await Promise.all([setDate(id, at, future(440)), setDate(id, at, future(441))]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await bookings(id)).filter((a) => a.status === "SCHEDULED")).toHaveLength(1);
  });

  it("the database refuses a second SCHEDULED attempt for one post", async () => {
    const { id, attemptId } = await booked();
    const a = await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: attemptId } });
    await expect(prisma.publicationAttempt.create({
      data: { workspaceId: ws, brandId: brand, contentItemId: id, contentVersionId: a.contentVersionId, packageHash: a.packageHash, connectionId: conn, provider: "META", target: {}, runAt: future(500), createdByUserId: users.approver! },
    })).rejects.toThrow();
  });
});
