import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/auth/request-user", () => ({ issueMobileToken: vi.fn(async () => "token") }));
import { prisma } from "@/server/db/prisma";
import { hitRateLimit, limitKey } from "@/server/auth/rate-limit";
import { sendEmailCode, verifyEmailCode, verifyPhoneCode } from "@/server/services/mobile-auth";

/** M1: wrong sign-in codes are capped per code, and per email or phone and IP per day, on top of the 15-minute window. */
const from = (ip: string) => new Request("http://localhost/x", { headers: { "x-forwarded-for": ip } });
const dayKey = (kind: string, value: string, ip: string) => limitKey(`code-wrong-day:${kind}`, `${value}|${ip}`);
const peek = (key: string) => hitRateLimit(key, 20, 86_400_000, 0).then((r) => r.count);
const clearWindow = (email: string) => prisma.rateLimitBucket.deleteMany({ where: { key: limitKey("mobile-verify:email", email) } });
async function codeFor(email: string, ip: string) {
  await sendEmailCode({ email }, from(ip));
  const code = (await prisma.emailOutbox.findFirstOrThrow({ where: { to: email }, orderBy: { createdAt: "desc" } })).subject.split(" ")[0]!;
  return { code, wrong: code === "000000" ? "111111" : "000000" };
}

afterEach(() => vi.unstubAllGlobals());

describe("caps on wrong sign-in codes", () => {
  it("refuses even the right code once 20 were wrong today from that IP, but not from another IP", async () => {
    const email = "cap@example.com";
    const { code, wrong } = await codeFor(email, "10.1.0.1");
    await expect(verifyEmailCode({ email, code: wrong }, from("10.1.0.1"))).rejects.toMatchObject({ status: 400 });
    expect(await peek(dayKey("email", email, "10.1.0.1"))).toBe(1);

    await hitRateLimit(dayKey("email", email, "10.1.0.1"), 20, 86_400_000, 19);
    await clearWindow(email);
    await expect(verifyEmailCode({ email, code }, from("10.1.0.1"))).rejects.toMatchObject({ status: 429, message: expect.stringContaining("today") });
    // A stranger's guesses don't lock the owner out: their own IP still signs in with the same code.
    await expect(verifyEmailCode({ email, code }, from("10.9.9.9"))).resolves.toMatchObject({ token: "token" });
  });

  it("voids a code after 5 wrong tries", async () => {
    const email = "void@example.com";
    const { code, wrong } = await codeFor(email, "10.2.0.1");
    for (let i = 0; i < 5; i++) await expect(verifyEmailCode({ email, code: wrong }, from("10.2.0.1"))).rejects.toMatchObject({ status: 400 });
    expect(await prisma.verificationToken.count({ where: { identifier: `mobile-code:${email}` } })).toBe(0);
    await clearWindow(email);
    await expect(verifyEmailCode({ email, code }, from("10.2.0.1"))).rejects.toMatchObject({ status: 400 });
    // A new code starts again from 0.
    const fresh = await codeFor(email, "10.2.0.1");
    await clearWindow(email);
    await expect(verifyEmailCode({ email, code: fresh.code }, from("10.2.0.1"))).resolves.toMatchObject({ token: "token" });
  });

  it("a right email code doesn't count", async () => {
    const email = "ok@example.com";
    const { code } = await codeFor(email, "10.3.0.1");
    await verifyEmailCode({ email, code }, from("10.3.0.1"));
    expect(await peek(dayKey("email", email, "10.3.0.1"))).toBe(0);
  });

  it("caps wrong SMS codes per phone and IP, without asking Twilio once the cap is hit", async () => {
    process.env.TWILIO_ACCOUNT_SID = "ACtest";
    process.env.TWILIO_AUTH_TOKEN = "test";
    process.env.TWILIO_VERIFY_SERVICE_SID = "VAtest";
    const twilio = vi.fn(async () => Response.json({ status: "pending" }));
    vi.stubGlobal("fetch", twilio);
    const phone = "+15550001111";

    await expect(verifyPhoneCode({ phone, code: "123456" }, from("10.4.0.1"))).rejects.toMatchObject({ status: 400 });
    expect(await peek(dayKey("phone", phone, "10.4.0.1"))).toBe(1);
    await hitRateLimit(dayKey("phone", phone, "10.4.0.1"), 20, 86_400_000, 19);
    await expect(verifyPhoneCode({ phone, code: "123456" }, from("10.4.0.1"))).rejects.toMatchObject({ status: 429 });
    expect(twilio).toHaveBeenCalledTimes(1);
  });
});
