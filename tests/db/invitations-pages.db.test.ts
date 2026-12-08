import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/server/db/prisma";
import { invitationStatus, invitationStatusWhere, INVITATION_STATUSES, listInvitations } from "@/server/services/workspace-admin";
import { invitationRow, settingsWorkspace } from "./settings-helpers";

let ws = "";
let roles: Record<string, string> = {};
let owner = "";
const DAY = 86_400_000;

beforeAll(async () => {
  const w = await settingsWorkspace("w-inv-pages");
  ws = w.ws;
  roles = w.roles;
  owner = w.owner.id;
  const past = new Date(Date.now() - DAY);
  const base = Date.now() - 10 * DAY;
  const at = (i: number) => new Date(base + i * 60_000);
  // 60 pending, 3 expired, 2 accepted, 2 revoked, 2 replaced (replaced rows carry revokedAt too, as resend writes them).
  for (let i = 0; i < 60; i++) await invitationRow(ws, roles.member!, `pending${i}@x.test`, owner, { createdAt: at(i) });
  for (let i = 0; i < 3; i++) await invitationRow(ws, roles.member!, `expired${i}@x.test`, owner, { createdAt: at(100 + i), expiresAt: past });
  for (let i = 0; i < 2; i++) await invitationRow(ws, roles.member!, `accepted${i}@x.test`, owner, { createdAt: at(200 + i), acceptedAt: past });
  for (let i = 0; i < 2; i++) await invitationRow(ws, roles.member!, `revoked${i}@x.test`, owner, { createdAt: at(300 + i), revokedAt: past });
  for (let i = 0; i < 2; i++) await invitationRow(ws, roles.member!, `replaced${i}@x.test`, owner, { createdAt: at(400 + i), revokedAt: past, replacedById: "newer" });
  // Another workspace's row never counts.
  const other = await settingsWorkspace("w-inv-pages-other");
  await invitationRow(other.ws, other.roles.member!, "pending-elsewhere@x.test", other.owner.id);
});

describe("invitation status", () => {
  it("each row matches exactly one status filter, and it is the status rule's answer", async () => {
    const now = new Date();
    const rows = await prisma.invitation.findMany({ where: { workspaceId: ws } });
    const where = invitationStatusWhere(now);
    for (const status of INVITATION_STATUSES) {
      const ids = new Set((await prisma.invitation.findMany({ where: { workspaceId: ws, ...where[status] }, select: { id: true } })).map((r) => r.id));
      for (const r of rows) expect(ids.has(r.id), `${r.email} vs ${status}`).toBe(invitationStatus(r, now) === status);
    }
  });
});

describe("listInvitations paged", () => {
  it("counts every status, and the page's total is the chosen status's count", async () => {
    const res = await listInvitations(ws, { page: 1 });
    expect(res.counts).toEqual({ ALL: 69, PENDING: 60, EXPIRED: 3, ACCEPTED: 2, REVOKED: 2, REPLACED: 2 });
    expect(res.total).toBe(69);
    expect(res.pageSize).toBe(50);
    expect(res.invitations).toHaveLength(50);
    // Newest first.
    expect(res.invitations[0]!.email).toBe("replaced1@x.test");
    const replaced = await listInvitations(ws, { page: 1, status: "REPLACED" });
    expect(replaced.total).toBe(2);
    expect(replaced.invitations.map((i) => i.status)).toEqual(["REPLACED", "REPLACED"]);
  });

  it("page 2 holds the rest, and a page past the end is empty with the real total", async () => {
    const p2 = await listInvitations(ws, { page: 2 });
    expect(p2.invitations).toHaveLength(19);
    const p1 = await listInvitations(ws, { page: 1 });
    expect(new Set([...p1.invitations, ...p2.invitations].map((i) => i.id)).size).toBe(69);
    const p9 = await listInvitations(ws, { page: 9, status: "PENDING" });
    expect(p9.invitations).toEqual([]);
    expect(p9.total).toBe(60);
  });

  it("q narrows the list and every count alike", async () => {
    const res = await listInvitations(ws, { page: 1, q: "EXPIRED" });
    expect(res.counts).toEqual({ ALL: 3, PENDING: 0, EXPIRED: 3, ACCEPTED: 0, REVOKED: 0, REPLACED: 0 });
    expect(res.invitations.map((i) => i.email).sort()).toEqual(["expired0@x.test", "expired1@x.test", "expired2@x.test"]);
  });

  it("a % or _ in q is matched literally", async () => {
    expect((await listInvitations(ws, { page: 1, q: "%" })).counts.ALL).toBe(0);
    const underscore = await listInvitations(ws, { page: 1, q: "pending_" });
    expect([underscore.counts.ALL, underscore.invitations.length]).toEqual([0, 0]);
    expect((await listInvitations(ws, { page: 1, q: "%" })).invitations).toEqual([]);
  });

  it("the row is an explicit field map: no token hash", async () => {
    const [row] = (await listInvitations(ws, { page: 1, status: "REPLACED" })).invitations;
    expect(Object.keys(row!).sort()).toEqual(["acceptedAt", "createdAt", "email", "emailStatus", "expiresAt", "id", "invitedBy", "project", "revokedAt", "role", "status"].sort());
    expect(row!.invitedBy).toBe("Olive Owner");
  });
});

describe("listInvitations legacy (no page)", () => {
  it("keeps today's shape, reports Replaced as Revoked and stops at 200", async () => {
    const rows = await listInvitations(ws);
    expect(rows).toHaveLength(69);
    expect(rows.filter((r) => r.status === "REVOKED")).toHaveLength(4);
    expect(rows.some((r) => (r.status as string) === "REPLACED")).toBe(false);
    expect(Object.keys(rows[0]!).sort()).toEqual(["createdAt", "email", "expiresAt", "id", "invitedBy", "project", "role", "status"].sort());
    for (let i = 0; i < 140; i++) await invitationRow(ws, roles.member!, `bulk${i}@x.test`, owner);
    expect(await listInvitations(ws)).toHaveLength(200);
  });
});
