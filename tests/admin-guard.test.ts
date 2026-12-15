import { readdirSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ session: vi.fn(), findUser: vi.fn() }));
vi.mock("@/auth", () => ({ auth: m.session }));
vi.mock("@/server/db/prisma", () => ({
  // Only the guard's own user lookup works: a handler that reads or writes anything before refusing fails here.
  prisma: new Proxy({}, { get: (_, key) => (key === "user" ? { findUnique: m.findUser } : new Proxy({}, { get: () => () => { throw new Error(`prisma.${String(key)} used before the guard`); } })) }),
}));
const auth = vi.hoisted(() => vi.fn());
vi.mock("next-auth", () => ({ default: () => ({ auth }) }));

import { NextRequest } from "next/server";
import middleware from "@/middleware";
import { GET as health } from "@/app/api/v1/health/route";
import { adminOnly } from "@/server/api/admin-route";
import { isPlatformAdmin } from "@/server/auth/platform-admin";
import { issueMobileToken } from "@/server/auth/request-user";

/** Every route file of the platform admin console, found on disk: a new route or method without the guard fails here. */
const ROOT = path.resolve(__dirname, "../app/api/v1");
const files = ["admin", "ai-models", "ai-tiers"].flatMap((dir) =>
  readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" }).filter((f) => path.basename(f) === "route.ts").map((f) => path.join(dir, f).replaceAll("\\", "/")),
);
type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
const METHODS = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"];
const routes: [string, string, Handler][] = [];
for (const file of files) {
  const mod = (await import(path.join(ROOT, file))) as Record<string, Handler>;
  for (const method of METHODS) if (mod[method]) routes.push([method, `/api/v1/${path.posix.dirname(file)}`, mod[method]]);
}

const ADMIN = { isPlatformAdmin: true, status: "ACTIVE", deletedAt: null, sessionVersion: 0 };
const call = (method: string, url: string, handler: Handler, headers?: Record<string, string>) =>
  handler(new Request(`http://x${url}`, { method, headers }), { params: Promise.resolve({ workspaceId: "w1", userId: "u2", name: "m" }) });

beforeEach(() => {
  vi.clearAllMocks();
  process.env.AUTH_SECRET = "test-auth-secret-not-real-0123456789";
  process.env.AUTH_URL = "http://localhost:3100";
  delete process.env.CSRF_MODE;
  m.session.mockResolvedValue({ user: { id: "u1" } });
  m.findUser.mockResolvedValue({ ...ADMIN, isPlatformAdmin: false });
  auth.mockResolvedValue(new Response(null));
});

describe("every platform admin route", () => {
  it("is found on disk", () => {
    expect(files.length).toBeGreaterThanOrEqual(18);
    expect(routes.length).toBeGreaterThan(files.length);
  });

  it.each(routes)("%s %s is 401 with no session", async (method, url, handler) => {
    m.session.mockResolvedValue(null);
    expect((await call(method, url, handler)).status).toBe(401);
  });

  it.each(routes)("%s %s is 404 for a signed-in non-admin", async (method, url, handler) => {
    expect((await call(method, url, handler)).status).toBe(404);
  });

  it.each(routes)("%s %s is 404 for an admin's phone token", async (method, url, handler) => {
    m.findUser.mockResolvedValue(ADMIN);
    const token = await issueMobileToken({ id: "u1", sessionVersion: 0 });
    for (const scheme of ["Bearer", "bearer"]) expect((await call(method, url, handler, { authorization: `${scheme} ${token}` })).status).toBe(404);
  });

  it.each(routes)("%s %s is never cached, also when refused as cross-origin", async (method, url) => {
    const through = (headers: Record<string, string>) => middleware(new NextRequest(`http://localhost:3101${url}`, { method, headers }), {} as never);
    expect((await through({ origin: "http://localhost:3100" })).headers.get("cache-control")).toBe("private, no-store");
    expect((await through({ origin: "https://evil.example" })).headers.get("cache-control")).toBe("private, no-store");
  });
});

describe("the platform admin check", () => {
  const check = async () => [await isPlatformAdmin("u1"), await adminOnly(new Request("http://x/api/v1/admin/people"))] as const;

  it("takes an active admin", async () => {
    m.findUser.mockResolvedValue(ADMIN);
    expect(await check()).toEqual([true, "u1"]);
  });

  it.each([
    ["disabled", { ...ADMIN, status: "DISABLED" }],
    ["invited", { ...ADMIN, status: "INVITED" }],
    ["deleted", { ...ADMIN, deletedAt: new Date() }],
    ["not an admin", { ...ADMIN, isPlatformAdmin: false }],
    ["gone", null],
  ])("refuses an account that is %s", async (_, user) => {
    m.findUser.mockResolvedValue(user);
    const [is, res] = await check();
    expect(is).toBe(false);
    expect((res as Response).status).toBe(404);
  });
});

describe("outside the console", () => {
  it("other API routes keep their own cache header", async () => {
    const res = await middleware(new NextRequest("http://localhost:3101/api/v1/me"), {} as never);
    expect(res.headers.get("cache-control")).toBeNull();
  });

  it("the liveness check says only ok", async () => {
    expect(await health().text()).toBe('{"ok":true}');
  });
});
