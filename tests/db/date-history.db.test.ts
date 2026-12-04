import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/agents/engine", async (orig) => ({ ...(await orig<object>()), startAgentRun: vi.fn(async () => ({ id: "run" })) }));

import type { ContentChannel, ContentStatus } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { POST as act, GET as view } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { createWrittenPost, lock, packageHash, schedulePublication } from "@/server/services/publishing";
import { registerManualPost } from "@/server/services/manual-post";
import { setByHand } from "@/server/stories/by-hand";
import { listNotifications } from "@/server/notifications/list";

/**
 * PR-6: every writer of a post's planned date leaves a row in its date history (with its source), the approver hears of
 * a future date someone else chose but not of Publish now or "I posted it", and an approval records the date it was
 * given for and is refused (409) when the date changed since the approver saw it, unless overridden by someone who may.
 * Nothing reaches a platform: fetch is stubbed to fail loudly and the runner is off.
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
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-date-history" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: brand, timeZone: "Asia/Kolkata" } });
  const roles: Record<string, string[]> = {
    editor: ["brand.read", "content.create"],
    publisher: ["brand.read", "publish.execute"],
    approver: ["brand.read", "tasks.read", "content.approve", "content.create", "publish.execute"],
    lead: ["brand.read", "tasks.read", "content.approve", "content.approveDateChange"],
  };
  for (const [slug, permissions] of Object.entries(roles)) {
    const role = await prisma.role.create({ data: { workspaceId: ws, slug, name: slug, permissions } });
    const u = await prisma.user.create({ data: { email: `${slug}@date-history.test`, name: slug === "editor" ? "Harsh" : slug } });
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId: role.id } });
    users[slug] = u.id;
  }
  conn = (await prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: brand, provider: "META", externalAccountId: "pg1", displayName: "Page", status: "ACTIVE", scopes: [], connectedByUserId: users.approver!, encryptedCredentials: "x", credentialKeyVersion: 1 },
  })).id;
});
beforeEach(() => {
  fetchSpy.mockClear();
});

const as = (slug: string) => (who.userId = users[slug]!);
const params = (id: string) => ({ params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: id }) });
async function send(id: string, body: object) {
  const res = await act(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content/${id}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }), params(id));
  return { status: res.status, body: (await res.json()) as { code?: string; title?: string; scheduledFor?: string; seenScheduledFor?: string; changedBy?: string; changedAt?: string } };
}
type History = { op: string; from: string | null; to: string | null; by: string; source?: string }[];
async function state(id: string) {
  const res = await view(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content/${id}`), params(id));
  return (await res.json()) as { date: { history: History }; decisions: { verdict: string; scheduledFor: string | null }[] };
}
const scope = (slug: string) => ({ workspaceId: ws, brandId: brand, userId: users[slug]! });
const oak = () => `${ws}/${brand}/oak.jpg`;

/** A TEST post with v1 by the editor and a passing check; `approved`: approved by the approver. */
async function post(status: ContentStatus, opts: { scheduledFor?: Date | null; approved?: boolean; channel?: ContentChannel } = {}) {
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: `TEST ${status}`, channel: opts.channel ?? "FACEBOOK_POST", status, scheduledFor: opts.scheduledFor ?? null } });
  const version = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: users.editor!, body: { hook: "", caption: "Oak.", hashtags: [], photoKeys: [oak()] } } });
  await prisma.qualityCheck.create({ data: { contentVersionId: version.id, overall: "PASS", results: [] } });
  if (opts.approved) {
    await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: version.id, verdict: "APPROVED", userId: users.approver!, packageHash: packageHash(item, version) } });
  }
  return item.id;
}
const dateRows = (id: string) => prisma.auditEvent.findMany({ where: { entityId: id, action: { startsWith: "content.date." } }, orderBy: { createdAt: "asc" } });
const notices = (id: string) => prisma.notification.findMany({ where: { kind: "POST_DATE", data: { path: ["itemId"], equals: id } } });

describe("every date writer is in the history", () => {
  it("scheduling for later: a set row with source schedule, and the approver is told when someone else chose the time", async () => {
    as("publisher");
    const at = future(30);
    const id = await post("APPROVED", { approved: true, scheduledFor: future(20) });
    await schedulePublication({ ...scope("publisher"), itemId: id, version: 1, connectionId: conn, mediaKeys: [oak()], runAt: at });
    const rows = await dateRows(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.action).toBe("content.date.set");
    expect(rows[0]!.actorUserId).toBe(users.publisher);
    expect(rows[0]!.metadata).toMatchObject({ to: at.toISOString(), source: "schedule", timeZone: "Asia/Kolkata", status: "APPROVED" });
    const n = await notices(id);
    expect(n).toHaveLength(1);
    expect(n[0]!.userId).toBe(users.approver);
    // The bell lists it, source and all.
    expect((await listNotifications(users.approver!, ws)).notifications.some((x) => x.kind === "POST_DATE")).toBe(true);
    expect((await state(id)).date.history[0]).toMatchObject({ op: "set", to: at.toISOString(), source: "schedule", by: "publisher" });
  });

  it("scheduling at the planned date already set writes no row; the approver scheduling it hears nothing", async () => {
    const at = future(30);
    const same = await post("APPROVED", { approved: true, scheduledFor: at });
    await schedulePublication({ ...scope("publisher"), itemId: same, version: 1, connectionId: conn, mediaKeys: [oak()], runAt: at });
    expect(await dateRows(same)).toHaveLength(0);
    const own = await post("APPROVED", { approved: true });
    await schedulePublication({ ...scope("approver"), itemId: own, version: 1, connectionId: conn, mediaKeys: [oak()], runAt: at });
    expect(await dateRows(own)).toHaveLength(1);
    expect(await notices(own)).toHaveLength(0);
  });

  it("scheduling within the planned date's minute keeps the planned date (one with seconds): no row, no notice", async () => {
    const planned = new Date(future(30).getTime() + 30_000);
    const id = await post("APPROVED", { approved: true, scheduledFor: planned });
    const picked = new Date(planned.getTime() - 30_000);
    await schedulePublication({ ...scope("publisher"), itemId: id, version: 1, connectionId: conn, mediaKeys: [oak()], runAt: picked });
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id } })).scheduledFor).toEqual(planned);
    expect((await prisma.publicationAttempt.findFirstOrThrow({ where: { contentItemId: id } })).runAt).toEqual(planned);
    expect(await dateRows(id)).toHaveLength(0);
    expect(await notices(id)).toHaveLength(0);
  });

  it("Publish now: a row with source publishNow and no notice", async () => {
    const id = await post("APPROVED", { approved: true, scheduledFor: future(20) });
    await schedulePublication({ ...scope("publisher"), itemId: id, version: 1, connectionId: conn, mediaKeys: [oak()] });
    expect((await dateRows(id)).map((r) => (r.metadata as { source?: string }).source)).toEqual(["publishNow"]);
    expect(await notices(id)).toHaveLength(0);
  });

  it("I posted it: a row with source manualPost dated when it went out, and no notice", async () => {
    const id = await post("APPROVED", { approved: true, scheduledFor: future(5) });
    await registerManualPost(scope("publisher"), id, undefined);
    const rows = await dateRows(id);
    expect(rows.map((r) => (r.metadata as { source?: string }).source)).toEqual(["manualPost"]);
    expect(Math.abs(new Date((rows[0]!.metadata as { to: string }).to).getTime() - Date.now())).toBeLessThan(60_000);
    expect(await notices(id)).toHaveLength(0);
  });

  it("a story's Post by hand: a row with source byHand, the approver told of a future time; turning it off writes none", async () => {
    const id = await post("APPROVED", { approved: true, channel: "INSTAGRAM_STORY" });
    const at = future(3);
    await setByHand(scope("publisher"), id, at);
    await setByHand(scope("publisher"), id, null);
    const rows = await dateRows(id);
    expect(rows.map((r) => [r.action, (r.metadata as { source?: string }).source])).toEqual([["content.date.set", "byHand"]]);
    expect(await notices(id)).toHaveLength(1);
  });

  it("a post created with a date starts its history with source create, and no notice", async () => {
    const at = future(10);
    const { item } = await createWrittenPost({ ...scope("editor"), channel: "FACEBOOK_POST", text: "Oak, written.", photoKeys: [], scheduledFor: at });
    const rows = await dateRows(item.id);
    expect(rows.map((r) => [r.action, (r.metadata as { source?: string; from: string | null; to: string }).source, (r.metadata as { from: string | null }).from])).toEqual([["content.date.set", "create", null]]);
    expect(await notices(item.id)).toHaveLength(0);
    // Without a date: no row.
    const { item: undated } = await createWrittenPost({ ...scope("editor"), channel: "FACEBOOK_POST", text: "Oak, undated." , photoKeys: [] });
    expect(await dateRows(undated.id)).toHaveLength(0);
  });

  it("the date field's rows (set-date) still carry no source", async () => {
    as("editor");
    const id = await post("DRAFT_REVIEW");
    const res = await send(id, { action: "set-date", from: null, scheduledFor: future(4).toISOString(), requestId: `req-${Date.now()}-a` });
    expect(res.status).toBe(200);
    const rows = await dateRows(id);
    expect(rows).toHaveLength(1);
    expect((rows[0]!.metadata as { source?: string }).source).toBeUndefined();
    expect((await state(id)).date.history[0]!.source).toBeUndefined();
  });
});

describe("the date on the approval", () => {
  const decide = (id: string, extra: object = {}) => send(id, { action: "decide", version: 1, verdict: "APPROVED", noAutoPublish: true, ...extra });

  it("an approval stores the post's date, in the decision and its audit row, and the history lists it", async () => {
    as("approver");
    const at = future(12);
    const id = await post("AWAITING_APPROVAL", { scheduledFor: at });
    expect((await decide(id, { seenScheduledFor: at.toISOString() })).status).toBe(200);
    const d = await prisma.approvalDecision.findFirstOrThrow({ where: { contentItemId: id } });
    expect(d.scheduledFor).toEqual(at);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { entityId: id, action: "content.approved" } });
    expect(audit.metadata).toMatchObject({ scheduledFor: at.toISOString() });
    expect((await state(id)).decisions[0]).toMatchObject({ verdict: "APPROVED", scheduledFor: at.toISOString() });
  });

  it("an undated post approved as seen undated stores no date", async () => {
    as("approver");
    const id = await post("AWAITING_APPROVAL");
    expect((await decide(id, { seenScheduledFor: null })).status).toBe(200);
    expect((await prisma.approvalDecision.findFirstOrThrow({ where: { contentItemId: id } })).scheduledFor).toBeNull();
  });

  it("a date changed since it was shown: 409 approval.dateChanged naming the change, and nothing is written", async () => {
    const seen = future(12);
    const id = await post("AWAITING_APPROVAL", { scheduledFor: seen });
    as("editor");
    const moved = future(14);
    expect((await send(id, { action: "set-date", from: seen.toISOString(), scheduledFor: moved.toISOString(), requestId: `req-${Date.now()}-b` })).status).toBe(200);
    as("approver");
    const res = await decide(id, { seenScheduledFor: seen.toISOString() });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "approval.dateChanged", seenScheduledFor: seen.toISOString(), scheduledFor: moved.toISOString(), changedBy: "Harsh" });
    expect(res.body.changedAt).toEqual(expect.any(String));
    expect(await prisma.approvalDecision.count({ where: { contentItemId: id } })).toBe(0);
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id } })).status).toBe("AWAITING_APPROVAL");
    // Seen undated, now dated: refused too.
    const dated = await post("AWAITING_APPROVAL", { scheduledFor: seen });
    expect((await decide(dated, { seenScheduledFor: null })).body.code).toBe("approval.dateChanged");
  });

  it("Override needs content.approveDateChange; with it the approval goes through, records the date it was given for and the override", async () => {
    const seen = future(12);
    const now = future(15);
    const id = await post("AWAITING_APPROVAL", { scheduledFor: now });
    const override = { seenScheduledFor: seen.toISOString(), dateOverride: true, overrideScheduledFor: now.toISOString() };
    as("approver");
    expect((await decide(id, override)).status).toBe(403);
    expect(await prisma.approvalDecision.count({ where: { contentItemId: id } })).toBe(0);
    as("lead");
    expect((await decide(id, override)).status).toBe(200);
    expect((await prisma.approvalDecision.findFirstOrThrow({ where: { contentItemId: id } })).scheduledFor).toEqual(now);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { entityId: id, action: "content.approved" } });
    expect(audit.metadata).toMatchObject({ scheduledFor: now.toISOString(), dateOverride: true, seenScheduledFor: seen.toISOString() });
  });

  it("Override approves the date the refusal showed: moved again since, 409 again naming the newer date; without that date, 400", async () => {
    const seen = future(12);
    const shown = future(15);
    const later = future(16);
    const id = await post("AWAITING_APPROVAL", { scheduledFor: later });
    as("lead");
    const res = await decide(id, { seenScheduledFor: seen.toISOString(), dateOverride: true, overrideScheduledFor: shown.toISOString() });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "approval.dateChanged", seenScheduledFor: shown.toISOString(), scheduledFor: later.toISOString() });
    expect((await decide(id, { seenScheduledFor: seen.toISOString(), dateOverride: true })).status).toBe(400);
    expect(await prisma.approvalDecision.count({ where: { contentItemId: id } })).toBe(0);
  });

  it("an approval without the seen date is refused (409 approval.dateUnknown) and writes nothing; a send-back or rejection needs none", async () => {
    as("approver");
    const id = await post("AWAITING_APPROVAL", { scheduledFor: future(9) });
    const res = await decide(id);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "approval.dateUnknown", title: "This post's date may have changed. Reload the post before approving." });
    expect(await prisma.approvalDecision.count({ where: { contentItemId: id } })).toBe(0);
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id } })).status).toBe("AWAITING_APPROVAL");
    // An undated post too: missing is not "seen undated".
    const undated = await post("AWAITING_APPROVAL");
    expect((await decide(undated)).body.code).toBe("approval.dateUnknown");
    const back = await post("AWAITING_APPROVAL", { scheduledFor: future(9) });
    expect((await send(back, { action: "decide", version: 1, verdict: "CHANGES_REQUESTED", note: "Shorter." })).status).toBe(200);
    const rejected = await post("AWAITING_APPROVAL", { scheduledFor: future(9) });
    const res2 = await send(rejected, { action: "decide", version: 1, verdict: "REJECTED", note: "No.", seenScheduledFor: future(2).toISOString() });
    expect(res2.status).toBe(200);
    expect((await send(rejected, { action: "decide", version: 1, verdict: "REJECTED", note: "No.", dateOverride: true })).status).toBe(400);
  });

  it("a date change that holds the post's lock first is seen by an approval waiting on it: refused, not approved over the new date", async () => {
    const seen = future(12);
    const moved = future(13);
    const id = await post("AWAITING_APPROVAL", { scheduledFor: seen });
    as("approver");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const held = new Promise<void>((r) => (locked = r));
    // Another session changes the date inside a transaction that holds the post's lock (as every date writer does).
    const change = prisma.$transaction(async (tx) => {
      await lock(tx, id);
      await tx.contentItem.update({ where: { id }, data: { scheduledFor: moved } });
      locked();
      await gate;
    }, { timeout: 20_000 });
    await held;
    let settled = false;
    const approving = decide(id, { seenScheduledFor: seen.toISOString() }).finally(() => (settled = true));
    await new Promise((r) => setTimeout(r, 400));
    // Still waiting on the lock: nothing compared or written yet.
    expect(settled).toBe(false);
    release();
    await change;
    const res = await approving;
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "approval.dateChanged", seenScheduledFor: seen.toISOString(), scheduledFor: moved.toISOString() });
    expect(await prisma.approvalDecision.count({ where: { contentItemId: id } })).toBe(0);
    // With the date the refusal showed, it approves.
    expect((await decide(id, { seenScheduledFor: moved.toISOString() })).status).toBe(200);
  });

  it("a date-only change keeps the approval: no version, no decision, no Quality run", async () => {
    const at = future(12);
    const id = await post("APPROVED", { approved: true, scheduledFor: at });
    as("editor");
    expect((await send(id, { action: "set-date", from: at.toISOString(), scheduledFor: future(13).toISOString(), requestId: `req-${Date.now()}-c` })).status).toBe(200);
    expect(await prisma.contentVersion.count({ where: { contentItemId: id } })).toBe(1);
    expect(await prisma.approvalDecision.count({ where: { contentItemId: id } })).toBe(1);
    expect(await prisma.agentRun.count({ where: { brandId: brand } })).toBe(0);
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id } })).status).toBe("APPROVED");
  });
});
