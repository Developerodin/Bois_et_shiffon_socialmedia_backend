import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  integrationConnection: { findMany: vi.fn() },
  brandProfile: { findFirst: vi.fn() },
}));
const m = vi.hoisted(() => ({ authorize: vi.fn() }));

vi.mock("@/server/db/prisma", () => ({ prisma: db }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: m.authorize }));

import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/route";

const at = new Date("2026-12-01T10:00:00Z");
const row = (id: string, provider: string) => ({
  id, provider, displayName: `${provider} account`, status: "ACTIVE", lastError: null, tokenExpiresAt: null,
  createdAt: at, updatedAt: new Date("2026-12-03T09:00:00Z"), workspaceId: "w1", brandId: "b1",
  encryptedCredentials: "sealed", externalAccountId: "ext-1", scopes: ["a"], connectedByUserId: "u1", credentialKeyVersion: 1,
  metadata: null,
});
const as = (perms: string[]) => m.authorize.mockResolvedValue({ workspaceId: "w1", brandId: "b1", userId: "u1", perms: new Set(perms) });
const get = async () => (await GET(new Request("http://x/api"), { params: Promise.resolve({ workspaceId: "w1", brandId: "b1" }) })).json();
const MANAGER = ["brand.read", "integrations.manage"];

beforeEach(() => {
  vi.clearAllMocks();
  db.integrationConnection.findMany.mockResolvedValue([row("c1", "INSTAGRAM"), row("c2", "SHOPIFY")]);
  db.brandProfile.findFirst.mockResolvedValue(null);
});

describe("GET connections", () => {
  it("each connection carries only the whitelisted keys, with updatedAt", async () => {
    as(["brand.read", "integrations.manage"]);
    db.integrationConnection.findMany.mockResolvedValue([row("c1", "INSTAGRAM")]);
    const body = await get();
    expect(Object.keys(body.connections[0]).sort()).toEqual(
      ["connectedAt", "displayName", "id", "lastError", "provider", "status", "tokenExpiresAt", "updatedAt"].sort(),
    );
    expect(body.connections[0].updatedAt).toBe("2026-12-03T09:00:00.000Z");
    const text = JSON.stringify(body);
    for (const k of ["encryptedCredentials", "externalAccountId", "scopes", "connectedByUserId", "credentialKeyVersion"]) expect(text).not.toContain(k);
  });

  it("no profile read when no Shopify row is shown", async () => {
    as(MANAGER);
    db.integrationConnection.findMany.mockResolvedValue([row("c1", "INSTAGRAM")]);
    await get();
    expect(db.brandProfile.findFirst).not.toHaveBeenCalled();
  });

  it("a non-manager never gets Shopify rows, and nothing reads the profile", async () => {
    as(["brand.read", "publish.execute"]);
    const body = await get();
    expect(body.connections.map((c: { provider: string }) => c.provider)).toEqual(["INSTAGRAM"]);
    expect(db.brandProfile.findFirst).not.toHaveBeenCalled();
  });

  it("Shopify rows get the last product sync time and outcome when the sync read Shopify, and nothing else of it", async () => {
    as(MANAGER);
    db.brandProfile.findFirst.mockResolvedValue({ catalogSync: { at: "2026-12-08T08:00:00.000Z", source: "SHOPIFY", count: 40, error: null, walk: { cursor: "x" } } });
    const body = await get();
    expect(db.brandProfile.findFirst).toHaveBeenCalledWith({ where: { workspaceId: "w1", brandId: "b1" }, select: { catalogSync: true } });
    const shop = body.connections.find((c: { provider: string }) => c.provider === "SHOPIFY");
    expect(shop).toMatchObject({ lastSyncAt: "2026-12-08T08:00:00.000Z", lastSyncOk: true });
    expect(shop).not.toHaveProperty("count");
    expect(JSON.stringify(body)).not.toContain("cursor");
    expect(body.connections.find((c: { provider: string }) => c.provider === "INSTAGRAM")).not.toHaveProperty("lastSyncAt");
  });

  it("a failed Shopify sync: lastSyncOk false", async () => {
    as(MANAGER);
    db.brandProfile.findFirst.mockResolvedValue({ catalogSync: { at: "2026-12-08T08:00:00.000Z", source: "SHOPIFY", count: 0, error: "Shopify refused" } });
    const shop = (await get()).connections.find((c: { provider: string }) => c.provider === "SHOPIFY");
    expect(shop.lastSyncOk).toBe(false);
  });

  it("a sync from the website, not Shopify: no sync fields on the Shopify row", async () => {
    as(MANAGER);
    db.brandProfile.findFirst.mockResolvedValue({ catalogSync: { at: "2026-12-08T08:00:00.000Z", source: "WEBSITE", count: 3, error: null } });
    const shop = (await get()).connections.find((c: { provider: string }) => c.provider === "SHOPIFY");
    expect(shop).not.toHaveProperty("lastSyncAt");
    expect(shop).not.toHaveProperty("lastSyncOk");
  });
});
