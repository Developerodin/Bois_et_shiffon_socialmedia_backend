import { beforeAll, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId), issueMobileToken: vi.fn(async () => "token") }));
vi.mock("next/headers", () => ({ cookies: async () => ({ set: vi.fn(), delete: vi.fn() }) }));

import { POST as acceptRoute } from "@/app/api/v1/auth/invitations/accept/route";
import { GET as previewRoute } from "@/app/api/v1/auth/invitations/[token]/route";
import { prisma } from "@/server/db/prisma";
import { acceptInvitation, sendInvitationCode } from "@/server/services/accounts";
import { addMember, invitationRow, settingsWorkspace } from "./settings-helpers";

let w: Awaited<ReturnType<typeof settingsWorkspace>>;
let invitee = "";
let stranger = "";

beforeAll(async () => {
  process.env.SMTP_HOST = "";
  w = await settingsWorkspace("w-signed-in");
  // The invitee already has an account (in another workspace).
  invitee = (await prisma.user.create({ data: { email: "Has.Account@x.test", status: "ACTIVE", passwordHash: "x" } })).id;
  stranger = (await addMember(w.ws, w.roles, "stranger@x.test", "member")).user.id;
});

const accept = (token: string) =>
  acceptRoute(new Request("http://localhost/api/v1/auth/invitations/accept", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) }));
const preview = async (token: string) => (await previewRoute(new Request("http://localhost/x"), { params: Promise.resolve({ token }) })).json();

describe("accepting into an existing account needs that account's session", () => {
  it("signed out: 403 signInRequired, the invitation stays open", async () => {
    const { row, token } = await invitationRow(w.ws, w.roles.member!, "has.account@x.test", w.owner.id);
    who.userId = null;
    expect((await preview(token)).signedIn).toBeNull();
    const res = await accept(token);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "invitation.signInRequired", detail: "Sign in as has.account@x.test to accept this invitation." });
    expect((await prisma.invitation.findUniqueOrThrow({ where: { id: row.id } })).acceptedAt).toBeNull();
  });

  it("signed in as someone else: 403 wrongAccount, and the preview says other without naming them", async () => {
    const { token } = await invitationRow(w.ws, w.roles.member!, "has.account@x.test", w.owner.id);
    who.userId = stranger;
    const body = await preview(token);
    expect(body.signedIn).toBe("other");
    expect(JSON.stringify(body)).not.toContain("stranger");
    const res = await accept(token);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "invitation.wrongAccount" });
  });

  it("signed in as the invitee: joins", async () => {
    const { token } = await invitationRow(w.ws, w.roles.member!, "has.account@x.test", w.owner.id);
    who.userId = invitee;
    expect((await preview(token)).signedIn).toBe("invitee");
    expect((await accept(token)).status).toBe(200);
    expect(await prisma.workspaceMember.count({ where: { workspaceId: w.ws, userId: invitee } })).toBe(1);
  });

  it("a new account still joins with a password and the emailed code, signed out", async () => {
    const { token } = await invitationRow(w.ws, w.roles.member!, "brand.new@x.test", w.owner.id);
    await sendInvitationCode(token, new Request("http://localhost/x", { headers: { "x-forwarded-for": "10.7.0.1" } }));
    const code = (await prisma.emailOutbox.findFirstOrThrow({ where: { to: "brand.new@x.test" }, orderBy: { createdAt: "desc" } })).subject.split(" ")[0]!;
    expect(await acceptInvitation({ token, password: "a-long-password-1", code, signedInUserId: null }, new Request("http://localhost/x", { headers: { "x-forwarded-for": "10.7.0.1" } }))).toMatchObject({ workspaceId: w.ws });
  });

  it("a platform admin can't join: 409, only once signed in as that account, and the invitation stays open", async () => {
    const admin = await prisma.user.create({ data: { email: "platform@x.test", status: "ACTIVE", isPlatformAdmin: true, passwordHash: "x" } });
    const { row, token } = await invitationRow(w.ws, w.roles.member!, "platform@x.test", w.owner.id);
    // Whoever else holds the link isn't told that the address is a platform admin's.
    who.userId = null;
    expect(await (await accept(token)).json()).toMatchObject({ code: "invitation.signInRequired" });
    who.userId = admin.id;
    const res = await accept(token);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ detail: "Use your everyday account to join a workspace", code: "invitation.platformAdmin" });
    expect((await prisma.invitation.findUniqueOrThrow({ where: { id: row.id } })).acceptedAt).toBeNull();
    expect(await prisma.workspaceMember.count({ where: { userId: admin.id } })).toBe(0);
  });
});
