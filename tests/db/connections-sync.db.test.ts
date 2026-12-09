import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ perms: new Set<string>() }));
vi.mock("@/server/jobs/runner", () => ({ kickIfDue: vi.fn(async () => {}), kickRunner: vi.fn() }));
vi.mock("@/server/api/brand-route", () => ({
  authorizeBrandRoute: vi.fn(async () => ({ userId: "u1", workspaceId: ws, brandId: B, perms: auth.perms, clientReviewer: false })),
}));

import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { SYSTEM_ROLES } from "@/server/auth/permissions.catalog";
import { CATALOG_SYNC_JOB, catalogSource } from "@/server/catalog/sync";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/route";

/** GET connections against Postgres: which Shopify row carries the product sync status, and what a non-manager is sent. */
let ws: string;
const B = "cs-a";
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const roleKeys = (slug: string) => new Set<string>(SYSTEM_ROLES.find((r) => r.slug === slug)!.permissions);
type Row = { id: string; provider: string; lastSyncAt?: string; lastSyncState?: string; syncRunning?: boolean };
const get = async () =>
  (await (await GET(new Request("http://x"), { params: Promise.resolve({ workspaceId: "w", brandId: "b" }) })).json()) as {
    providers: { provider: string }[];
    connections: Row[];
  };
const connect = (provider: "SHOPIFY" | "INSTAGRAM" | "META_ADS", account: string, status: "ACTIVE" | "ERROR", createdDaysAgo: number) =>
  prisma.integrationConnection.create({
    data: {
      workspaceId: ws, brandId: B, provider, externalAccountId: account, displayName: account, scopes: [], encryptedCredentials: null,
      credentialKeyVersion: 1, status, connectedByUserId: "u1", createdAt: ago(createdDaysAgo),
    },
  });
const synced = (daysAgo: number, extra: object = {}) =>
  prisma.brandProfile.update({
    where: { brandId: B },
    data: { catalogSync: { at: ago(daysAgo).toISOString(), source: "SHOPIFY", count: 12, error: null, reason: null, ...extra } },
  });
const SYNC_KEYS = ["lastSyncAt", "lastSyncState", "syncRunning"];

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-connections-sync" } })).id;
  await prisma.brand.create({ data: { id: B, workspaceId: ws, slug: B, displayName: B } });
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: B } });
});
beforeEach(async () => {
  auth.perms = roleKeys("manager");
  await prisma.job.deleteMany({});
  await prisma.integrationConnection.deleteMany({});
  await prisma.brandProfile.update({ where: { brandId: B }, data: { catalogSync: Prisma.DbNull } });
});

describe("GET connections: the product sync status", () => {
  it("an old store in error beside a new working one: only the working one, and never a sync from before it was connected", async () => {
    const old = await connect("SHOPIFY", "old.myshopify.com", "ERROR", 30);
    const fresh = await connect("SHOPIFY", "new.myshopify.com", "ACTIVE", 1);
    await synced(3); // read the old store, two days before the new one was connected
    let rows = (await get()).connections;
    for (const id of [old.id, fresh.id]) for (const k of SYNC_KEYS) expect(rows.find((r) => r.id === id)).not.toHaveProperty(k);

    await synced(0.5, { connectionId: fresh.id, error: "Only part of the catalogue could be read, so no products were archived.", reason: "partial" });
    rows = (await get()).connections;
    expect(rows.find((r) => r.id === fresh.id)).toMatchObject({ lastSyncState: "incomplete" });
    for (const k of SYNC_KEYS) expect(rows.find((r) => r.id === old.id)).not.toHaveProperty(k);
  });

  it("two working stores: the row is the one the sync reads (catalogSource)", async () => {
    await connect("SHOPIFY", "a.myshopify.com", "ACTIVE", 20);
    await connect("SHOPIFY", "b.myshopify.com", "ACTIVE", 10);
    const picked = await catalogSource({ workspaceId: ws, brandId: B });
    await synced(1, { connectionId: picked.source === "SHOPIFY" ? picked.shop.id : "none" });
    const withSync = (await get()).connections.filter((r) => r.lastSyncAt);
    expect(withSync.map((r) => r.id)).toEqual([picked.source === "SHOPIFY" ? picked.shop.id : "none"]);
    expect(withSync[0].lastSyncState).toBe("ok");
  });

  it("two working stores, the sync reads the newer one and is refused: the older one never says failed", async () => {
    const a = await connect("SHOPIFY", "a.myshopify.com", "ACTIVE", 20);
    const b = await connect("SHOPIFY", "b.myshopify.com", "ACTIVE", 10);
    expect(((await catalogSource({ workspaceId: ws, brandId: B })) as { shop: { id: string } }).shop.id).toBe(b.id);
    // What a refused run leaves: the record names the store it read, and that store needs a reconnect.
    await synced(0, { connectionId: b.id, count: 0, error: "Shopify refused the request.", reason: "shopify-refused" });
    await prisma.integrationConnection.update({ where: { id: b.id }, data: { status: "ERROR", lastError: "Shopify refused the request." } });
    expect(((await catalogSource({ workspaceId: ws, brandId: B })) as { shop: { id: string } }).shop.id).toBe(a.id);
    const rows = (await get()).connections;
    for (const k of ["lastSyncAt", "lastSyncState"]) expect(rows.find((r) => r.id === a.id)).not.toHaveProperty(k);
    expect(JSON.stringify(rows)).not.toContain("failed");

    // The same with a record from before the store was kept in it: several stores, so no line rather than a guess.
    await synced(0, { count: 0, error: "Shopify refused the request.", reason: "shopify-refused" });
    expect(JSON.stringify((await get()).connections)).not.toContain("lastSyncState");
  });

  it("a queued sync reads running on a store with no sync on record yet, and stops when the job is done", async () => {
    const shop = await connect("SHOPIFY", "a.myshopify.com", "ACTIVE", 0);
    const job = await prisma.job.create({ data: { type: CATALOG_SYNC_JOB, workspaceId: ws, brandId: B, payload: {} } });
    let row = (await get()).connections.find((r) => r.id === shop.id)!;
    expect(row.syncRunning).toBe(true);
    expect(row).not.toHaveProperty("lastSyncAt");

    await prisma.job.update({ where: { id: job.id }, data: { status: "COMPLETED" } });
    await synced(0, { error: "Shopify refused the request.", reason: "shopify-refused" });
    row = (await get()).connections.find((r) => r.id === shop.id)!;
    expect(row).not.toHaveProperty("syncRunning");
    expect(row.lastSyncState).toBe("failed");
  });

  it("without integrations.manage: no Shopify or ad providers and none of their rows", async () => {
    await connect("SHOPIFY", "a.myshopify.com", "ACTIVE", 5);
    await connect("META_ADS", "act_1", "ACTIVE", 5);
    const ig = await connect("INSTAGRAM", "@shop", "ACTIVE", 5);
    auth.perms = new Set(["brand.read", "inbox.read"]);
    const body = await get();
    const listed = body.providers.map((p) => p.provider);
    for (const p of ["SHOPIFY", "META_ADS", "GOOGLE_ADS"]) expect(listed).not.toContain(p);
    expect(body.connections.map((r) => r.id)).toEqual([ig.id]);

    auth.perms = roleKeys("manager");
    expect((await get()).providers.map((p) => p.provider)).toEqual(expect.arrayContaining(["SHOPIFY", "META_ADS", "GOOGLE_ADS"]));
  });
});
