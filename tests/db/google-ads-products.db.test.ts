import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));
const google = vi.hoisted(() => ({ fetchGoogleAdWindow: vi.fn(), fetchGoogleCampaigns: vi.fn() }));
vi.mock("@/server/data/google-ads", async (orig) => ({ ...(await orig<object>()), fetchGoogleAdWindow: google.fetchGoogleAdWindow, fetchGoogleCampaigns: google.fetchGoogleCampaigns }));

import type { DataSource } from "@prisma/client";
import { encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { ADS_ALERTS_JOB } from "@/server/ads/alerts";
import { PRODUCTS_EVERY_MS, refreshCampaignProducts } from "@/server/data/google-ads-products";
import { RETRY_WAITS_MS } from "@/server/data/google-ads";
import { runDataSync } from "@/server/data/sources";
import "@/server/data/google-ads-sync";

/**
 * The nightly products step against Postgres, Google stubbed at fetch (the fixtures by view and window): the throttle,
 * the stamps, kinds and calls, the charge, per-campaign picks, the cap, the replace, scope and logs.
 */
const fixture = (name: string) => JSON.parse(readFileSync(`tests/fixtures/google-ads/${name}`, "utf8"));
const ACCOUNT = "2223334444";
const SETTINGS = { currency: "EUR", reportsIn: "Europe/Paris", loginCustomerId: "9876543210" };
const KEY = "google-ads:ops-day";
let ws: string;
let source: DataSource;
let sourceB: DataSource;
let connA: string;
let calls: string[];
let answers: Partial<Record<"S30" | "S7" | "L30" | "L7", [number, unknown]>>;

function stubGoogle() {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const q: string = JSON.parse(String(init.body)).query;
    const k = `${/shopping_performance_view/.test(q) ? "S" : "L"}${/LAST_7_DAYS/.test(q) ? 7 : 30}` as "S30" | "S7" | "L30" | "L7";
    calls.push(k);
    const [status, body] = answers[k] ?? [200, fixture({ S30: "shopping-products-30.json", S7: "shopping-products-7.json", L30: "landing-pages-30.json", L7: "landing-pages-7.json" }[k])];
    return new Response(JSON.stringify(body), { status });
  }));
}
const charged = async () => (await prisma.rateLimitBucket.findUnique({ where: { key: KEY } }))?.count ?? 0;
const fresh = async (s: DataSource = source) => prisma.dataSource.findUniqueOrThrow({ where: { id: s.id } });
const settingsOf = async (s: DataSource = source) => (await fresh(s)).settings as Record<string, string>;
const rowsOf = (brandId = "gp-a") => prisma.adCampaignProduct.findMany({ where: { brandId }, orderBy: [{ campaignId: "asc" }, { cost30: "desc" }, { itemKey: "asc" }] });
const run = async (s: DataSource = source, now = new Date()) => refreshCampaignProducts(await fresh(s), now);
const campaign = (brandId: string, campaignId: string, objective: string, status: "ACTIVE" | "PAUSED" | "REMOVED" = "ACTIVE", accountId = ACCOUNT) =>
  prisma.adCampaign.create({ data: { workspaceId: ws, brandId, platform: "GOOGLE", accountId, campaignId, name: campaignId, status, platformStatus: "x", objective, readAt: new Date() } });
const oldRow = (brandId = "gp-a", campaignId = "222", accountId = ACCOUNT) =>
  prisma.adCampaignProduct.create({ data: {
    workspaceId: ws, brandId, platform: "GOOGLE", accountId, campaignId, source: "SHOPPING", itemKey: "old-key", currency: "EUR",
    cost30: "1.00", clicks30: 1, impressions30: 1, conversions30: "0", conversionValue30: "0", cost7: "0", clicks7: 0, impressions7: 0, conversions7: "0", conversionValue7: "0", readAt: new Date("2026-12-01T03:00:00Z"),
  } });
/** The array transactions (the replace), leaving out the charge's interactive one. */
const replaces = (tx: { mock: { calls: unknown[][] } }) => tx.mock.calls.map((c) => c[0]).filter((a): a is unknown[] => Array.isArray(a));
const shopRow = (cid: string, id: string, cost: number, impressions = 10) => ({ campaign: { id: cid }, segments: { productItemId: id, productTitle: `T ${id}` }, metrics: { costMicros: String(cost), clicks: "1", impressions: String(impressions) } });

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-google-products" } })).id;
  for (const id of ["gp-a", "gp-b"]) await prisma.brand.create({ data: { id, workspaceId: ws, slug: id, displayName: id } });
  const conn = (brandId: string) => prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId, provider: "GOOGLE_ADS", externalAccountId: `sub-${brandId}`, displayName: "ads@shop.test", scopes: [], encryptedCredentials: encryptCredentials({ accessToken: "ya29.test", refreshToken: "rt" }),
      credentialKeyVersion: 1, connectedByUserId: "u1", tokenExpiresAt: new Date(Date.now() + 365 * 86_400_000) },
  });
  connA = (await conn("gp-a")).id;
  source = await prisma.dataSource.create({ data: { workspaceId: ws, brandId: "gp-a", kind: "GOOGLE_ADS", connectionId: connA, externalId: ACCOUNT, label: "FR", settings: SETTINGS } });
  sourceB = await prisma.dataSource.create({ data: { workspaceId: ws, brandId: "gp-b", kind: "GOOGLE_ADS", connectionId: (await conn("gp-b")).id, externalId: ACCOUNT, label: "FR", settings: SETTINGS } });
  const H = "https://bois-chiffons.example";
  const p = (brandId: string, externalId: string, o: { sku?: string; url?: string } = {}) =>
    prisma.product.create({ data: { id: `${brandId}:${externalId}`, workspaceId: ws, brandId, source: "SHOPIFY", externalId, title: externalId, sku: o.sku ?? null, url: o.url ?? null } });
  for (const v of ["2001", "2002", "2003"]) await p("gp-a", `gid://shopify/ProductVariant/${v}`, { url: `${H}/products/oslo-chair` });
  await p("gp-a", "gid://shopify/ProductVariant/7001", { sku: "88001234", url: `${H}/products/linen-throw` });
  await p("gp-b", "gid://shopify/ProductVariant/8001", { sku: "88001234", url: `${H}/products/b-throw` });
});
beforeEach(async () => {
  vi.clearAllMocks();
  RETRY_WAITS_MS.splice(0, 2, 0, 0);
  vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  answers = {};
  stubGoogle();
  await prisma.adCampaignProduct.deleteMany({});
  await prisma.adCampaign.deleteMany({});
  await prisma.rateLimitBucket.deleteMany({});
  await prisma.job.deleteMany({});
  await prisma.integrationConnection.update({ where: { id: connA }, data: { status: "ACTIVE" } });
  for (const s of [source, sourceB]) await prisma.dataSource.update({ where: { id: s.id }, data: { settings: SETTINGS, externalId: ACCOUNT, syncedThrough: new Date(Date.now() - 3 * 86_400_000) } });
  google.fetchGoogleAdWindow.mockResolvedValue({ days: [], currency: "EUR", timeZone: "Europe/Paris" });
  google.fetchGoogleCampaigns.mockResolvedValue({ campaigns: null, stoppedReason: "failed" });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("refreshCampaignProducts: throttle and stamps", () => {
  it("a stamp within 20 hours means no call; the stamp is written before the read, even when the read fails", async () => {
    await campaign("gp-a", "111", "SEARCH");
    answers = { L30: [500, {}] };
    const now = new Date();
    await run(source, now);
    expect(calls).toEqual(["L30", "L30"]); // 1 retry
    expect((await settingsOf()).productsTriedAt).toBe(now.toISOString());
    calls = [];
    await run(source, new Date(now.getTime() + PRODUCTS_EVERY_MS - 60_000));
    expect(calls).toEqual([]);
    await run(source, new Date(now.getTime() + PRODUCTS_EVERY_MS + 1));
    expect(calls.length).toBeGreaterThan(0);
  });

  it("a refused or stopped first read leaves productsReadAt unset; a complete read sets it with the rows", async () => {
    await campaign("gp-a", "222", "SHOPPING");
    answers = { S7: [429, {}] };
    await run();
    expect((await settingsOf()).productsReadAt).toBeUndefined();
    await prisma.dataSource.update({ where: { id: source.id }, data: { settings: SETTINGS } });
    await prisma.rateLimitBucket.deleteMany({});
    await prisma.rateLimitBucket.create({ data: { key: KEY, count: 700, windowStart: new Date() } });
    await run();
    expect((await settingsOf()).productsReadAt).toBeUndefined();
    await prisma.rateLimitBucket.deleteMany({});
    await prisma.dataSource.update({ where: { id: source.id }, data: { settings: SETTINGS } });
    answers = {};
    const now = new Date();
    await run(source, now);
    const s = await settingsOf();
    expect(s.productsReadAt).toBe(now.toISOString());
    const rows = await rowsOf();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.readAt.toISOString() === now.toISOString())).toBe(true);
  });

  it("the stamp and the rows are one transaction: a failing replace leaves both as they were", async () => {
    await campaign("gp-a", "222", "SHOPPING");
    await oldRow();
    const err = Object.assign(new Error("insert failed for Oslo Chair — Oak shopify_fr_1001_2001"), { name: "PrismaClientKnownRequestError", code: "P2010" });
    const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
    const tx = vi.spyOn(prisma, "$transaction").mockImplementation(((arg: unknown, ...rest: unknown[]) => (Array.isArray(arg) ? Promise.reject(err) : real(arg, ...rest))) as never);
    await run();
    expect(replaces(tx)).toHaveLength(1);
    expect((await settingsOf()).productsReadAt).toBeUndefined();
    expect((await rowsOf()).map((r) => r.itemKey)).toEqual(["old-key"]);
    // Logs: the step, the error's name and Prisma code; never the message, a title or a key.
    const out = JSON.stringify([...(console.warn as unknown as ReturnType<typeof vi.fn>).mock.calls, ...(console.error as unknown as ReturnType<typeof vi.fn>).mock.calls]);
    expect(out).toContain("PrismaClientKnownRequestError");
    expect(out).toContain("P2010");
    for (const s of ["Oslo", "shopify_fr", "oslo", "insert failed", "http"]) expect(out).not.toContain(s);
  });

  it("no live campaigns: the account's rows are deleted and productsReadAt set, with no call", async () => {
    await campaign("gp-a", "222", "SHOPPING", "REMOVED");
    await oldRow();
    await run();
    expect(calls).toEqual([]);
    expect(await rowsOf()).toEqual([]);
    expect((await settingsOf()).productsReadAt).toBeTruthy();
    expect(await charged()).toBe(0);
  });
});

describe("refreshCampaignProducts: kinds, calls and the charge", () => {
  it.each([
    [["SEARCH"], ["L30", "L7"]],
    [["SHOPPING"], ["S30", "S7"]],
    [["SHOPPING", "SEARCH"], ["S30", "S7", "L30", "L7"]],
    [["PERFORMANCE_MAX"], ["S30", "S7", "L30", "L7"]],
  ])("campaigns %j make the calls %j, charged first under products", async (objectives, expected) => {
    for (const [i, o] of objectives.entries()) await campaign("gp-a", String(111 * (i + 1)), o);
    await run();
    expect(calls).toEqual(expected);
    expect(await charged()).toBe(expected.length);
    expect(await prisma.rateLimitBucket.findUnique({ where: { key: "google-ads:products-day:gp-a" } })).toMatchObject({ count: expected.length });
  });

  it("a revoked login stops before any charge or call", async () => {
    await campaign("gp-a", "222", "SHOPPING");
    await prisma.integrationConnection.update({ where: { id: connA }, data: { status: "REVOKED" } });
    await run();
    expect(calls).toEqual([]);
    expect(await prisma.rateLimitBucket.count()).toBe(0);
  });

  it("a refused charge keeps the old rows and makes no call, logged as products refused", async () => {
    await campaign("gp-a", "222", "SHOPPING");
    await oldRow();
    await prisma.rateLimitBucket.create({ data: { key: KEY, count: 699, windowStart: new Date() } });
    await run();
    expect(calls).toEqual([]);
    expect((await rowsOf()).map((r) => r.itemKey)).toEqual(["old-key"]);
    expect(JSON.stringify((console.warn as unknown as ReturnType<typeof vi.fn>).mock.calls)).toContain("products refused");
  });

  it("the 16th account in a workspace is refused and its old rows stay", async () => {
    await campaign("gp-a", "222", "SHOPPING");
    await oldRow();
    await prisma.rateLimitBucket.create({ data: { key: `google-ads:products-workspace-day:${ws}`, count: 60, windowStart: new Date() } });
    await run();
    expect(calls).toEqual([]);
    expect((await rowsOf()).map((r) => r.itemKey)).toEqual(["old-key"]);
  });
});

describe("refreshCampaignProducts: what is kept", () => {
  it("paused campaign 333's rows are kept; removed 444's are dropped; Shopping wins per campaign; links for a links-only campaign", async () => {
    await campaign("gp-a", "111", "SEARCH");
    await campaign("gp-a", "222", "SHOPPING");
    await campaign("gp-a", "333", "PERFORMANCE_MAX", "PAUSED");
    await campaign("gp-a", "444", "DISPLAY", "REMOVED");
    await run();
    const rows = await rowsOf();
    const by = (cid: string) => rows.filter((r) => r.campaignId === cid);
    expect(new Set(by("222").map((r) => r.source))).toEqual(new Set(["SHOPPING"])); // 222's landing row is ignored
    expect(by("222").some((r) => r.itemKey === "oslo-chair")).toBe(false);
    expect(by("333").map((r) => r.itemKey).sort()).toEqual(["shopify_fr_1001_2001", "shopify_fr_1009_2090"]);
    expect(by("444")).toEqual([]);
    expect(by("111").map((r) => [r.source, r.itemKey, r.cost30.toFixed(2)])).toEqual([
      ["URL", "oslo-chair", "6.00"], ["URL", "chaise-été", "0.90"], ["URL", "other-shop.example/products/oslo-chair", "0.70"],
    ]);
    // Matched against brand A's catalogue: variant ids, a SKU, an own-host handle; unknown and foreign stay null.
    const pid = (cid: string, key: string) => {
      const r = rows.find((x) => x.campaignId === cid && x.itemKey === key);
      return r ? r.productId : "missing";
    };
    expect(pid("222", "shopify_fr_1001_2002")).toBe("gp-a:gid://shopify/ProductVariant/2002");
    expect(pid("222", "88001234")).toBe("gp-a:gid://shopify/ProductVariant/7001");
    expect(pid("222", "zz-unknown-77")).toBeNull();
    expect(pid("111", "oslo-chair")).toBe("gp-a:gid://shopify/ProductVariant/2001");
    expect(pid("111", "other-shop.example/products/oslo-chair")).toBeNull();
    const oak = rows.find((r) => r.itemKey === "shopify_fr_1001_2001" && r.campaignId === "222")!;
    expect([oak.title, oak.currency, oak.cost30.toFixed(2), oak.cost7.toFixed(2), oak.clicks7, oak.conversions30.toFixed(2), oak.conversionValue30.toFixed(2)]).toEqual(["Oslo Chair — Oak", "EUR", "12.34", "3.10", 7, "2.00", "160.00"]);
    expect(rows.find((r) => r.source === "URL")!.title).toBeNull();
  });

  it("one campaign's top 200: by 30-day cost, then impressions, then key, with the cap after the pick", async () => {
    await campaign("gp-a", "222", "SHOPPING");
    await campaign("gp-a", "111", "SEARCH");
    // 250 products: 60 at each of four costs and 10 at the fifth; the cut falls inside the fourth, where impressions
    // 1..10 repeat, so keys break the rest.
    const many = Array.from({ length: 250 }, (_, i) => shopRow("222", `k${String(i).padStart(3, "0")}`, (5 - Math.floor(i / 60)) * 1_000_000, 1 + (i % 10)));
    answers = { S30: [200, [{ results: many }]], S7: [200, [{ results: [] }]] };
    await run();
    const kept = (await rowsOf()).filter((r) => r.campaignId === "222");
    expect(kept).toHaveLength(200);
    const expected = many
      .map((r) => ({ key: r.segments.productItemId, cost: Number(r.metrics.costMicros), imp: Number(r.metrics.impressions) }))
      .sort((a, b) => b.cost - a.cost || b.imp - a.imp || a.key.localeCompare(b.key))
      .slice(0, 200)
      .map((r) => r.key);
    const order = [...kept].sort((a, b) => b.cost30.comparedTo(a.cost30) || b.impressions30 - a.impressions30 || (a.itemKey < b.itemKey ? -1 : 1)).map((r) => r.itemKey);
    expect(order).toEqual(expected);
    expect(kept.some((r) => r.cost30.toFixed(2) === "1.00")).toBe(false);
    // 111 picked its own (landing) rows: the cap is per campaign.
    expect((await rowsOf()).filter((r) => r.campaignId === "111").length).toBeGreaterThan(0);
  });

  it("the replace is one transaction of 3 statements; other accounts and brands are untouched", async () => {
    await campaign("gp-a", "222", "SHOPPING");
    await oldRow("gp-a", "222", "9998887777");
    await oldRow("gp-b", "222", ACCOUNT);
    await oldRow();
    const tx = vi.spyOn(prisma, "$transaction");
    await run();
    expect(replaces(tx).map((ops) => ops.length)).toEqual([3]);
    expect((await rowsOf()).filter((r) => r.itemKey === "old-key").map((r) => r.accountId)).toEqual(["9998887777"]);
    expect((await rowsOf("gp-b")).map((r) => r.itemKey)).toEqual(["old-key"]);
  });

  it("with no rows left the replace is 2 statements", async () => {
    await campaign("gp-a", "222", "SHOPPING");
    answers = { S30: [200, [{ results: [] }]], S7: [200, [{ results: [] }]] };
    const tx = vi.spyOn(prisma, "$transaction");
    await run();
    expect(replaces(tx).map((ops) => ops.length)).toEqual([2]);
    expect((await settingsOf()).productsReadAt).toBeTruthy();
  });

  it("brand B in the same workspace (same SKU, its own rows for the same account id): A's run leaves B's rows and never points at B's product", async () => {
    await campaign("gp-a", "222", "SHOPPING");
    await oldRow("gp-b", "222", ACCOUNT);
    await run(source);
    expect((await rowsOf("gp-b")).map((r) => r.itemKey)).toEqual(["old-key"]);
    const a = await rowsOf("gp-a");
    expect(a.some((r) => r.productId?.startsWith("gp-b:"))).toBe(false);
    expect(a.find((r) => r.itemKey === "88001234")!.productId).toBe("gp-a:gid://shopify/ProductVariant/7001");
  });

  it("a source switched to another account during the read: the stamp updates nothing, so productsReadAt stays unset", async () => {
    await campaign("gp-a", "222", "SHOPPING");
    const stale = await fresh();
    await prisma.dataSource.update({ where: { id: source.id }, data: { externalId: "1112223333" } });
    await refreshCampaignProducts(stale, new Date());
    expect((await settingsOf()).productsReadAt).toBeUndefined();
  });
});

describe("afterRun", () => {
  const lease = { jobId: "no-job", leasedBy: null };
  const payload = () => ({ dataSourceId: source.id, workspaceId: ws, brandId: "gp-a", kind: "GOOGLE_ADS", mode: "daily" });
  const alerts = () => prisma.job.count({ where: { type: ADS_ALERTS_JOB } });

  it("runs the products step after the campaign read; the alerts job still runs when the step fails", async () => {
    await campaign("gp-a", "222", "SHOPPING");
    await runDataSync(payload(), lease);
    expect(calls).toEqual(["S30", "S7"]);
    expect(await alerts()).toBe(1);
    await prisma.job.deleteMany({});
    await prisma.dataSource.update({ where: { id: source.id }, data: { settings: SETTINGS, syncedThrough: new Date(Date.now() - 3 * 86_400_000) } });
    vi.spyOn(prisma.adCampaign, "findMany").mockRejectedValueOnce(new Error("db down"));
    await runDataSync(payload(), lease);
    expect(await alerts()).toBe(1);
  });

  it("the switch off: no call", async () => {
    await campaign("gp-a", "222", "SHOPPING");
    vi.stubEnv("GOOGLE_ADS_ENABLED", "false");
    await runDataSync(payload(), lease);
    expect(calls).toEqual([]);
  });
});
