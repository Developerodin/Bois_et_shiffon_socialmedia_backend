import { beforeAll, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));

import { POST as resendWs } from "@/app/api/v1/workspaces/[workspaceId]/invitations/[invitationId]/resend/route";
import { POST as resendProject } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/invitations/[invitationId]/resend/route";
import { POST as inviteRoute } from "@/app/api/v1/workspaces/[workspaceId]/invitations/route";
import { prisma } from "@/server/db/prisma";
import { previewInvitation } from "@/server/services/accounts";
import { invitationStatus } from "@/server/services/workspace-admin";
import { addMember, invitationRow, settingsWorkspace } from "./settings-helpers";

let w: Awaited<ReturnType<typeof settingsWorkspace>>;
let admin = "";
let viewer = "";
const DAY = 86_400_000;

beforeAll(async () => {
  process.env.SMTP_HOST = "";
  w = await settingsWorkspace("w-resend");
  admin = (await addMember(w.ws, w.roles, "admin@w-resend.test", "admin", "Ada Admin")).user.id;
  viewer = (await addMember(w.ws, w.roles, "viewer@w-resend.test", "member")).user.id;
});

const req = (ws = w.ws) => new Request(`http://localhost/api/v1/workspaces/${ws}/x`, { method: "POST", headers: { "X-Workspace-Id": ws } });
const wsCall = (invitationId: string, ws = w.ws) => resendWs(req(ws), { params: Promise.resolve({ workspaceId: ws, invitationId }) });
const projectCall = (invitationId: string, brandId = w.brandId) =>
  resendProject(req(), { params: Promise.resolve({ workspaceId: w.ws, brandId, invitationId }) });
const row = (id: string) => prisma.invitation.findUniqueOrThrow({ where: { id } });

describe("resend an invitation", () => {
  it("is refused without the permission, on both routes", async () => {
    const { row: inv } = await invitationRow(w.ws, w.roles.member!, "perm@x.test", w.owner.id);
    who.userId = viewer;
    expect((await wsCall(inv.id)).status).toBe(403);
    const { row: pinv } = await invitationRow(w.ws, w.roles.viewer!, "perm-p@x.test", w.owner.id, { brandId: w.brandId });
    expect((await projectCall(pinv.id)).status).toBe(403);
  });

  it("is 404 for another workspace's invitation, and for another project's on the project route", async () => {
    const other = await settingsWorkspace("w-resend-other");
    const { row: elsewhere } = await invitationRow(other.ws, other.roles.member!, "else@x.test", other.owner.id);
    who.userId = w.owner.id;
    expect((await wsCall(elsewhere.id)).status).toBe(404);
    const brand2 = await prisma.brand.create({ data: { workspaceId: w.ws, slug: "w-resend-b2", displayName: "B2" } });
    const { row: onB2 } = await invitationRow(w.ws, w.roles.viewer!, "b2@x.test", w.owner.id, { brandId: brand2.id });
    expect((await projectCall(onB2.id)).status).toBe(404);
  });

  it("is 409 with a code for an accepted, revoked or replaced invitation", async () => {
    who.userId = w.owner.id;
    for (const [email, extra] of [
      ["acc@x.test", { acceptedAt: new Date() }],
      ["rev@x.test", { revokedAt: new Date() }],
      ["rep@x.test", { revokedAt: new Date(), replacedById: "x" }],
    ] as const) {
      const { row: inv } = await invitationRow(w.ws, w.roles.member!, email, w.owner.id, extra);
      const res = await wsCall(inv.id);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "invitation.notResendable" });
    }
  });

  it("a pending one: 201, the old row is Replaced and its link refused, the new one is from the resender", async () => {
    const { row: inv, token } = await invitationRow(w.ws, w.roles.member!, "pend@x.test", w.owner.id);
    who.userId = admin;
    const res = await wsCall(inv.id);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.inviteUrl).toMatch(/\/invite\//);
    expect(Object.keys(body.invitation).sort()).toEqual(
      ["acceptedAt", "createdAt", "email", "emailStatus", "expiresAt", "id", "invitedBy", "project", "revokedAt", "role", "status"].sort(),
    );
    expect(body.invitation).toMatchObject({ email: "pend@x.test", status: "PENDING", invitedBy: "Ada Admin" });
    const old = await row(inv.id);
    expect(old.replacedById).toBe(body.invitation.id);
    expect(old.revokedAt).not.toBeNull();
    expect(invitationStatus(old, new Date())).toBe("REPLACED");
    expect((await row(body.invitation.id)).invitedByUserId).toBe(admin);
    await expect(previewInvitation(token)).rejects.toMatchObject({ status: 404 });
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { action: "invitation.resent", entityId: body.invitation.id } });
    expect(audit.metadata).toEqual({ replacedId: inv.id, invitationId: body.invitation.id, email: inv.email, roleId: inv.roleId, brandId: null });
  });

  it("an expired one: 201 and the old row is Replaced", async () => {
    const { row: inv } = await invitationRow(w.ws, w.roles.member!, "exp@x.test", w.owner.id, { expiresAt: new Date(Date.now() - DAY) });
    who.userId = w.owner.id;
    const res = await wsCall(inv.id);
    expect(res.status).toBe(201);
    expect(invitationStatus(await row(inv.id), new Date())).toBe("REPLACED");
  });

  it("a project invitation through the project route keeps its project", async () => {
    const { row: inv } = await invitationRow(w.ws, w.roles.viewer!, "proj@x.test", w.owner.id, { brandId: w.brandId });
    who.userId = w.owner.id;
    const res = await projectCall(inv.id);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.invitation.project).toBe("Project B");
    expect((await row(body.invitation.id)).brandId).toBe(w.brandId);
  });

  it("two resends at once: one 201, one 409", async () => {
    const { row: inv } = await invitationRow(w.ws, w.roles.member!, "race@x.test", w.owner.id);
    who.userId = w.owner.id;
    const statuses = (await Promise.all([wsCall(inv.id), wsCall(inv.id)])).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409]);
    expect(await prisma.invitation.count({ where: { email: "race@x.test", acceptedAt: null, revokedAt: null } })).toBe(1);
  });

  it("someone who joined meanwhile: 409 already a member, and the old row stays as it was", async () => {
    const { row: inv } = await invitationRow(w.ws, w.roles.member!, "joined@x.test", w.owner.id);
    await addMember(w.ws, w.roles, "joined@x.test", "member");
    who.userId = w.owner.id;
    const res = await wsCall(inv.id);
    expect(res.status).toBe(409);
    expect((await res.json()).detail).toMatch(/already a member/);
    expect((await row(inv.id)).revokedAt).toBeNull();
  });

  it("an admin can't resend an owner invitation (only workspace.manage invites owners)", async () => {
    const { row: inv } = await invitationRow(w.ws, w.roles.owner!, "own@x.test", w.owner.id);
    who.userId = admin;
    expect((await wsCall(inv.id)).status).toBe(409);
  });

  it("re-inviting through the dialog marks the earlier invitation Replaced too", async () => {
    const { row: inv } = await invitationRow(w.ws, w.roles.member!, "again@x.test", w.owner.id);
    who.userId = w.owner.id;
    const res = await inviteRoute(
      new Request(`http://localhost/x`, { method: "POST", headers: { "X-Workspace-Id": w.ws, "content-type": "application/json" }, body: JSON.stringify({ email: "again@x.test", roleId: w.roles.member }) }),
      { params: Promise.resolve({ workspaceId: w.ws }) },
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    expect((await row(inv.id)).replacedById).toBe(body.invitation.id);
  });
});
