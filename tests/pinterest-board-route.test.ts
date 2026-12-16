import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ findFirst: vi.fn(), limit: vi.fn(), create: vi.fn() }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: vi.fn(async () => ({ userId: "u1", workspaceId: "w1", brandId: "b1" })) }));
vi.mock("@/server/db/prisma", () => ({ prisma: { integrationConnection: { findFirst: db.findFirst } } }));
vi.mock("@/server/auth/rate-limit", () => ({ hitRateLimit: db.limit }));
vi.mock("@/server/services/connections", async () => ({
  accessToken: vi.fn(async () => "tok"),
  ReconnectNeeded: (await import("@/server/services/reconnect-needed")).ReconnectNeeded,
}));
vi.mock("@/server/integrations/publishers", async (orig) => ({ ...(await orig<object>()), createPinterestBoard: db.create }));

import { POST } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/[connectionId]/pinterest/boards/route";
import { accessToken } from "@/server/services/connections";
import { CredentialsUnavailable } from "@/server/services/reconnect-needed";
import { PublishRefused } from "@/server/integrations/publishers";
import { ProviderError } from "@/server/integrations/providers";

const call = (body: unknown) =>
  POST(new Request("http://x", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ workspaceId: "w1", brandId: "b1", connectionId: "c1" }) });

beforeEach(() => {
  db.findFirst.mockReset().mockResolvedValue({ id: "c1" });
  db.limit.mockReset().mockResolvedValue({ allowed: true });
  db.create.mockReset().mockResolvedValue({ id: "b9", name: "Kitchen" });
});

describe("POST pinterest/boards", () => {
  it("creates the board on an active connection of this brand", async () => {
    const res = await call({ name: "  Kitchen ", privacy: "SECRET" });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: "b9", name: "Kitchen" });
    expect(db.create).toHaveBeenCalledWith("tok", { name: "Kitchen", privacy: "SECRET" });
    expect(db.findFirst.mock.calls[0][0].where).toEqual({ id: "c1", workspaceId: "w1", brandId: "b1", provider: "PINTEREST", status: "ACTIVE" });
    expect(db.limit).toHaveBeenCalledWith("pin-board:u1", 20, 3_600_000);
  });

  it.each([{ name: "", privacy: "PUBLIC" }, { name: "x".repeat(51), privacy: "PUBLIC" }, { name: "K", privacy: "OPEN" }, null])("refuses %j", async (body) => {
    expect((await call(body)).status).toBe(422);
    expect(db.create).not.toHaveBeenCalled();
  });

  it("404 when the connection isn't this brand's active Pinterest", async () => {
    db.findFirst.mockResolvedValue(null);
    expect((await call({ name: "K", privacy: "PUBLIC" })).status).toBe(404);
  });

  it("429 past the hourly limit", async () => {
    db.limit.mockResolvedValue({ allowed: false });
    expect((await call({ name: "K", privacy: "PUBLIC" })).status).toBe(429);
    expect(db.create).not.toHaveBeenCalled();
  });

  it.each([
    [new PublishRefused("401 Authentication failed"), 409, /reconnect/],
    [new PublishRefused("429 slow down"), 429, /busy/],
    [new PublishRefused("403 Apps with Trial access may not create boards"), 422, /^Pinterest refused the board: Apps with Trial access/],
    [new PublishRefused("403 Apps with Trial access may not create boards", { status: 403, body: { code: 29, message: "Apps with Trial access may not create boards" } }), 422, /^Pinterest hasn't approved this app for live use yet \(Trial access\)/],
    [new ProviderError("503 platform error"), 502, /may have been made/],
    [new Error("The operation was aborted due to timeout"), 502, /may have been made/],
  ])("maps %s", async (err, status, detail) => {
    db.create.mockRejectedValue(err);
    const res = await call({ name: "K", privacy: "PUBLIC" });
    expect(res.status).toBe(status);
    expect((await res.json()).detail).toMatch(detail);
  });

  it.each([
    [new CredentialsUnavailable("keys-missing:PINTEREST"), 503, /can't be read right now/],
    [new ProviderError("The account's access couldn't be renewed just now"), 502, /Nothing was made/],
  ])("%s before anything is sent: never says a board may have been made, or to reconnect", async (err, status, detail) => {
    vi.mocked(accessToken).mockRejectedValueOnce(err);
    const res = await call({ name: "K", privacy: "PUBLIC" });
    expect(res.status).toBe(status);
    expect((await res.json()).detail).toMatch(detail);
    expect(db.create).not.toHaveBeenCalled();
  });
});
