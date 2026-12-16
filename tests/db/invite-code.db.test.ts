import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/server/auth/request-user", () => ({ issueMobileToken: vi.fn(async () => "token") }));
import { prisma } from "@/server/db/prisma";
import { SYSTEM_ROLES } from "@/server/auth/permissions.catalog";
import { hashToken } from "@/server/auth/tokens";
import { acceptInvitation, sendInvitationCode } from "@/server/services/accounts";
import { sendEmailCode, verifyEmailCode } from "@/server/services/mobile-auth";

/** L-4: the code that accepts an invitation (sendInvitationCode → acceptInvitation). */
const from = (ip: string) => new Request("http://localhost/x", { headers: { "x-forwarded-for": ip } });
let ws = "";
let owner = "";

beforeAll(async () => {
  process.env.SMTP_HOST = "";
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-invite-code" } })).id;
  await prisma.role.createMany({ data: SYSTEM_ROLES.map((r) => ({ ...r, workspaceId: ws, isSystem: true })) });
  owner = (await prisma.user.create({ data: { email: "owner@invite-code.test", status: "ACTIVE" } })).id;
  const ownerRole = await prisma.role.findUniqueOrThrow({ where: { workspaceId_slug: { workspaceId: ws, slug: "owner" } } });
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner, roleId: ownerRole.id } });
});

async function invite(email: string) {
  const member = await prisma.role.findUniqueOrThrow({ where: { workspaceId_slug: { workspaceId: ws, slug: "member" } } });
  const token = `tok-${email}`;
  await prisma.invitation.create({
    data: { workspaceId: ws, email, roleId: member.id, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 86_400_000), invitedByUserId: owner },
  });
  return token;
}
const lastMail = (to: string) => prisma.emailOutbox.findFirstOrThrow({ where: { to }, orderBy: { createdAt: "desc" } });

describe("invite code", () => {
  it("a code that isn't 6 digits is refused without using up a try", async () => {
    const email = "typo@invite-code.test";
    const token = await invite(email);
    await sendInvitationCode(token, from("10.5.0.1"));
    const code = (await lastMail(email)).subject.split(" ")[0]!;
    for (const typo of ["12345", "1234567", "12a456", "abcdef"]) {
      await expect(acceptInvitation({ token, password: "a-long-password-1", code: typo }, from("10.5.0.1"))).rejects.toMatchObject({ status: 400, message: expect.stringContaining("6-digit") });
    }
    // No try was spent: neither the 15-minute window, the per-code count nor the daily cap moved.
    expect(await prisma.rateLimitBucket.count({ where: { OR: [{ key: { contains: "code-wrong" } }, { key: { startsWith: "mobile-verify" } }] } })).toBe(0);
    expect(await acceptInvitation({ token, password: "a-long-password-1", code }, from("10.5.0.1"))).toMatchObject({ workspaceId: ws });
  });

  it("the email calls it an invite code, not a sign-in code", async () => {
    const email = "wording@invite-code.test";
    await sendInvitationCode(await invite(email), from("10.5.0.2"));
    const mail = await lastMail(email);
    expect(mail.subject).toMatch(/^\d{6} is your Bois & Chiffons invite code$/);
    expect(`${mail.text}\n${mail.html}`).not.toMatch(/sign-in code|sign in to/i);
    expect(mail.text).toMatch(/invite code/i);
  });

  it("an old INVITED user row gets a code and can accept", async () => {
    const email = "legacy@invite-code.test";
    const legacy = await prisma.user.create({ data: { email, status: "INVITED" } });
    const token = await invite(email);
    await sendInvitationCode(token, from("10.5.0.3"));
    const code = (await lastMail(email)).subject.split(" ")[0]!;
    await acceptInvitation({ token, password: "a-long-password-1", code }, from("10.5.0.3"));
    const after = await prisma.user.findUniqueOrThrow({ where: { id: legacy.id } });
    expect(after.status).toBe("ACTIVE");
    expect(after.emailVerified).not.toBeNull();
  });

  it("asking for a mobile sign-in code doesn't void the invite code, and neither code works for the other", async () => {
    const email = "split@invite-code.test";
    const token = await invite(email);
    await sendInvitationCode(token, from("10.5.0.4"));
    const inviteCode = (await lastMail(email)).subject.split(" ")[0]!;
    // Anyone who knows the address can ask the public mobile route for a code.
    await sendEmailCode({ email }, from("10.9.0.9"));
    const signInCode = (await lastMail(email)).subject.split(" ")[0]!;
    if (signInCode !== inviteCode) {
      await expect(verifyEmailCode({ email, code: inviteCode }, from("10.5.0.4"))).rejects.toMatchObject({ status: 400 });
      await expect(acceptInvitation({ token, password: "a-long-password-1", code: signInCode }, from("10.5.0.4"))).rejects.toMatchObject({ status: 400 });
    }
    expect(await acceptInvitation({ token, password: "a-long-password-1", code: inviteCode }, from("10.5.0.4"))).toMatchObject({ workspaceId: ws });
  });
});
