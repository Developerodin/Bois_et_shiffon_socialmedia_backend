import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
// The list signs photo URLs; signing needs storage keys a test run may not have.
vi.mock("@/server/storage/media", async (orig) => ({ ...(await orig<object>()), signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`) }));

import type { ContentChannel, ContentStatus } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { POST as act, GET as view } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { GET as list } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { packageHash, schedulePublication } from "@/server/services/publishing";

/**
 * Approval pinned to the draft that was shown (decide's optional packageHash, the list's latest.packageHash), every
 * decision naming its version, and cancelling a booking in one locked transaction, through the real routes against a
 * real database. Nothing reaches a platform: fetch is stubbed to fail loudly.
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
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-approval-pinned" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  const roles: Record<string, string[]> = {
    editor: ["brand.read", "content.create"],
    approver: ["brand.read", "tasks.read", "content.approve", "content.create", "publish.execute"],
  };
  for (const [slug, permissions] of Object.entries(roles)) {
    const role = await prisma.role.create({ data: { workspaceId: ws, slug, name: slug, permissions } });
    const u = await prisma.user.create({ data: { email: `${slug}@approval-pinned.test`, name: slug } });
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
afterEach(async () => {
  await prisma.$executeRaw`DROP TRIGGER IF EXISTS test_fault ON "ContentItem"`;
  await prisma.$executeRaw`DROP TRIGGER IF EXISTS test_fault ON "AuditEvent"`;
  await prisma.$executeRaw`DROP FUNCTION IF EXISTS test_fault()`;
});

const as = (slug: string) => (who.userId = users[slug]!);
const params = (id: string) => ({ params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: id }) });
async function send(id: string, body: object) {
  const res = await act(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content/${id}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }), params(id));
  return { status: res.status, body: (await res.json()) as { title?: string; code?: string } };
}
const decideAs = (id: string, version: number, extra: object = {}) => send(id, { action: "decide", version, verdict: "APPROVED", seenScheduledFor: null, ...extra });

/** A TEST post with v1 by the editor and a passing check; `approved`: an approval of v1 too. */
async function post(status: ContentStatus, opts: { approved?: boolean; channel?: ContentChannel; title?: string } = {}) {
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: opts.title ?? `TEST ${status}`, channel: opts.channel ?? "FACEBOOK_POST", status } });
  const version = await addVersion(item.id, 1);
  if (opts.approved) {
    await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: version.id, verdict: "APPROVED", userId: users.approver!, packageHash: packageHash(item, version) } });
  }
  return { item, version };
}
async function addVersion(itemId: string, n: number, caption = `Oak v${n}.`) {
  const version = await prisma.contentVersion.create({ data: { contentItemId: itemId, version: n, createdBy: users.editor!, body: { hook: "", caption, hashtags: [], photoKeys: [`${ws}/${brand}/oak.jpg`] } } });
  await prisma.qualityCheck.create({ data: { contentVersionId: version.id, overall: "PASS", results: [] } });
  return version;
}
/** An approved post booked through the real schedule path, far in the future. */
async function booked(at = future(400), title?: string) {
  const { item } = await post("APPROVED", { approved: true, title });
  const a = await schedulePublication({ workspaceId: ws, brandId: brand, userId: users.approver!, itemId: item.id, version: 1, connectionId: conn, mediaKeys: [`${ws}/${brand}/oak.jpg`], runAt: at });
  return { id: item.id, attemptId: a.id, at };
}
const status = async (id: string) => (await prisma.contentItem.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;
const bookings = (id: string) => prisma.publicationAttempt.findMany({ where: { contentItemId: id }, orderBy: { createdAt: "asc" } });

describe("decide pinned to the draft shown", () => {
  it("the content list returns latest.packageHash, the stored draft's", async () => {
    const { item, version } = await post("AWAITING_APPROVAL");
    as("approver");
    const res = await list(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content?id=${item.id}`), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
    const body = (await res.json()) as { items: { latest: { packageHash: string } }[] };
    expect(body.items[0]!.latest.packageHash).toBe(packageHash(item, version));
  });

  it("a stale packageHash gets a 409 approval.stale and writes nothing", async () => {
    const { item, version } = await post("AWAITING_APPROVAL");
    const shown = packageHash(item, version);
    // v2 arrives (and passes Quality) while the approver still has v1 open.
    await addVersion(item.id, 2);
    as("approver");
    for (const version of [1, 2]) {
      const res = await decideAs(item.id, version, { packageHash: shown });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("approval.stale");
    }
    // Every verdict is pinned, not only approval.
    const back = await send(item.id, { action: "decide", version: 2, verdict: "REJECTED", note: "No", packageHash: shown });
    expect(back.body.code).toBe("approval.stale");
    expect(await prisma.approvalDecision.count({ where: { contentItemId: item.id } })).toBe(0);
    expect(await status(item.id)).toBe("AWAITING_APPROVAL");
  });

  it("the hash of the draft shown approves it", async () => {
    const { item, version } = await post("AWAITING_APPROVAL");
    as("approver");
    expect((await decideAs(item.id, 1, { packageHash: packageHash(item, version), noAutoPublish: true })).status).toBe(200);
    expect(await status(item.id)).toBe("APPROVED");
  });

  it("no packageHash (the phone) still approves, pinned by the version number alone", async () => {
    const { item } = await post("AWAITING_APPROVAL");
    as("approver");
    expect((await decideAs(item.id, 1, { noAutoPublish: true })).status).toBe(200);
    expect(await status(item.id)).toBe("APPROVED");
    // And an old number without a hash is refused as before.
    const { item: other } = await post("AWAITING_APPROVAL");
    await addVersion(other.id, 2);
    const res = await decideAs(other.id, 1);
    expect(res.status).toBe(409);
    expect(res.body.code).toBeUndefined();
  });

  it("every decision in the history names its version, not only one on the latest", async () => {
    const { item } = await post("AWAITING_APPROVAL");
    as("approver");
    expect((await send(item.id, { action: "decide", version: 1, verdict: "REJECTED", note: "Shorter" })).status).toBe(200);
    await addVersion(item.id, 2);
    await prisma.contentItem.update({ where: { id: item.id }, data: { status: "AWAITING_APPROVAL" } });
    expect((await decideAs(item.id, 2, { noAutoPublish: true })).status).toBe(200);
    await addVersion(item.id, 3);
    const state = (await (await view(new Request("http://x"), params(item.id))).json()) as { decisions: { verdict: string; version: number | null }[]; latestVersion: number; latestPackageHash: string };
    expect(state.decisions.map((d) => [d.verdict, d.version])).toEqual([["APPROVED", 2], ["REJECTED", 1]]);
    // The post view also names the latest draft's hash (the reel page approves from it).
    const v3 = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: item.id, version: 3 } });
    expect(state).toMatchObject({ latestVersion: 3, latestPackageHash: packageHash(item, v3) });
  });
});

describe("cancel in one transaction", () => {
  /**
   * A forced failure after the attempt's write: the post's write fails for the post titled "TEST settle-fault"
   * (ContentItem), or a cancel's audit row fails (AuditEvent). Dropped after each test.
   */
  async function fault(table: "ContentItem" | "AuditEvent") {
    await prisma.$executeRaw`CREATE FUNCTION test_fault() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF (TG_TABLE_NAME = 'ContentItem' AND NEW.title = 'TEST settle-fault') OR (TG_TABLE_NAME = 'AuditEvent' AND NEW.action = 'content.publish.cancel') THEN
          RAISE EXCEPTION 'forced fault';
        END IF;
        RETURN NEW;
      END $$`;
    if (table === "ContentItem") await prisma.$executeRaw`CREATE TRIGGER test_fault BEFORE UPDATE ON "ContentItem" FOR EACH ROW EXECUTE FUNCTION test_fault()`;
    else await prisma.$executeRaw`CREATE TRIGGER test_fault BEFORE INSERT ON "AuditEvent" FOR EACH ROW EXECUTE FUNCTION test_fault()`;
  }

  it("a cancel that fails at the post's write rolls back the attempt too: still booked, nothing audited", async () => {
    const { id, attemptId } = await booked(future(400), "TEST settle-fault");
    await fault("ContentItem");
    as("approver");
    expect((await send(id, { action: "cancel", attemptId })).status).toBe(500);
    expect((await bookings(id)).map((a) => a.status)).toEqual(["SCHEDULED"]);
    expect(await status(id)).toBe("SCHEDULED");
    expect((await prisma.job.findUnique({ where: { idempotencyKey: `publish:${attemptId}` } }))?.status).toBe("PENDING");
    expect(await prisma.auditEvent.count({ where: { entityId: attemptId, action: "content.publish.cancel" } })).toBe(0);
    // With the fault gone the same cancel goes through.
    await prisma.$executeRaw`DROP TRIGGER test_fault ON "ContentItem"`;
    expect((await send(id, { action: "cancel", attemptId })).status).toBe(200);
    expect((await bookings(id)).map((a) => a.status)).toEqual(["CANCELLED"]);
    expect(await status(id)).toBe("APPROVED");
    // Its job is retired with it, so the queue keeps no dead job.
    expect(await prisma.job.findUnique({ where: { idempotencyKey: `publish:${attemptId}` } })).toMatchObject({ status: "COMPLETED", lastError: "Cancelled" });
  });

  it("a partly posted story's cancel that fails at the audit write rolls back: the attempt stays booked", async () => {
    const { item, version } = await post("SCHEDULED", { approved: true, channel: "INSTAGRAM_STORY" });
    const a = await prisma.publicationAttempt.create({
      data: {
        workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: version.id, packageHash: packageHash(item, version), connectionId: conn, provider: "INSTAGRAM",
        target: { story: true, frames: 2, progress: [{ i: 0, state: "published", mediaId: "m0" }] }, runAt: future(400), createdByUserId: users.approver!, status: "SCHEDULED",
      },
    });
    await fault("AuditEvent");
    as("approver");
    expect((await send(item.id, { action: "cancel", attemptId: a.id })).status).toBe(500);
    expect((await bookings(item.id)).map((x) => x.status)).toEqual(["SCHEDULED"]);
    await prisma.$executeRaw`DROP TRIGGER test_fault ON "AuditEvent"`;
    expect((await send(item.id, { action: "cancel", attemptId: a.id })).status).toBe(200);
    expect((await bookings(item.id)).map((x) => x.status)).toEqual(["PARTIAL"]);
  });

  it("cancel and Move at once: exactly one wins, and the post is never left SCHEDULED with nothing booked", async () => {
    for (let i = 0; i < 5; i++) {
      const { id, attemptId, at } = await booked(future(410 + i));
      as("approver");
      const [cancel, move] = await Promise.all([
        send(id, { action: "cancel", attemptId }),
        send(id, { action: "set-date", from: at.toISOString(), scheduledFor: future(420 + i).toISOString(), requestId: `req-race-${i}-${Date.now()}` }),
      ]);
      const live = (await bookings(id)).filter((a) => a.status === "SCHEDULED");
      if (cancel.status === 200) {
        // Cancel first: nothing booked, the post approved (a Move after it is only a planned-date change).
        expect(live).toHaveLength(0);
        expect(await status(id)).toBe("APPROVED");
      } else {
        // Move first: the old booking was swapped, so cancelling it finds nothing scheduled.
        expect(cancel.status).toBe(409);
        expect(move.status).toBe(200);
        expect(live).toHaveLength(1);
        expect(live[0]!.id).not.toBe(attemptId);
        expect(await status(id)).toBe("SCHEDULED");
      }
    }
  });

  it("cancel and the worker's claim at once: exactly one wins", async () => {
    for (let i = 0; i < 5; i++) {
      const { id, attemptId } = await booked(future(430 + i));
      as("approver");
      const [claim, cancel] = await Promise.all([
        // executePublication's claim, verbatim: SCHEDULED → PUBLISHING on the attempt id.
        prisma.publicationAttempt.updateMany({ where: { id: attemptId, status: "SCHEDULED" }, data: { status: "PUBLISHING" } }),
        send(id, { action: "cancel", attemptId }),
      ]);
      expect(claim.count + (cancel.status === 200 ? 1 : 0)).toBe(1);
      const [a] = await bookings(id);
      expect(a!.status).toBe(claim.count ? "PUBLISHING" : "CANCELLED");
      expect(await status(id)).toBe(claim.count ? "SCHEDULED" : "APPROVED");
    }
  });
});
