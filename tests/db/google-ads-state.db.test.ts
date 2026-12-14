// Shapes from Google's v26 docs (tests/fixtures/google-ads, built from the docs, not recorded).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import accessible from "../fixtures/google-ads/accessible-customers.json";
import direct from "../fixtures/google-ads/customer-client-direct.json";
import manager from "../fixtures/google-ads/customer-client-manager.json";
import subManager from "../fixtures/google-ads/customer-client-sub-manager.json";
import customer from "../fixtures/google-ads/customer.json";

const auth = vi.hoisted(() => ({ perms: new Set<string>(), brandId: "ga-a", userId: "u1" }));
vi.mock("@/server/api/brand-route", async () => {
  const { AccessDeniedError } = await import("@/server/auth/errors");
  return {
    authorizeBrandRoute: vi.fn(async (_r: Request, _p: unknown, key: string) => {
      if (!auth.perms.has(key)) throw new AccessDeniedError(`Missing permission ${key}`);
      return { userId: auth.userId, workspaceId: ws, brandId: auth.brandId, perms: auth.perms, clientReviewer: false };
    }),
  };
});
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));

import type { IntegrationConnection, Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { encryptCredentials } from "@/server/crypto/credentials";
import { DATA_SYNC_JOB } from "@/server/data/sources";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { BRAND_LIMITS } from "@/server/integrations/google-ads-budget";
import { GET as accounts } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/google-ads/accounts/route";
import { PUT as choose } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/data-sources/google-ads/route";

/**
 * Choosing a Google Ads account against Postgres: the source, its backfill chain, switching accounts, and the routes'
 * permission, brand and switch rules. Google is a stub answering from the fixtures; the token is far from expiry, so
 * nothing refreshes.
 */
let ws: string;
let conn: IntegrationConnection;
let other: IntegrationConnection;
const params = Promise.resolve({ workspaceId: "w", brandId: "b" });
const seeds: Record<string, unknown> = { "1234567890": direct, "9876543210": manager, "5550001111": subManager };
let fetches: string[];

function google() {
  fetches = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    fetches.push(url);
    if (url.endsWith(":listAccessibleCustomers")) return Response.json(accessible);
    const id = /customers\/(\d{10})\//.exec(url)![1];
    const query = JSON.parse(String(init.body)).query as string;
    if (query.includes("FROM customer_client")) return Response.json(seeds[id]);
    const c = JSON.parse(JSON.stringify(customer));
    if (id === "2223334444") Object.assign(c[0].results[0].customer, { id, currencyCode: "GBP", timeZone: "Europe/London" });
    return Response.json(c);
  }));
}
const list = (connectionId = conn.id, extra = "") => accounts(new Request(`http://x/api/google-ads/accounts?connectionId=${connectionId}${extra}`), { params });
const put = (body: unknown) => choose(new Request("http://x/api/data-sources/google-ads", { method: "PUT", body: JSON.stringify(body) }), { params });
const sources = () => prisma.dataSource.findMany({ where: { brandId: "ga-a", kind: "GOOGLE_ADS" }, orderBy: { createdAt: "asc" } });
const jobs = () => prisma.job.findMany({ where: { type: DATA_SYNC_JOB } });

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-google-ads-state" } })).id;
  for (const id of ["ga-a", "ga-b"]) await prisma.brand.create({ data: { id, workspaceId: ws, slug: id, displayName: id } });
  const data = (brandId: string) => ({
    workspaceId: ws, brandId, provider: "GOOGLE_ADS" as const, externalAccountId: `sub-${brandId}`, displayName: "ads@shop.test", scopes: ["openid", "email", "https://www.googleapis.com/auth/adwords"],
    encryptedCredentials: encryptCredentials({ accessToken: "ya29.test", refreshToken: "rt" }), credentialKeyVersion: 1, connectedByUserId: "u1",
    tokenExpiresAt: new Date(Date.now() + 365 * 86_400_000),
  });
  conn = await prisma.integrationConnection.create({ data: data("ga-a") });
  other = await prisma.integrationConnection.create({ data: data("ga-b") });
});
beforeEach(async () => {
  vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
  await prisma.dataSource.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.rateLimitBucket.deleteMany({});
  await prisma.transientEntry.deleteMany({});
  auth.perms = new Set(["integrations.manage", "ads.read"]);
  auth.brandId = "ga-a";
  google();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Google Ads picker routes", () => {
  it("lists the login's accounts once, then from the cache; a refresh within the minute reads nothing", async () => {
    const res = await list();
    expect(res.status).toBe(200);
    expect((await res.json()).accounts.map((a: { id: string; viaManager: string | null }) => [a.id, a.viaManager])).toEqual([
      ["2223334444", "9876543210"], ["1234567890", null], ["6667778888", "9876543210"],
    ]);
    expect(fetches).toHaveLength(4);
    await list();
    expect(fetches).toHaveLength(4);
    await list(conn.id, "&refresh=1");
    expect(fetches).toHaveLength(4);
  });

  it("the brand's daily picker budget: a list read is charged 31 calls; past the daily cap the next read is refused and adds nothing, so choosing still works", async () => {
    await hitRateLimit("google-ads:picker-day:ga-a", BRAND_LIMITS.picker, 86_400_000, BRAND_LIMITS.picker - 40);
    expect((await list()).status).toBe(200); // cap - 40 + 31
    expect(fetches).toHaveLength(4);
    const cached = await prisma.transientEntry.findMany({});
    await prisma.transientEntry.deleteMany({});
    const res = await list();
    expect(res.status).toBe(429);
    expect(fetches).toHaveLength(4);
    expect(await prisma.rateLimitBucket.findUnique({ where: { key: "google-ads:picker-day:ga-a" } })).toMatchObject({ count: BRAND_LIMITS.picker - 9 });
    await prisma.transientEntry.createMany({ data: cached as Prisma.TransientEntryCreateManyInput[] });
    await prisma.rateLimitBucket.deleteMany({ where: { key: { startsWith: "google-ads:accounts:" } } }); // 3 picker calls a minute
    expect((await put({ connectionId: conn.id, customerId: "1234567890" })).status).toBe(200);
  });

  it("choose → one source and one backfill chain; again → no second chain; another → the first OFF, its windows gone", async () => {
    await list();
    const res = await put({ connectionId: conn.id, customerId: "2223334444" });
    expect(res.status).toBe(200);
    expect((await res.json()).source).toMatchObject({ kind: "GOOGLE_ADS", status: "ACTIVE", reportsInZone: "Europe/London" });
    const [s] = await sources();
    expect(s).toMatchObject({ externalId: "2223334444", connectionId: conn.id, label: "Client Shop UK", settings: expect.objectContaining({ currency: "GBP", reportsIn: "Europe/London", loginCustomerId: "9876543210" }) });
    let queued = await jobs();
    expect(queued).toHaveLength(1);
    const p = queued[0].payload as { from: string; to: string; end: string };
    expect((Date.parse(p.to) - Date.parse(p.from)) / 86_400_000 + 1).toBe(30);
    expect((Date.parse(p.end) - Date.parse(p.from)) / 86_400_000 + 1).toBe(180);
    expect(JSON.stringify(queued)).not.toContain("ya29");

    await put({ connectionId: conn.id, customerId: "2223334444" });
    expect(await jobs()).toHaveLength(1);
    expect(await sources()).toHaveLength(1);
    await prisma.rateLimitBucket.deleteMany({}); // 3 picker calls a minute

    await put({ connectionId: conn.id, customerId: "1234567890" });
    const both = await sources();
    expect(both.map((x) => [x.externalId, x.status])).toEqual([["2223334444", "OFF"], ["1234567890", "ACTIVE"]]);
    expect(both[1].settings).not.toHaveProperty("loginCustomerId");
    queued = await jobs();
    expect(queued.map((j) => (j.payload as { dataSourceId: string }).dataSourceId)).toEqual([both[1].id]);
  });

  it("an account not in the list, a manager id in the body, a bad id: refused, nothing saved", async () => {
    await list();
    expect((await put({ connectionId: conn.id, customerId: "9876543210" })).status).toBe(409); // a manager: not offered
    expect((await put({ connectionId: conn.id, customerId: "123-456-7890" })).status).toBe(422);
    expect((await put({ connectionId: conn.id, customerId: "1234567890", loginCustomerId: "1111111111" })).status).toBe(422);
    expect(await sources()).toHaveLength(0);
  });

  it("another brand's connection → 404; without integrations.manage → 403; switched off → 404; no Google call", async () => {
    fetches = [];
    expect((await list(other.id)).status).toBe(404);
    expect((await put({ connectionId: other.id, customerId: "1234567890" })).status).toBe(404);
    auth.perms = new Set(["ads.read"]);
    expect((await list()).status).toBe(403);
    expect((await put({ connectionId: conn.id, customerId: "1234567890" })).status).toBe(403);
    auth.perms = new Set(["integrations.manage"]);
    vi.stubEnv("GOOGLE_ADS_ENABLED", "");
    expect((await list()).status).toBe(404);
    expect((await put({ connectionId: conn.id, customerId: "1234567890" })).status).toBe(404);
    expect(fetches).toEqual([]);
    expect(await sources()).toHaveLength(0);
  });
});
