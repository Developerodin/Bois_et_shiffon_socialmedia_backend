import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * authorizeBrandRoute starts the brand reads with the session token's user id while the session check runs. The check
 * still decides: 401 wins over every other answer, and nothing is written for a session that turns out invalid.
 */
const m = vi.hoisted(() => {
  const fn = () => vi.fn();
  const db = {
    workspaceMember: { findUnique: fn() },
    role: { findUnique: fn() },
    brand: { findFirst: fn() },
    brandMember: { findFirst: fn() },
    $executeRaw: fn(),
  };
  return { db, userId: fn(), peek: fn() };
});
vi.mock("@/server/db/prisma", () => ({ prisma: m.db }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: m.userId }));
vi.mock("@/server/auth/session-peek", () => ({ peekUserId: m.peek }));

import { authorizeBrandRoute } from "@/server/api/brand-route";
import { AccessDeniedError } from "@/server/auth/errors";

const params = () => Promise.resolve({ workspaceId: "w1", brandId: "b1" });
const request = (headers: Record<string, string> = {}) => new Request("http://localhost/api/v1/workspaces/w1/brands/b1/x", { headers });
const member = (userId: string, perms = ["brand.read", "content.create"]) => ({ id: `m-${userId}`, userId, role: "MEMBER", lastActiveAt: null, roleRef: { isSystem: false, slug: "custom", permissions: perms } });

beforeEach(() => {
  vi.clearAllMocks();
  m.peek.mockResolvedValue("u1");
  m.userId.mockResolvedValue("u1");
  m.db.workspaceMember.findUnique.mockImplementation(async ({ where }: { where: { workspaceId_userId: { userId: string } } }) => member(where.workspaceId_userId.userId));
  m.db.brand.findFirst.mockResolvedValue({ id: "b1", workspaceId: "w1", status: "ACTIVE" });
  m.db.brandMember.findFirst.mockResolvedValue(null);
  m.db.$executeRaw.mockReturnValue(Promise.resolve(1));
});

describe("authorizeBrandRoute with a session token", () => {
  it("starts the brand reads before the session check answers", async () => {
    let answer!: (id: string | null) => void;
    m.userId.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const pending = authorizeBrandRoute(request(), params(), "content.create");
    await vi.waitFor(() => expect(m.db.workspaceMember.findUnique).toHaveBeenCalled());
    expect(m.db.brand.findFirst).toHaveBeenCalled();
    answer("u1");
    await expect(pending).resolves.toMatchObject({ userId: "u1", workspaceId: "w1", brandId: "b1" });
    expect(m.db.workspaceMember.findUnique).toHaveBeenCalledTimes(1);
    expect(m.db.brandMember.findFirst).toHaveBeenCalledTimes(1);
  });

  it("records the member's activity once the session is valid", async () => {
    await authorizeBrandRoute(request(), params(), "content.create");
    expect(m.db.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("a revoked session is 401 and writes nothing", async () => {
    m.userId.mockResolvedValue(null);
    const res = await authorizeBrandRoute(request(), params(), "content.create");
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(401);
    await new Promise((r) => setTimeout(r, 10));
    expect(m.db.$executeRaw).not.toHaveBeenCalled();
  });

  it("401 wins over not-a-member, a wrong header and a failed read", async () => {
    m.userId.mockResolvedValue(null);
    m.db.workspaceMember.findUnique.mockResolvedValue(null);
    expect(((await authorizeBrandRoute(request(), params(), "content.create")) as Response).status).toBe(401);
    expect(((await authorizeBrandRoute(request({ "X-Workspace-Id": "w2" }), params(), "content.create")) as Response).status).toBe(401);
    m.db.brand.findFirst.mockRejectedValue(new Error("db down"));
    expect(((await authorizeBrandRoute(request(), params(), "content.create")) as Response).status).toBe(401);
    expect(m.db.$executeRaw).not.toHaveBeenCalled();
  });

  it("a session check that fails throws its own error and writes nothing", async () => {
    m.userId.mockRejectedValue(new Error("unverified"));
    m.db.workspaceMember.findUnique.mockResolvedValue(null);
    await expect(authorizeBrandRoute(request(), params(), "content.create")).rejects.toThrow("unverified");
    await new Promise((r) => setTimeout(r, 10));
    expect(m.db.$executeRaw).not.toHaveBeenCalled();
  });

  it("a valid session gets the same refusals, in the same order, as without a token", async () => {
    await expect(authorizeBrandRoute(request({ "X-Workspace-Id": "w2" }), params(), "content.create")).rejects.toThrow(new AccessDeniedError("Workspace header mismatch"));
    m.db.workspaceMember.findUnique.mockResolvedValue(null);
    await expect(authorizeBrandRoute(request(), params(), "content.create")).rejects.toThrow(new AccessDeniedError("Not a workspace member"));
    m.db.workspaceMember.findUnique.mockResolvedValue(member("u1"));
    m.db.brand.findFirst.mockResolvedValue(null);
    await expect(authorizeBrandRoute(request(), params(), "content.create")).rejects.toThrow(new AccessDeniedError("Brand not found in workspace"));
    m.db.brand.findFirst.mockResolvedValue({ id: "b1", workspaceId: "w1", status: "ACTIVE" });
    await expect(authorizeBrandRoute(request(), params(), "content.approve")).rejects.toThrow(new AccessDeniedError("Missing permission content.approve"));
  });

  it("a member refused for the brand is still recorded as active, as without a token", async () => {
    m.db.brand.findFirst.mockResolvedValue(null);
    await expect(authorizeBrandRoute(request(), params(), "content.create")).rejects.toThrow(new AccessDeniedError("Brand not found in workspace"));
    expect(m.db.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it("when the session names someone else, their own access is read and the token's is dropped", async () => {
    m.peek.mockResolvedValue("u-token");
    m.userId.mockResolvedValue("u2");
    m.db.workspaceMember.findUnique.mockImplementation(async ({ where }: { where: { workspaceId_userId: { userId: string } } }) =>
      where.workspaceId_userId.userId === "u2" ? member("u2", ["brand.read"]) : member("u-token"),
    );
    await expect(authorizeBrandRoute(request(), params(), "content.create")).rejects.toThrow(new AccessDeniedError("Missing permission content.create"));
    const scope = await authorizeBrandRoute(request(), params(), "brand.read");
    expect(scope).toMatchObject({ userId: "u2" });
    expect(m.db.workspaceMember.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { workspaceId_userId: { workspaceId: "w1", userId: "u2" } } }));
    // Only u2's member row is ever recorded as active.
    for (const [sql, id] of m.db.$executeRaw.mock.calls) expect([sql, id]).toEqual([expect.anything(), "m-u2"]);
  });

  it("without a token it reads after the session check, as before", async () => {
    m.peek.mockResolvedValue(null);
    m.userId.mockResolvedValue(null);
    await authorizeBrandRoute(request(), params(), "content.create");
    expect(m.db.workspaceMember.findUnique).not.toHaveBeenCalled();
  });
});
