import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  integrationConnection: { findMany: vi.fn(), findFirst: vi.fn() },
  brandProfile: { findFirst: vi.fn() },
  job: { findFirst: vi.fn() },
}));
const m = vi.hoisted(() => ({ authorize: vi.fn() }));

vi.mock("@/server/db/prisma", () => ({ prisma: db }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: m.authorize }));
vi.mock("@/server/jobs/runner", () => ({ kickIfDue: vi.fn(async () => {}), kickRunner: vi.fn() }));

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
  // catalogSource's pick: the store products are read from.
  db.integrationConnection.findFirst.mockResolvedValue(row("c2", "SHOPIFY"));
  db.brandProfile.findFirst.mockResolvedValue(null);
  db.job.findFirst.mockResolvedValue(null);
});
const shopOf = (body: { connections: { id: string }[] }, id = "c2") => body.connections.find((c) => c.id === id) as Record<string, unknown>;
const synced = (extra: object) => db.brandProfile.findFirst.mockResolvedValue({ catalogSync: { at: "2026-12-08T08:00:00.000Z", source: "SHOPIFY", count: 40, error: null, ...extra } });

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

  it("the Shopify row gets the last product sync's time and state when the sync read Shopify, and nothing else of it", async () => {
    as(MANAGER);
    synced({ walk: { cursor: "x" } });
    const body = await get();
    expect(db.brandProfile.findFirst).toHaveBeenCalledWith({ where: { workspaceId: "w1", brandId: "b1" }, select: { catalogSync: true } });
    const shop = shopOf(body);
    expect(shop).toMatchObject({ lastSyncAt: "2026-12-08T08:00:00.000Z", lastSyncState: "ok" });
    for (const k of ["count", "lastSyncOk", "syncRunning", "error", "reason"]) expect(shop).not.toHaveProperty(k);
    expect(JSON.stringify(body)).not.toContain("cursor");
    expect(body.connections.find((c: { provider: string }) => c.provider === "INSTAGRAM")).not.toHaveProperty("lastSyncAt");
  });

  it.each([
    ["partial", "Only part of the catalogue could be read, so no products were archived.", "incomplete"],
    ["partial", "Your store listed no products. We'll check again before removing any.", "incomplete"],
    ["shopify-refused", "Shopify refused", "failed"],
    ["failed", "The last sync couldn't read the products.", "failed"],
    [undefined, "An error stored before reasons were kept", "failed"],
  ])("a sync that ended %s (%s) reads %s, and the message is never sent", async (reason, error, state) => {
    as(MANAGER);
    synced({ error, reason });
    const body = await get();
    expect(shopOf(body).lastSyncState).toBe(state);
    expect(JSON.stringify(body)).not.toContain(error);
  });

  it("a sync from the website, not Shopify: no sync fields on the Shopify row", async () => {
    as(MANAGER);
    synced({ source: "WEBSITE" });
    const shop = shopOf(await get());
    expect(shop).not.toHaveProperty("lastSyncAt");
    expect(shop).not.toHaveProperty("lastSyncState");
  });

  it("only the store products are read from carries the status; another Shopify row shows none", async () => {
    as(MANAGER);
    db.integrationConnection.findMany.mockResolvedValue([row("c2", "SHOPIFY"), row("c3", "SHOPIFY")]);
    db.integrationConnection.findFirst.mockResolvedValue(row("c3", "SHOPIFY"));
    db.job.findFirst.mockResolvedValue({ id: "j1" });
    synced({ connectionId: "c3" });
    const body = await get();
    expect(shopOf(body, "c3")).toMatchObject({ lastSyncState: "ok", syncRunning: true });
    for (const k of ["lastSyncAt", "lastSyncState", "syncRunning"]) expect(shopOf(body, "c2")).not.toHaveProperty(k);
    expect(JSON.stringify(body)).not.toContain("connectionId");
  });

  it("a sync that read another store is not this row's status, whatever its time", async () => {
    as(MANAGER);
    db.integrationConnection.findMany.mockResolvedValue([row("c2", "SHOPIFY"), row("c3", "SHOPIFY")]);
    synced({ connectionId: "c3", error: "Shopify refused", reason: "shopify-refused" }); // products are now read from c2
    const body = await get();
    for (const id of ["c2", "c3"]) for (const k of ["lastSyncAt", "lastSyncState"]) expect(shopOf(body, id)).not.toHaveProperty(k);
  });

  it("the store the sync names carries it, also when the record is older than the row", async () => {
    as(MANAGER);
    synced({ connectionId: "c2", at: "2026-11-30T08:00:00.000Z" });
    expect(shopOf(await get())).toMatchObject({ lastSyncAt: "2026-11-30T08:00:00.000Z", lastSyncState: "ok" });
  });

  it("a record that names no store: shown for an only store, not when there are several", async () => {
    as(MANAGER);
    synced({});
    expect(shopOf(await get()).lastSyncState).toBe("ok");
    db.integrationConnection.findMany.mockResolvedValue([row("c2", "SHOPIFY"), row("c3", "SHOPIFY")]);
    const body = await get();
    for (const id of ["c2", "c3"]) expect(shopOf(body, id)).not.toHaveProperty("lastSyncAt");
  });

  it("a sync from before the store was connected is not its status", async () => {
    as(MANAGER);
    synced({ at: "2026-11-30T08:00:00.000Z" }); // the row was created on 2026-12-01
    const shop = shopOf(await get());
    expect(shop).not.toHaveProperty("lastSyncAt");
    expect(shop).not.toHaveProperty("lastSyncState");
  });

  it("a queued or running sync says so, also before any Shopify sync is on record", async () => {
    as(MANAGER);
    db.job.findFirst.mockResolvedValue({ id: "j1" });
    expect(shopOf(await get())).toMatchObject({ syncRunning: true });
    synced({ source: "WEBSITE" });
    expect(shopOf(await get()).syncRunning).toBe(true);
    synced({ at: "2026-11-30T08:00:00.000Z" });
    const shop = shopOf(await get());
    expect(shop.syncRunning).toBe(true);
    expect(shop).not.toHaveProperty("lastSyncAt");
  });

  it("someone who can't manage connections gets neither the Shopify and ad providers nor their rows", async () => {
    as(["brand.read", "inbox.read"]);
    db.integrationConnection.findMany.mockResolvedValue([row("c1", "INSTAGRAM"), row("c2", "SHOPIFY"), row("c4", "META_ADS"), row("c5", "GOOGLE_ADS")]);
    const body = await get();
    const listed = body.providers.map((p: { provider: string }) => p.provider);
    for (const p of ["SHOPIFY", "META_ADS", "GOOGLE_ADS"]) expect(listed).not.toContain(p);
    expect(listed).toContain("INSTAGRAM");
    expect(body.connections.map((c: { provider: string }) => c.provider)).toEqual(["INSTAGRAM"]);
    expect(db.job.findFirst).not.toHaveBeenCalled();
  });

  it("a manager gets every provider", async () => {
    as(MANAGER);
    const listed = (await get()).providers.map((p: { provider: string }) => p.provider);
    for (const p of ["SHOPIFY", "META_ADS", "GOOGLE_ADS", "INSTAGRAM"]) expect(listed).toContain(p);
  });
});
