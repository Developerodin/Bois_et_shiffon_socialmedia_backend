import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/server/db/prisma", () => ({ prisma: {} }));

import { encode } from "next-auth/jwt";
import { issueMobileToken } from "@/server/auth/request-user";
import { peekUserId } from "@/server/auth/session-peek";

/** The user id a session token names, without the session check: only ever a hint (see brand-route-early.test.ts). */
const SECRET = "test-auth-secret-not-real-0123456789";
const req = (headers: Record<string, string>) => new Request("http://x/api/v1/workspaces/w1/brands/b1/x", { headers });
const webToken = (name: string, sub = "u-web") => encode({ token: { sub, sv: 0 }, secret: SECRET, salt: name, maxAge: 3600 });

beforeEach(() => {
  vi.stubEnv("AUTH_SECRET", SECRET);
});

describe("peekUserId", () => {
  it("reads a phone app token", async () => {
    const token = await issueMobileToken({ id: "u-phone", sessionVersion: 3 });
    expect(await peekUserId(req({ authorization: `Bearer ${token}` }))).toBe("u-phone");
  });

  it("reads the web session cookie, plain and secure", async () => {
    expect(await peekUserId(req({ cookie: `a=1; authjs.session-token=${await webToken("authjs.session-token")}` }))).toBe("u-web");
    expect(await peekUserId(req({ cookie: `__Secure-authjs.session-token=${await webToken("__Secure-authjs.session-token", "u-secure")}` }))).toBe("u-secure");
  });

  it("is null for no token, a bad token, a cookie token sent as Bearer, or a token under the wrong salt", async () => {
    expect(await peekUserId(req({}))).toBeNull();
    expect(await peekUserId(req({ authorization: "Bearer not-a-token" }))).toBeNull();
    expect(await peekUserId(req({ cookie: "authjs.session-token=garbage" }))).toBeNull();
    expect(await peekUserId(req({ authorization: `Bearer ${await webToken("authjs.session-token")}` }))).toBeNull();
    const phone = await issueMobileToken({ id: "u-phone", sessionVersion: 0 });
    expect(await peekUserId(req({ cookie: `authjs.session-token=${phone}` }))).toBeNull();
  });

  it("is null, not an error, without a secret", async () => {
    vi.stubEnv("AUTH_SECRET", "");
    expect(await peekUserId(req({ cookie: `authjs.session-token=${await webToken("authjs.session-token")}` }))).toBeNull();
  });
});
