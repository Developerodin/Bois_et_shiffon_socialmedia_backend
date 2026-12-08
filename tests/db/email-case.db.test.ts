import bcrypt from "bcryptjs";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/server/auth/request-user", () => ({ issueMobileToken: vi.fn(async () => "token") }));
import { prisma } from "@/server/db/prisma";
import { checkPassword } from "@/server/auth/password-check";
import { findUserByEmail } from "@/server/auth/user-by-email";
import { SYSTEM_ROLES } from "@/server/auth/permissions.catalog";
import { hashToken } from "@/server/auth/tokens";
import { acceptInvitation, AccountFlowError, createInvitation, previewInvitation, requestPasswordReset } from "@/server/services/accounts";
import { addToProject } from "@/server/services/project-members";
import { emailNextStep, sendEmailCode, verifyEmailCode } from "@/server/services/mobile-auth";

/**
 * Emails are looked up lowercased, but rows written before that (Auth.js's Google createUser keeps Google's case) can
 * hold a mixed-case address. Sign-in must still find them, and never make a second account beside them.
 */
const from = (ip: string) => new Request("http://localhost/x", { headers: { "x-forwarded-for": ip } });
const mixed = (email: string, data: object = {}) => prisma.user.create({ data: { email, status: "ACTIVE", emailVerified: new Date(), ...data } });

beforeAll(() => {
  process.env.SMTP_HOST = "";
});

describe("findUserByEmail", () => {
  it("finds a mixed-case row from any casing, and prefers the exact lowercase row", async () => {
    const m = await mixed("Ana.Mixed@Example.com");
    expect((await findUserByEmail("ana.mixed@example.com"))?.id).toBe(m.id);
    expect((await findUserByEmail("  ANA.MIXED@EXAMPLE.COM "))?.id).toBe(m.id);
    const lower = await mixed("both@example.com");
    await mixed("Both@Example.com");
    expect((await findUserByEmail("BOTH@example.com"))?.id).toBe(lower.id);
  });

  it("refuses to guess when only case-variants exist, and treats _ and % literally", async () => {
    await mixed("Twin@Example.com");
    await mixed("TWIN@example.com");
    expect(await findUserByEmail("twin@example.com")).toBeNull();
    await mixed("A_B@Example.com");
    expect(await findUserByEmail("axb@example.com")).toBeNull();
    expect(await findUserByEmail("a%@example.com")).toBeNull();
  });

  it("decides the match in JS, not with the database's lower(), so a non-ASCII row can't answer for another mailbox", async () => {
    // Postgres lower('İ') is 'i' (en_US.utf8); JS lowercases it to 'i' + U+0307. Different mailboxes.
    await mixed("İx@Example.com");
    expect(await findUserByEmail("ix@example.com")).toBeNull();
  });

  it("can use an index on lower(email) for the fallback", async () => {
    const idx = await prisma.$queryRaw<{ indexdef: string }[]>`SELECT indexdef FROM pg_indexes WHERE indexname = 'User_email_lower_idx'`;
    expect(idx[0]?.indexdef).toMatch(/lower\(email\)/i);
  });
});

describe("sign-in finds a mixed-case account", () => {
  it("password sign-in (web and mobile share checkPassword) and the app's email step", async () => {
    const u = await mixed("Pat.Word@Example.com", { passwordHash: await bcrypt.hash("a-long-password-1", 4) });
    expect((await checkPassword("pat.word@example.com", "a-long-password-1", from("10.6.0.1")))?.id).toBe(u.id);
    expect(await emailNextStep({ email: "pat.word@example.com" }, from("10.6.0.1"))).toEqual({ next: "password" });
  });

  it("an email code signs in to the existing account instead of making a second one", async () => {
    const u = await mixed("Cody@Example.com");
    await sendEmailCode({ email: "cody@example.com" }, from("10.6.0.2"));
    const code = (await prisma.emailOutbox.findFirstOrThrow({ where: { to: "cody@example.com" }, orderBy: { createdAt: "desc" } })).subject.split(" ")[0]!;
    const signedIn = await verifyEmailCode({ email: "cody@example.com", code }, from("10.6.0.2"));
    expect(signedIn.user.id).toBe(u.id);
    expect(await prisma.user.count({ where: { email: { equals: "cody@example.com", mode: "insensitive" } } })).toBe(1);
  });

  it("a disabled mixed-case account gets no code", async () => {
    await mixed("Off@Example.com", { status: "DISABLED" });
    await sendEmailCode({ email: "off@example.com" }, from("10.6.0.3"));
    expect(await prisma.emailOutbox.count({ where: { to: "off@example.com" } })).toBe(0);
  });

  it("a password reset reaches a mixed-case account", async () => {
    await mixed("Reset.Me@Example.com", { passwordHash: "x" });
    await requestPasswordReset("reset.me@example.com", "10.6.0.4");
    expect(await prisma.passwordResetToken.count({ where: { user: { email: "Reset.Me@Example.com" } } })).toBe(1);
    // The link goes to the address on the account, whatever casing was typed.
    expect(await prisma.emailOutbox.count({ where: { to: "Reset.Me@Example.com", subject: "Reset your password" } })).toBe(1);
  });

  it("an invitation to a mixed-case account joins that account, not a new one", async () => {
    const ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-email-case" } })).id;
    await prisma.role.createMany({ data: SYSTEM_ROLES.map((r) => ({ ...r, workspaceId: ws, isSystem: true })) });
    const roles = Object.fromEntries((await prisma.role.findMany({ where: { workspaceId: ws } })).map((r) => [r.slug, r.id]));
    const owner = await mixed("owner@email-case.test");
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner.id, roleId: roles.owner! } });
    const u = await mixed("Invitee@Example.com", { passwordHash: "x" });
    await prisma.invitation.create({
      data: { workspaceId: ws, email: "invitee@example.com", roleId: roles.member!, tokenHash: hashToken("tok-invitee"), expiresAt: new Date(Date.now() + 86_400_000), invitedByUserId: owner.id },
    });
    expect((await previewInvitation("tok-invitee")).existingAccount).toBe(true);
    await acceptInvitation({ token: "tok-invitee", signedInUserId: u.id });
    expect(await prisma.workspaceMember.count({ where: { workspaceId: ws, userId: u.id } })).toBe(1);
    expect(await prisma.user.count({ where: { email: { equals: "invitee@example.com", mode: "insensitive" } } })).toBe(1);
  });
});

describe("a mixed-case member is recognised as already there", () => {
  async function workspace(slug: string) {
    const ws = (await prisma.workspace.create({ data: { name: "W", slug } })).id;
    await prisma.role.createMany({ data: SYSTEM_ROLES.map((r) => ({ ...r, workspaceId: ws, isSystem: true })) });
    const roles = Object.fromEntries((await prisma.role.findMany({ where: { workspaceId: ws } })).map((r) => [r.slug, r.id]));
    const owner = await mixed(`owner@${slug}.test`);
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner.id, roleId: roles.owner! } });
    return { ws, roles, owner };
  }

  it("inviting them to the workspace is refused as already a member", async () => {
    const { ws, roles, owner } = await workspace("w-member-case");
    const m = await mixed("Mem.Ber@Example.com");
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: m.id, roleId: roles.member! } });
    const invite = createInvitation({ workspaceId: ws, email: "mem.ber@example.com", roleId: roles.member!, invitedByUserId: owner.id });
    await expect(invite).rejects.toThrow(AccountFlowError);
    await expect(invite).rejects.toThrow(/already a member/);
  });

  it("adding them to a project grants access instead of sending an invitation", async () => {
    const { ws, roles, owner } = await workspace("w-project-case");
    const brand = await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } });
    const m = await mixed("Proj.Mem@Example.com");
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: m.id, roleId: roles.member! } });
    const res = await addToProject({ workspaceId: ws, brandId: brand.id, actorUserId: owner.id, email: "proj.mem@example.com", roleId: roles.viewer! });
    expect(res.invited).toBe(false);
    expect(await prisma.brandMember.count({ where: { brandId: brand.id, userId: m.id } })).toBe(1);
  });
});
