import { createHash } from "node:crypto";
import { SignJWT } from "jose";
import { decode, encode } from "next-auth/jwt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readTicket, signTicket } from "@/server/auth/ticket";

const findUser = vi.hoisted(() => vi.fn());
vi.mock("@/auth", () => ({ auth: vi.fn(async () => null) }));
vi.mock("@/server/db/prisma", () => ({ prisma: { user: { findUnique: findUser } } }));
import { issueMobileToken, requestUserId } from "@/server/auth/request-user";

const SECRET = "test-auth-secret-not-real-0123456789";
const SESSION_COOKIES = ["authjs.session-token", "__Secure-authjs.session-token"];
beforeEach(() => {
  vi.stubEnv("AUTH_SECRET", SECRET);
  findUser.mockResolvedValue({ status: "ACTIVE", deletedAt: null, sessionVersion: 3 });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("tickets", () => {
  it("gives its claims back", async () => {
    expect(await readTicket("suspended", await signTicket("suspended", { sub: "u1", sv: 3 }))).toMatchObject({ sub: "u1", sv: 3 });
    expect(await readTicket("phone", await signTicket("phone", { phone: "+33600000000" }))).toMatchObject({ phone: "+33600000000" });
  });

  it("lasts 30 minutes for a suspended person", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const ticket = await signTicket("suspended", { sub: "u1", sv: 3 });
    vi.advanceTimersByTime(29 * 60_000);
    expect(await readTicket("suspended", ticket)).not.toBeNull();
    vi.advanceTimersByTime(2 * 60_000);
    expect(await readTicket("suspended", ticket)).toBeNull();
  });

  it("refuses another kind, the right key with another audience, a changed text and nonsense", async () => {
    const ticket = await signTicket("suspended", { sub: "u1", sv: 3 });
    expect(await readTicket("phone", ticket)).toBeNull();
    expect(await readTicket("suspended", await signTicket("phone", { phone: "+33600000000" }))).toBeNull();
    const key = createHash("sha256").update(`suspended-report-ticket:${SECRET}`).digest();
    expect(await readTicket("suspended", await new SignJWT({ sub: "u1", sv: 3 }).setProtectedHeader({ alg: "HS256" }).setAudience("phone-link").setExpirationTime("5m").sign(key))).toBeNull();
    const [head, , signature] = ticket.split(".");
    const other = Buffer.from(JSON.stringify({ sub: "u2", sv: 3, aud: "suspended-report", exp: 9_999_999_999 })).toString("base64url");
    expect(await readTicket("suspended", `${head}.${other}.${signature}`)).toBeNull();
    expect(await readTicket("suspended", "nonsense")).toBeNull();
  });

  it("is neither a web session nor a phone token", async () => {
    const ticket = await signTicket("suspended", { sub: "u1", sv: 3 });
    for (const salt of SESSION_COOKIES) expect(await decode({ token: ticket, secret: SECRET, salt }).catch(() => null)).toBeNull();
    const bearer = (token: string) => requestUserId(new Request("http://x/api/v1/me", { headers: { authorization: `Bearer ${token}` } }));
    expect(await bearer(ticket)).toBeNull();
    expect(await bearer(await issueMobileToken({ id: "u1", sessionVersion: 3 }))).toBe("u1"); // the same check lets a real one in
  });

  it("can't be replaced by a web session or a phone token", async () => {
    const session = await encode({ token: { sub: "u1", sv: 3 }, secret: SECRET, salt: SESSION_COOKIES[0]! });
    expect(await readTicket("suspended", session)).toBeNull();
    expect(await readTicket("suspended", await issueMobileToken({ id: "u1", sessionVersion: 3 }))).toBeNull();
  });

  it("still reads a phone ticket signed before this helper existed", async () => {
    const key = createHash("sha256").update(`phone-ticket:${SECRET}`).digest();
    const old = await new SignJWT({ phone: "+33600000000" }).setProtectedHeader({ alg: "HS256" }).setAudience("phone-link").setExpirationTime("20m").sign(key);
    expect(await readTicket("phone", old)).toMatchObject({ phone: "+33600000000" });
  });
});
