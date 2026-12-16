import { createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import type { UserStatus } from "@prisma/client";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const jar = vi.hoisted(() => ({ set: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => jar }));
// Only the wrapper is replaced: auth.ts's own callbacks and authorize() run as they are.
type Config = {
  callbacks: { signIn: (p: object) => Promise<boolean | string> };
  providers: { id?: string; options?: { authorize: (c: object, r: Request) => Promise<unknown> } }[];
};
const captured = vi.hoisted(() => ({ config: null as unknown }));
vi.mock("next-auth", async () => ({
  default: (config: unknown) => ((captured.config = config), { handlers: {}, auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }),
  CredentialsSignin: (await import("@auth/core/errors")).CredentialsSignin,
}));

import "@/auth";
import { POST as phoneSignIn } from "@/app/api/v1/mobile/password/route";
import { readTicket } from "@/server/auth/ticket";
import { prisma } from "@/server/db/prisma";
import { verifyEmailCode, verifyPhoneCode } from "@/server/services/mobile-auth";

/** What each kind of account gets on the web (password and Google) and on the phone. */
const config = captured.config as Config;
const PASSWORD = "correct horse battery";
const SUSPENDED = "This account is suspended. If you have a password or use Google, sign in on our website to tell us about it.";
const CLOSED = "This account can't be used.";
const ids: Record<string, string> = {};
const mail = (name: string) => `${name}@x.test`;
const request = () => new Request("http://x/api/auth/callback/credentials", { method: "POST", headers: { "x-forwarded-for": "1.2.3.4" } });
const authorize = config.providers.find((p) => p.options?.authorize)!.options!.authorize;
/** The code a refused web sign-in shows, or the signed-in id. */
const web = (name: string, password = PASSWORD) =>
  authorize({ email: mail(name), password }, request()).then(
    (u) => (u ? `in:${(u as { id: string }).id}` : "credentials"),
    (e: { code?: string }) => e.code,
  );
const phone = async (name: string, password = PASSWORD) => {
  const res = await phoneSignIn(new Request("http://x/api/v1/mobile/password", { method: "POST", headers: { "x-forwarded-for": "1.2.3.4" }, body: JSON.stringify({ email: mail(name), password }) }));
  return { status: res.status, detail: ((await res.json()) as { detail?: string }).detail };
};
const google = (email: string, linked?: object) =>
  config.callbacks.signIn({ user: linked ?? { id: "google-sub", name: "G", email }, account: { provider: "google" }, profile: { email, email_verified: true } });
const row = (name: string) => prisma.user.findUniqueOrThrow({ where: { id: ids[name] } });
const rows = () => prisma.auditEvent.findMany({ orderBy: { createdAt: "asc" }, select: { action: true, actorUserId: true, entityId: true, metadata: true } });
const ticket = async () => (jar.set.mock.calls.length ? readTicket("suspended", jar.set.mock.calls[0]![1] as string) : null);

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 12);
  const make = async (name: string, data: { status?: UserStatus; deletedAt?: Date; isPlatformAdmin?: boolean; passwordHash?: string | null; sessionVersion?: number }) =>
    (ids[name] = (await prisma.user.create({ data: { email: mail(name), passwordHash, emailVerified: new Date(), ...data } })).id);
  await make("active", {});
  await make("suspended", { status: "DISABLED", sessionVersion: 4 });
  await make("nopassword", { status: "DISABLED", passwordHash: null });
  await make("invited", { status: "INVITED" });
  await make("deleted", { status: "DISABLED", deletedAt: new Date() });
  await make("admin", { status: "DISABLED", isPlatformAdmin: true });
});
beforeEach(async () => {
  vi.restoreAllMocks();
  jar.set.mockReset();
  await prisma.rateLimitBucket.deleteMany();
  await prisma.auditEvent.deleteMany();
});

describe("password on the web", () => {
  it("tells a suspended person with the right password, with a cookie for the report form only", async () => {
    expect(await web("suspended")).toBe("disabled");
    expect(jar.set).toHaveBeenCalledTimes(1);
    expect(jar.set).toHaveBeenCalledWith("suspended-report", expect.any(String), { httpOnly: true, secure: false, sameSite: "lax", path: "/api/v1/auth/suspended-report", maxAge: 1800 });
    expect(await ticket()).toMatchObject({ sub: ids.suspended, sv: 4 });
    // The same row a refused sign-in always left, and no sign-in.
    expect(await rows()).toEqual([{ action: "auth.login_failed", actorUserId: ids.suspended, entityId: ids.suspended, metadata: { ip: "1.2.3.4" } }]);
  });

  it("answers a wrong password on a suspended account as on any other, after one comparison", async () => {
    const compare = vi.spyOn(bcrypt, "compare");
    for (const name of ["suspended", "unknown", "active", "nopassword", "invited", "deleted", "admin"]) {
      compare.mockClear();
      expect(await web(name, "wrong password!!"), name).toBe("credentials");
      expect(compare, name).toHaveBeenCalledTimes(1);
      expect(String(compare.mock.calls[0]![1]), name).toMatch(/^\$2[aby]\$12\$/);
    }
    expect(jar.set).not.toHaveBeenCalled();
    expect(new Set((await rows()).map((r) => r.action))).toEqual(new Set(["auth.login_failed"]));
  });

  it("locks wrong passwords on a suspended account out after five, like any other, and then the right one too", async () => {
    for (let i = 0; i < 5; i++) expect(await web("suspended", "wrong password!!")).toBe("credentials");
    expect(await web("suspended", "wrong password!!")).toBe("rate_limited");
    expect(await web("suspended")).toBe("rate_limited");
    expect(jar.set).not.toHaveBeenCalled();
  });

  it.each(["nopassword", "invited", "deleted", "admin"])("says nothing new to the right password of: %s", async (name) => {
    expect(await web(name)).toBe("credentials");
    expect(jar.set).not.toHaveBeenCalled();
  });

  it("doesn't lock a suspended person out for using the right password", async () => {
    for (let i = 0; i < 7; i++) expect(await web("suspended")).toBe("disabled");
  });

  it("still signs an active person in", async () => {
    expect(await web("active")).toBe(`in:${ids.active}`);
    expect(jar.set).not.toHaveBeenCalled();
    expect((await rows()).map((r) => r.action)).toEqual(["auth.login"]);
  });
});

describe("password on the phone", () => {
  it("answers 400 with the suspended sentence, and gives no cookie", async () => {
    expect(await phone("suspended")).toEqual({ status: 400, detail: SUSPENDED });
    expect(jar.set).not.toHaveBeenCalled();
  });

  it("answers a wrong password the same for every account", async () => {
    for (const name of ["suspended", "unknown", "active", "admin"]) expect(await phone(name, "wrong password!!"), name).toEqual({ status: 400, detail: "Wrong email or password." });
  });
});

describe("a proven e-mail or number on the phone", () => {
  // "nopassword": the sentence says "if you have a password or use Google", as their account may have neither.
  const CASES = [["suspended", SUSPENDED], ["nopassword", SUSPENDED], ["invited", CLOSED], ["deleted", CLOSED], ["admin", CLOSED]] as const;

  it.each(CASES)("an e-mailed code says what %s can do", async (name, message) => {
    const code = "123456";
    const token = createHash("sha256").update(`${mail(name)}:${code}:${process.env.AUTH_SECRET}`).digest("hex");
    await prisma.verificationToken.create({ data: { identifier: `mobile-code:${mail(name)}`, token, expires: new Date(Date.now() + 60_000) } });
    await expect(verifyEmailCode({ email: mail(name), code }, request())).rejects.toMatchObject({ status: 400, message });
    expect(await rows()).toEqual([]);
  });

  it.each(CASES)("a texted code says what %s can do", async (name, message) => {
    for (const k of ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_VERIFY_SERVICE_SID"]) vi.stubEnv(k, "test");
    vi.stubGlobal("fetch", async () => Response.json({ status: "approved" }));
    const phone = "+15550100123";
    await prisma.account.create({ data: { userId: ids[name]!, type: "phone", provider: "phone", providerAccountId: phone } });
    try {
      await expect(verifyPhoneCode({ phone, code: "123456" }, request())).rejects.toMatchObject({ status: 400, message });
    } finally {
      await prisma.account.deleteMany({ where: { provider: "phone" } });
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});

describe("Google on the web", () => {
  it.each([["suspended"], ["nopassword"]])("sends %s to the report form with a cookie", async (name) => {
    expect(await google(mail(name))).toBe("/login?error=disabled");
    expect(await ticket()).toMatchObject({ sub: ids[name] });
  });

  it.each(["invited", "deleted", "admin"])("refuses without a cookie: %s", async (name) => {
    expect(await google(mail(name))).toBe("/login?error=AccessDenied");
    expect(await google("changed@x.test", await row(name))).toBe("/login?error=AccessDenied");
    expect(jar.set).not.toHaveBeenCalled();
  });

  it("refuses a suspended person whose Google address changed after linking, with the cookie and no sign-in row", async () => {
    expect(await google("changed@x.test", await row("suspended"))).toBe("/login?error=disabled");
    expect(await ticket()).toMatchObject({ sub: ids.suspended, sv: 4 });
    expect(await rows()).toEqual([]);
  });

  it("refuses when the address is fine but the linked account is suspended", async () => {
    expect(await google(mail("active"), await row("suspended"))).toBe("/login?error=disabled");
    expect(await ticket()).toMatchObject({ sub: ids.suspended });
  });

  it("lets active and new people through, and refuses an unverified address before looking anything up", async () => {
    expect(await google(mail("active"))).toBe(true);
    expect(await google(mail("active"), await row("active"))).toBe(true);
    expect(await google("new@x.test")).toBe(true);
    const unverified = { user: { id: "g" }, account: { provider: "google" }, profile: { email: mail("suspended"), email_verified: false } };
    expect(await config.callbacks.signIn(unverified)).toBe("/login?error=google_unverified");
    expect(jar.set).not.toHaveBeenCalled();
  });
});
