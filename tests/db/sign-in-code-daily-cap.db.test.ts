import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/auth/request-user", () => ({ issueMobileToken: vi.fn(async () => "token") }));
import { prisma } from "@/server/db/prisma";
import { hitRateLimit, limitKey } from "@/server/auth/rate-limit";
import { sendEmailCode, verifyEmailCode, verifyPhoneCode } from "@/server/services/mobile-auth";

/** M1: wrong sign-in codes are capped per email and per phone per day, on top of the 15-minute window. */
let ip = 0;
const req = () => new Request("http://localhost/x", { headers: { "x-forwarded-for": `10.1.0.${++ip}` } });
const dayKey = (kind: string, value: string) => limitKey(`code-wrong-day:${kind}`, value);
const fifteenKey = (kind: string, value: string) => limitKey(kind, value);

afterEach(() => vi.unstubAllGlobals());

describe("daily cap on wrong sign-in codes", () => {
  it("counts only wrong email codes, and refuses even the right code once 20 were wrong today", async () => {
    const email = "cap@example.com";
    await sendEmailCode({ email }, req());
    const code = (await prisma.emailOutbox.findFirstOrThrow({ where: { to: email } })).subject.split(" ")[0]!;
    const wrong = code === "000000" ? "111111" : "000000";

    await expect(verifyEmailCode({ email, code: wrong }, req())).rejects.toMatchObject({ status: 400 });
    expect((await hitRateLimit(dayKey("email", email), 20, 86_400_000, 0)).count).toBe(1);

    // 19 more wrong today (the 15-minute window is cleared between them, as if spread over the day).
    await hitRateLimit(dayKey("email", email), 20, 86_400_000, 19);
    await prisma.rateLimitBucket.deleteMany({ where: { key: fifteenKey("mobile-verify:email", email) } });
    await expect(verifyEmailCode({ email, code }, req())).rejects.toMatchObject({ status: 429, message: expect.stringContaining("today") });
    // The code wasn't spent by the refusal.
    expect(await prisma.verificationToken.count({ where: { identifier: `mobile-code:${email}` } })).toBe(1);
  });

  it("a right email code under the cap doesn't count", async () => {
    const email = "ok@example.com";
    await sendEmailCode({ email }, req());
    const code = (await prisma.emailOutbox.findFirstOrThrow({ where: { to: email } })).subject.split(" ")[0]!;
    await verifyEmailCode({ email, code }, req());
    expect((await hitRateLimit(dayKey("email", email), 20, 86_400_000, 0)).count).toBe(0);
  });

  it("caps wrong SMS codes per phone, without asking Twilio once the cap is hit", async () => {
    process.env.TWILIO_ACCOUNT_SID = "ACtest";
    process.env.TWILIO_AUTH_TOKEN = "test";
    process.env.TWILIO_VERIFY_SERVICE_SID = "VAtest";
    const twilio = vi.fn(async () => Response.json({ status: "pending" }));
    vi.stubGlobal("fetch", twilio);
    const phone = "+15550001111";

    await expect(verifyPhoneCode({ phone, code: "123456" }, req())).rejects.toMatchObject({ status: 400 });
    expect((await hitRateLimit(dayKey("phone", phone), 20, 86_400_000, 0)).count).toBe(1);
    await hitRateLimit(dayKey("phone", phone), 20, 86_400_000, 19);
    await expect(verifyPhoneCode({ phone, code: "123456" }, req())).rejects.toMatchObject({ status: 429 });
    expect(twilio).toHaveBeenCalledTimes(1);
  });
});
