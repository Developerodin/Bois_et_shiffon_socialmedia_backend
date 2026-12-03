import { beforeAll, describe, expect, it, vi } from "vitest";

// request-user pulls next-auth (unloadable under vitest); the mobile token itself isn't under test here.
vi.mock("@/server/auth/request-user", () => ({ issueMobileToken: vi.fn(async () => "token") }));
import { prisma } from "@/server/db/prisma";
import { claimUnverifiedAccount } from "@/server/services/accounts";
import { sendEmailCode, verifyEmailCode } from "@/server/services/mobile-auth";

/**
 * H1: an account made under someone's address without proving it (an invite link opened by the inviter) keeps the
 * inviter's password. The first sign-in that proves the email clears it and ends every other session.
 */
const req = () => new Request("http://localhost/api/v1/mobile/auth/verify", { headers: { "x-forwarded-for": "10.0.0.9" } });

async function preHijacked(email: string) {
  return prisma.user.create({ data: { email, passwordHash: "$2a$12$attackerattackerattackerattackerattackerattackeratt", status: "ACTIVE", sessionVersion: 3 } });
}

beforeAll(() => {
  // No mail leaves: queueEmail only writes the outbox, and no runner is kicked here.
  process.env.SMTP_HOST = "";
});

describe("first proven sign-in on an unverified account", () => {
  it("clears the pre-set password, ends other sessions and records it (email code)", async () => {
    const victim = await preHijacked("victim@example.com");
    await sendEmailCode({ email: victim.email }, req());
    const mail = await prisma.emailOutbox.findFirstOrThrow({ where: { to: victim.email }, orderBy: { createdAt: "desc" } });
    const code = mail.subject.split(" ")[0]!;

    const signedIn = await verifyEmailCode({ email: victim.email, code }, req());
    expect(signedIn.user.id).toBe(victim.id);

    const after = await prisma.user.findUniqueOrThrow({ where: { id: victim.id } });
    expect(after.passwordHash).toBeNull();
    expect(after.emailVerified).not.toBeNull();
    expect(after.sessionVersion).toBe(4); // every session issued before (sv 3) is now refused
    const audit = await prisma.auditEvent.findFirst({ where: { entityId: victim.id, action: "auth.email_verified_claim" } });
    expect(audit?.metadata).toMatchObject({ provider: "mobile-email-code", passwordCleared: true });
  });

  it("does nothing to an account whose email is already verified", async () => {
    const user = await prisma.user.create({ data: { email: "known@example.com", passwordHash: "hash", emailVerified: new Date(), sessionVersion: 1 } });
    const after = await claimUnverifiedAccount(user.id, "google");
    expect(after.passwordHash).toBe("hash");
    expect(after.sessionVersion).toBe(1);
    expect(await prisma.auditEvent.count({ where: { entityId: user.id, action: "auth.email_verified_claim" } })).toBe(0);
  });

  it("clears only once when two proven sign-ins race", async () => {
    const victim = await preHijacked("race@example.com");
    await Promise.all([claimUnverifiedAccount(victim.id, "google"), claimUnverifiedAccount(victim.id, "mobile-google")]);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: victim.id } });
    expect(after.sessionVersion).toBe(4);
    expect(await prisma.auditEvent.count({ where: { entityId: victim.id, action: "auth.email_verified_claim" } })).toBe(1);
  });
});
