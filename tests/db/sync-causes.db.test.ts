import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mcpCatalog = vi.hoisted(() => vi.fn());
vi.mock("@/server/shopify/catalog-mcp", async (orig) => ({ ...(await orig<object>()), mcpCatalog }));

import { Prisma, type IntegrationProvider } from "@prisma/client";
import "@/server/jobs/runner"; // registers every kind's runner
import { record, runCatalogSync, type Note } from "@/server/catalog/sync";
import { encryptCredentials } from "@/server/crypto/credentials";
import { turnOnShopifyOrders } from "@/server/data/shopify-orders-sync";
import { listDataSources, registerSync, runDataSync, type SyncRunner } from "@/server/data/sources";
import { prisma } from "@/server/db/prisma";
import { CatalogMcpError } from "@/server/shopify/catalog-mcp";
import { liveFaults } from "@/server/services/our-faults";
import { saveConnections } from "@/server/services/connections";
import { KnownFailure, ReconnectNeeded } from "@/server/services/reconnect-needed";
import { DATA_SYNC_ERRORS, type AccountProblemId, type DataSourceKind } from "@/shared";

/** Why a sync failed: carried from the run to the stored result and the answer, beside a `reason` that never changes. */
let ws: string;
const scope = () => ({ workspaceId: ws, brandId: "sc-a" });
const add = (provider: IntegrationProvider, token = "tok") =>
  prisma.integrationConnection.create({
    data: { ...scope(), provider, externalAccountId: `${provider}-1`, displayName: "owner@shop.test", scopes: [], credentialKeyVersion: 1, connectedByUserId: "u1", encryptedCredentials: encryptCredentials({ accessToken: token }, 1) },
  });
const source = (kind: DataSourceKind, extra: object = {}) => prisma.dataSource.create({ data: { ...scope(), kind, externalId: "x", ...extra } });
const run = (s: { id: string; kind: DataSourceKind }) =>
  runDataSync({ dataSourceId: s.id, ...scope(), kind: s.kind, mode: "manual" }, { jobId: "j1", token: "t", signal: new AbortController().signal } as never).then(() => null, (e: Error) => e);
const stored = async (id: string) => (await prisma.dataSource.findUniqueOrThrow({ where: { id } })).lastResult as Record<string, unknown>;
/** An Instagram post of yesterday, due a read. */
async function post(connectionId: string) {
  const item = await prisma.contentItem.create({ data: { ...scope(), title: "P", channel: "INSTAGRAM_POST" } });
  const at = new Date(Date.now() - 24 * 3_600_000);
  await prisma.publicationAttempt.create({
    data: { ...scope(), contentItemId: item.id, contentVersionId: `v-${item.id}`, packageHash: "h", connectionId, provider: "INSTAGRAM", target: {}, status: "PUBLISHED", runAt: at, publishedAt: at, externalId: `e-${item.id}`, createdByUserId: "u1" },
  });
}

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-sync-causes" } })).id;
  await prisma.brand.create({ data: { id: "sc-a", workspaceId: ws, slug: "sc-a", displayName: "A" } });
  await prisma.brandProfile.create({ data: scope() });
});
beforeEach(async () => {
  await prisma.publicationAttempt.deleteMany();
  await prisma.postMetric.deleteMany();
  await prisma.contentItem.deleteMany();
  await prisma.dataSource.deleteMany();
  await prisma.job.deleteMany();
  await prisma.integrationConnection.deleteMany();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a data source's cause", () => {
  /** A kind's runner replaced for the case. */
  const as = (runner: SyncRunner) => registerSync("SHOPIFY_QUOTES", runner);

  it.each<[string, SyncRunner, string, AccountProblemId | undefined, string]>([
    ["a known failure", async () => { throw new KnownFailure("x", "shopify-frozen"); }, "failed", "shopify-frozen", "This Shopify store is frozen because of an unpaid bill."],
    ["an unknown failure", async () => { throw new Error("secret provider text"); }, "failed", undefined, DATA_SYNC_ERRORS.failed],
    ["no answer", async () => { throw new TypeError("fetch failed"); }, "failed", "provider-down", "Your store didn't answer. We try again by ourselves."],
    ["a refusal that isn't the token's", async () => { throw new ReconnectNeeded("x", "shopify-locked"); }, "reconnect", "shopify-locked", "Shopify has blocked or locked this store."],
    ["a refused token", async () => { throw new ReconnectNeeded("x"); }, "reconnect", undefined, DATA_SYNC_ERRORS.reconnect],
    ["a returned cause", async () => ({ count: 0, reason: "permission", cause: "shopify-permission" }), "permission", "shopify-permission", "The Shopify app isn't allowed to read this."],
    ["busy", async () => ({ count: 1, reason: "rate_limited" }), "rate_limited", "provider-busy", "Your store asked us to slow down. The next sync carries on from here."],
    ["still loading", async () => ({ count: 1, reason: "partial" }), "partial", undefined, DATA_SYNC_ERRORS.partial],
  ])("%s", async (_name, runner, reason, cause, error) => {
    as(runner);
    const s = await source("SHOPIFY_QUOTES");
    await run(s);
    const last = await stored(s.id);
    expect(last).toMatchObject({ reason, error });
    expect(last.cause).toBe(cause);
    const [sent] = await listDataSources(scope(), new Set(["crm.manage"]));
    expect(sent.lastResult).toMatchObject({ reason, error });
    expect(sent.lastResult!.cause).toBe(cause);
  });

  it("our own deadline passing isn't the provider's silence", async () => {
    const late = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(late));
    as(async () => { throw late; });
    const s = await source("SHOPIFY_QUOTES");
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason: "failed", error: DATA_SYNC_ERRORS.failed });
    expect(await stored(s.id)).not.toHaveProperty("cause");
    await prisma.integrationConnection.update({ where: { id: (await add("SHOPIFY")).id }, data: { externalAccountId: "shop.myshopify.com" } });
    vi.stubGlobal("fetch", vi.fn(async () => { throw late; }));
    await runCatalogSync(scope()).catch(() => null);
    const catalogue = (await prisma.brandProfile.findFirstOrThrow({ where: scope() })).catalogSync;
    expect(catalogue).toMatchObject({ reason: "failed" });
    expect(catalogue).not.toHaveProperty("cause");
  });

  it("gone after a good run, kept by a quiet one, and an unknown stored id is worded by its reason", async () => {
    as(async () => ({ count: 0, reason: "permission", cause: "shopify-permission" }));
    const s = await source("SHOPIFY_QUOTES");
    await run(s);
    as(async () => ({ count: 0, reason: null, stopChain: true }));
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason: "permission", cause: "shopify-permission" });
    as(async () => ({ count: 3 }));
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason: null, error: null });
    expect(await stored(s.id)).not.toHaveProperty("cause");
    await prisma.dataSource.update({ where: { id: s.id }, data: { lastResult: { at: new Date().toISOString(), reason: "failed", cause: "from-a-newer-server", error: "x", count: 0, okAt: null } } });
    expect((await listDataSources(scope(), new Set(["crm.manage"])))[0].lastResult!.error).toBe(DATA_SYNC_ERRORS.failed);
  });

  it("a reconnect clears the cause with the stop", async () => {
    const c = await add("META_ADS");
    const s = await source("META_ADS", { connectionId: c.id, status: "ERROR", lastResult: { at: new Date().toISOString(), okAt: null, reason: "permission", cause: "meta-permission", error: "x", count: 0 } });
    await saveConnections({ ...scope(), provider: "META_ADS", userId: "u1", accounts: [{ externalAccountId: "META_ADS-1", displayName: "A", scopes: [], credentials: { accessToken: "new" }, tokenExpiresAt: null }] });
    const last = await stored(s.id);
    expect(last).toMatchObject({ reason: null, error: null });
    expect(last).not.toHaveProperty("cause");
  });
});

describe("the catalogue's result", () => {
  const FAILED: Note = { error: "E", reason: "failed" };
  const rec = (at: string, note: Note | null, source: "SHOPIFY" | null = "SHOPIFY") => record(scope(), { at, source, count: 1 }, note);
  const saved = async () => (await prisma.brandProfile.findFirstOrThrow({ where: scope() })).catalogSync as Record<string, unknown>;

  it("okAt: a good run's time, kept by the runs that aren't", async () => {
    await prisma.brandProfile.updateMany({ where: scope(), data: { catalogSync: undefined } });
    await rec("2026-12-01T00:00:00.000Z", FAILED);
    expect(await saved()).toEqual({ at: "2026-12-01T00:00:00.000Z", source: "SHOPIFY", count: 1, error: "E", reason: "failed", okAt: null });
    await rec("2026-12-02T00:00:00.000Z", null);
    expect(await saved()).toMatchObject({ reason: null, okAt: "2026-12-02T00:00:00.000Z" });
    await rec("2026-12-03T00:00:00.000Z", { ...FAILED, cause: "provider-down" });
    expect(await saved()).toMatchObject({ cause: "provider-down", okAt: "2026-12-02T00:00:00.000Z" });
    await rec("2026-12-04T00:00:00.000Z", null, null); // no source: nothing was read
    expect(await saved()).toMatchObject({ okAt: null });
    expect(await saved()).not.toHaveProperty("cause");
  });

  it("okAt goes with the store or the source it was about", async () => {
    const ok = "2026-12-01T00:00:00.000Z";
    const store = (connectionId: string | undefined, note: Note | null, source: "SHOPIFY" | "WEBSITE" = "SHOPIFY") =>
      record(scope(), { at: note ? "2026-12-02T00:00:00.000Z" : ok, source, count: 1, ...(connectionId && { connectionId }) }, note);
    await store("store-a", null);
    await store("store-a", FAILED);
    expect(await saved()).toMatchObject({ okAt: ok });
    await store("store-b", FAILED);
    expect(await saved()).toMatchObject({ okAt: null });
    await store(undefined, null); // written before the store was kept beside it
    await store("store-a", FAILED);
    expect(await saved()).toMatchObject({ okAt: ok });
    await store(undefined, FAILED, "WEBSITE");
    expect(await saved()).toMatchObject({ okAt: null });
    // A good result of another store, from before okAt was kept.
    await prisma.brandProfile.updateMany({ where: scope(), data: { catalogSync: { at: ok, source: "SHOPIFY", count: 4, error: null, reason: null, connectionId: "store-a" } } });
    await store("store-b", FAILED);
    expect(await saved()).toMatchObject({ okAt: null });
  });

  it("a good result written before okAt was kept counts by its own time", async () => {
    const at = "2026-11-20T00:00:00.000Z";
    await prisma.brandProfile.updateMany({ where: scope(), data: { catalogSync: { at, source: "SHOPIFY", count: 4, error: null, reason: null } } });
    await rec("2026-12-01T00:00:00.000Z", FAILED);
    expect(await saved()).toMatchObject({ reason: "failed", okAt: at });
  });
});

describe("a refused token marks its connection only while it is still the one stored", () => {
  const answerThen = (status: number, body: unknown, during: () => Promise<unknown>) =>
    vi.stubGlobal("fetch", vi.fn(async () => {
      await during();
      return new Response(JSON.stringify(body), { status });
    }));
  const store = (id: string, accessToken: string) => prisma.integrationConnection.update({ where: { id }, data: { encryptedCredentials: encryptCredentials({ accessToken }, 1) } });
  const status = async (id: string) => (await prisma.integrationConnection.findUniqueOrThrow({ where: { id } })).status;
  const META_190 = { error: { code: 190, message: "x" } };

  const cases: [string, IntegrationProvider, number, unknown, (c: { id: string }) => Promise<unknown>][] = [
    ["ads", "META_ADS", 400, META_190, async (c) => run(await source("META_ADS", { connectionId: c.id, settings: { currency: "EUR", reportsIn: "Europe/Paris" } }))],
    ["orders", "SHOPIFY", 401, {}, async (c) => run(await source("SHOPIFY_ORDERS", { connectionId: c.id }))],
    ["products", "SHOPIFY", 401, {}, () => runCatalogSync(scope()).catch(() => null)],
  ];
  it.each(cases)("%s", async (_name, provider, code, body, sync) => {
    const c = await prisma.integrationConnection.update({ where: { id: (await add(provider)).id }, data: provider === "SHOPIFY" ? { externalAccountId: "shop.myshopify.com" } : {} });
    answerThen(code, body, () => store(c.id, "reconnected"));
    await sync(c);
    expect(await status(c.id)).toBe("ACTIVE");
    // The same token in a new envelope, as a renewal during the run leaves it: still refused.
    await prisma.dataSource.deleteMany();
    await store(c.id, "tok2");
    answerThen(code, body, () => store(c.id, "tok2"));
    await sync(c);
    expect(await status(c.id)).toBe("ERROR");
  });

  it("posts", async () => {
    const c = await add("INSTAGRAM");
    await post(c.id);
    answerThen(400, META_190, () => store(c.id, "reconnected"));
    await run(await source("POST_METRICS", { externalId: "" }));
    expect(await status(c.id)).toBe("ACTIVE");
    answerThen(400, META_190, async () => {});
    await run(await prisma.dataSource.findFirstOrThrow({ where: scope() }));
    expect(await status(c.id)).toBe("ERROR");
  });

  it("turning orders on", async () => {
    const c = await prisma.integrationConnection.update({ where: { id: (await add("SHOPIFY")).id }, data: { externalAccountId: "shop.myshopify.com" } });
    answerThen(401, {}, () => store(c.id, "reconnected"));
    expect(await turnOnShopifyOrders(scope(), c.id)).toMatchObject({ ok: false, problem: "refused" });
    expect(await status(c.id)).toBe("ACTIVE");
    answerThen(401, {}, async () => {});
    await turnOnShopifyOrders(scope(), c.id);
    expect(await status(c.id)).toBe("ERROR");
  });

  it("AskCart single-store stores no token, so it is marked without comparing", async () => {
    vi.stubEnv("ASKCART_URL", "https://askcart.test");
    vi.stubEnv("ASKCART_SECRET", "s");
    const c = await prisma.integrationConnection.update({ where: { id: (await add("SHOPIFY", "")).id }, data: { externalAccountId: "askcart", scopes: ["askcart"] } });
    answerThen(503, { error: "store_not_connected" }, async () => {});
    await run(await source("SHOPIFY_ORDERS", { connectionId: c.id }));
    expect(await status(c.id)).toBe("ERROR");
  });
});

describe("Meta ads", () => {
  const account = (c: { id: string }) => source("META_ADS", { connectionId: c.id, settings: { currency: "EUR", reportsIn: "Europe/Paris" } });
  const answer = (status: number, body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
  const acct = (extra: object) => ({ currency: "EUR", timezone_name: "Europe/Paris", account_status: 1, ...extra });

  it.each<[string, number, object, string, string, string]>([
    ["disabled", 200, acct({ account_status: 2 }), "permission", "meta-account-disabled", "Meta disabled this ad account."],
    ["out of reach", 400, { error: { code: 100, error_subcode: 33, message: "x" } }, "failed", "meta-account-access", "The connected Meta login can't see this ad account any more."],
    ["currency changed", 200, acct({ currency: "USD" }), "failed", "ad-account-changed", "This ad account's currency or time zone changed, so new numbers can't be added to the old ones."],
    ["our app blocked", 400, { error: { code: 200, error_subcode: 5258005, message: "x" } }, "permission", "ours", "This is a problem on our side and we're working on it. There is nothing for you to do."],
    ["busy", 400, { error: { code: 17, message: "x" } }, "rate_limited", "provider-busy", "Meta asked us to slow down. The next sync carries on from here."],
  ])("%s: stored with its sentence, the connection left alone", async (_name, status, body, reason, cause, error) => {
    const c = await add("META_ADS");
    answer(status, body);
    const s = await account(c);
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason, cause, error });
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("ACTIVE");
  });

  it("\"App not active\" is our app's, also as a refused token (190): no mark, no retry, shown on Health", async () => {
    await prisma.transientEntry.deleteMany();
    const c = await add("META_ADS");
    answer(400, { error: { code: 190, message: "App not active: This app is not currently accessible" } });
    const s = await account(c);
    expect(await run(s)).toBeNull();
    expect(await stored(s.id)).toMatchObject({ reason: "failed", cause: "ours" });
    expect((await liveFaults()).map((f) => f.text)).toEqual(["Meta has paused our app"]);
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("ACTIVE");
  });

  it("368 (a policy block, to wait out) isn't ours: retried, with the general sentence", async () => {
    await prisma.transientEntry.deleteMany();
    const c = await add("META_ADS");
    answer(400, { error: { code: 368, message: "x" } });
    const s = await account(c);
    expect(await run(s)).toBeInstanceOf(Error);
    expect(await stored(s.id)).toMatchObject({ reason: "failed", error: DATA_SYNC_ERRORS.failed });
    expect(await stored(s.id)).not.toHaveProperty("cause");
    expect(await liveFaults()).toEqual([]);
  });
});

describe("posts' numbers", () => {
  const byToken = (answers: Record<string, [number, unknown]>) =>
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const token = (init?.headers as Record<string, string>)?.authorization?.replace("Bearer ", "");
      const [status, body] = answers[token ?? ""] ?? [200, { data: [] }];
      return new Response(JSON.stringify(body), { status });
    }));
  /** One Instagram account per token, each with a post due. */
  async function accounts(...tokens: string[]) {
    const ids = [];
    for (const token of tokens) {
      const c = await prisma.integrationConnection.create({
        data: { ...scope(), provider: "INSTAGRAM", externalAccountId: `ig-${token}`, displayName: "owner@shop.test", scopes: [], credentialKeyVersion: 1, connectedByUserId: "u1", encryptedCredentials: encryptCredentials({ accessToken: token }, 1) },
      });
      await post(c.id);
      ids.push(c.id);
    }
    return ids;
  }
  const error = (code: number, extra: object = {}): [number, unknown] => [400, { error: { code, message: "x", ...extra } }];

  it.each<[string, Record<string, [number, unknown]>, string | null, string | undefined]>([
    ["no permission", { a: error(10) }, "permission", "meta-permission"],
    ["our app blocked", { a: error(200, { error_subcode: 5258005 }) }, "permission", "ours"],
    ["busy", { a: error(4) }, "rate_limited", "provider-busy"],
    ["our app paused, as a refused token", { a: [400, { error: { code: 190, message: "App not active: This app is not currently accessible" } }] }, "failed", "ours"],
    ["a policy block", { a: error(368) }, null, undefined],
    ["an account skipped and nothing else wrong", { a: error(190), b: [200, { data: [] }] }, "partial", "account-skipped"],
    ["a deleted post", { a: error(100, { error_subcode: 33 }) }, null, undefined],
  ])("%s", async (_name, answers, reason, cause) => {
    await accounts(...Object.keys(answers));
    byToken(answers);
    const s = await source("POST_METRICS", { externalId: "" });
    await run(s);
    const last = await stored(s.id);
    expect(last.reason).toBe(reason);
    expect(last.cause).toBe(cause);
  });

  it("our app paused: no account marked, shown on Health", async () => {
    await prisma.transientEntry.deleteMany();
    const [a] = await accounts("a");
    byToken({ a: [400, { error: { code: 190, message: "App not active: This app is not currently accessible" } }] });
    await run(await source("POST_METRICS", { externalId: "" }));
    expect((await prisma.integrationConnection.findUniqueOrThrow({ where: { id: a } })).status).toBe("ACTIVE");
    expect((await liveFaults()).map((f) => f.text)).toEqual(["Meta has paused our app"]);
  });

  it("an account already waiting for a reconnect counts as skipped while it has posts due; okAt stays", async () => {
    const [a] = await accounts("a", "b");
    byToken({});
    const s = await source("POST_METRICS", { externalId: "" });
    await run(s);
    const { okAt } = await stored(s.id);
    expect(okAt).toEqual(expect.any(String));
    await prisma.integrationConnection.update({ where: { id: a }, data: { status: "ERROR" } });
    await run(s); // its post was read today: nothing due, so nothing skipped
    expect(await stored(s.id)).toMatchObject({ reason: null });
    const good = (await stored(s.id)).okAt;
    await prisma.postMetric.deleteMany();
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason: "partial", cause: "account-skipped", okAt: good, count: 1 });
    await prisma.integrationConnection.update({ where: { id: a }, data: { status: "REVOKED" } });
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason: null });
  });

  it("an account that needs reconnecting is said when the run wasn't complete", async () => {
    const [, b] = await accounts("a", "b");
    await post(b); // the second one is left unread once the first gets no answer
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      if ((init.headers as Record<string, string>).authorization === "Bearer a") return new Response(JSON.stringify({ error: { code: 190, message: "x" } }), { status: 400 });
      throw new TypeError("fetch failed");
    }));
    const s = await source("POST_METRICS", { externalId: "" });
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason: "partial", cause: "account-skipped", error: "One account was skipped because it needs reconnecting." });
  });
});

describe("Shopify", () => {
  const answer = (status: number, body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "retry-after": "0" } })));
  const shop = async (data: object = {}, token = "tok") =>
    prisma.integrationConnection.update({ where: { id: (await add("SHOPIFY", token)).id }, data: { externalAccountId: "shop.myshopify.com", ...data } });
  const state = async (id: string) => {
    const c = await prisma.integrationConnection.findUniqueOrThrow({ where: { id } });
    return [c.status, c.lastError];
  };
  const catalogue = async () => (await prisma.brandProfile.findFirstOrThrow({ where: scope() })).catalogSync as Record<string, unknown>;
  const denied = (message = "Access denied") => ({ errors: [{ message, extensions: { code: "ACCESS_DENIED" } }] });

  it.each<[string, number, unknown, [string, string], string, string]>([
    ["frozen", 402, { errors: "x" }, ["failed", "failed"], "shopify-frozen", "This Shopify store is frozen because of an unpaid bill."],
    ["blocked", 403, { errors: "x" }, ["shopify-refused", "reconnect"], "shopify-locked", "Shopify has blocked or locked this store."],
    ["not found", 404, { errors: "x" }, ["failed", "failed"], "shopify-not-found", "Shopify can't find this store. It may be closed, or its address changed."],
    ["a missing permission", 200, denied(), ["shopify-refused", "permission"], "shopify-permission", "The Shopify app isn't allowed to read this."],
    ["customer data", 200, denied("see /protected-customer-data"), ["shopify-refused", "permission"], "shopify-customer-data", "Shopify needs approval before the app may read customer data."],
    ["down", 502, {}, ["failed", "failed"], "provider-down", "Your store didn't answer. We try again by ourselves."],
  ])("%s: products and orders say so, the connection isn't marked", async (_name, status, body, [products, orders], cause, error) => {
    const c = await shop();
    answer(status, body);
    await runCatalogSync(scope()).catch(() => null);
    expect(await catalogue()).toMatchObject({ reason: products, cause, error });
    const s = await source("SHOPIFY_ORDERS", { connectionId: c.id });
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason: orders, cause, error });
    expect(await state(c.id)).toEqual(["ACTIVE", null]);
  });

  it("a refused token (401) marks the connection, and its cause goes with the products' and the orders' results, then and later", async () => {
    const c = await shop();
    answer(401, {});
    await runCatalogSync(scope()).catch(() => null);
    const refused = { cause: "shopify-token-refused", error: "Shopify no longer accepts this access token. The app was probably removed or its token changed." };
    expect(await catalogue()).toMatchObject({ reason: "shopify-refused", ...refused });
    expect(await state(c.id)).toEqual(["ERROR", refused.error]);
    await prisma.brandProfile.updateMany({ where: scope(), data: { catalogSync: Prisma.DbNull } });
    await runCatalogSync(scope());
    expect(await catalogue()).toMatchObject({ reason: "shopify-refused", ...refused });
    const s = await source("SHOPIFY_ORDERS", { connectionId: c.id });
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason: "reconnect", ...refused });
    // Marked by a server from before causes were kept: the general sentence, no cause.
    await prisma.integrationConnection.update({ where: { id: c.id }, data: { lastError: "Old words" } });
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason: "reconnect", error: DATA_SYNC_ERRORS.reconnect });
    expect(await stored(s.id)).not.toHaveProperty("cause");
    await runCatalogSync(scope());
    expect(await catalogue()).not.toHaveProperty("cause");
  });

  it("AskCart lost the store: orders say it too; busy is busy", async () => {
    vi.stubEnv("ASKCART_URL", "https://askcart.test");
    vi.stubEnv("ASKCART_SECRET", "s");
    const c = await shop({ externalAccountId: "askcart", scopes: ["askcart"] }, "");
    const s = await source("SHOPIFY_ORDERS", { connectionId: c.id });
    answer(503, { error: "store_reconnect_needed" });
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason: "failed", cause: "askcart-store-lapsed", error: "AskCart lost its access to the store." });
    answer(503, { error: "shopify_throttled" });
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason: "rate_limited", cause: "provider-busy" });
    expect(await state(c.id)).toEqual(["ACTIVE", null]);
  });

  it("orders left on a store reconnected through Shopify MCP", async () => {
    const c = await shop({ externalAccountId: "shop.test", scopes: ["mcp"] }, "");
    const s = await source("SHOPIFY_ORDERS", { connectionId: c.id });
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason: "permission", cause: "shopify-mcp-unavailable" });
  });

  it("products through Shopify MCP: the store stopped offering it, or our profile is refused (ours)", async () => {
    vi.stubEnv("UCP_PROFILE_URL", "https://app.test/profile");
    await shop({ externalAccountId: "shop.test", scopes: ["mcp"] }, "");
    mcpCatalog.mockRejectedValueOnce(new CatalogMcpError(404, "not_mcp"));
    await runCatalogSync(scope()).catch(() => null);
    expect(await catalogue()).toMatchObject({ reason: "failed", cause: "shopify-mcp-unavailable" });
    await prisma.transientEntry.deleteMany();
    mcpCatalog.mockRejectedValueOnce(new CatalogMcpError(200, "profile_unreachable"));
    await runCatalogSync(scope()).catch(() => null);
    expect(await catalogue()).toMatchObject({ reason: "failed", cause: "ours" });
    expect(await liveFaults()).toHaveLength(1);
  });
});

describe("Google", () => {
  const answer = (status: number, body: unknown, headers = {}) => {
    const f = vi.fn(async () => new Response(JSON.stringify(body), { status, headers }));
    vi.stubGlobal("fetch", f);
    return f;
  };
  const login = (provider: IntegrationProvider, expiresIn = 30 * 86_400_000) =>
    add(provider).then((c) => prisma.integrationConnection.update({ where: { id: c.id }, data: { scopes: ["https://www.googleapis.com/auth/webmasters.readonly"], tokenExpiresAt: new Date(Date.now() + expiresIn), encryptedCredentials: encryptCredentials({ accessToken: "tok", refreshToken: "r" }, 1) } }));
  const status = async (id: string) => (await prisma.integrationConnection.findUniqueOrThrow({ where: { id } })).status;

  it("Ads: our own daily allowance isn't Google's limit", async () => {
    vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
    await prisma.rateLimitBucket.deleteMany();
    const c = await login("GOOGLE_ADS");
    const s = await source("GOOGLE_ADS", { connectionId: c.id, externalId: "2223334444", settings: { currency: "GBP", reportsIn: "Europe/London" } });
    answer(429, { error: { details: [{ errors: [{ errorCode: { quotaError: "RESOURCE_EXHAUSTED" } }] }] } });
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason: "rate_limited", cause: "provider-busy", error: "Google asked us to slow down. The next sync carries on from here." });
    await prisma.rateLimitBucket.updateMany({ data: { count: 100_000 } });
    const f = answer(500, {});
    await run(s);
    expect(f).not.toHaveBeenCalled();
    expect(await stored(s.id)).toMatchObject({ reason: "rate_limited", cause: "google-ads-allowance", error: "We've read as much from Google Ads as we may today. The rest comes tomorrow." });
    expect(await status(c.id)).toBe("ACTIVE");
  });

  it.each<[string, number, string]>([["429", 429, "provider-busy"], ["5xx", 503, "provider-down"]])("a login that can't be renewed just now (%s) says why the sync failed", async (_name, code, cause) => {
    vi.stubEnv("GOOGLE_CLIENT_ID", "id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "s");
    const c = await login("GOOGLE", -1000);
    const s = await source("SEARCH_CONSOLE", { connectionId: c.id });
    answer(code, {});
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason: "failed", cause });
    expect(await status(c.id)).toBe("ACTIVE");
  });

  it("Search Console: a lost site leaves the login alone", async () => {
    const c = await login("GOOGLE");
    const s = await source("SEARCH_CONSOLE", { connectionId: c.id });
    answer(403, { error: { code: 403, message: "x", errors: [{ reason: "forbidden" }] } });
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason: "permission", cause: "google-site-access", error: "This Google account can't read this website in Search Console any more." });
    expect(await status(c.id)).toBe("ACTIVE");
  });

  describe("Search Console refuses the access (401): it is renewed and read once more", () => {
    const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code });
    /** Google takes only `accepts` as access; `renewal` is its answer to a renewal. */
    function google(accepts: string | null, renewal: () => Response | Promise<Response>) {
      const asked: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("oauth2")) {
          asked.push("renew");
          return renewal();
        }
        const token = (init!.headers as Record<string, string>).authorization.replace("Bearer ", "");
        if (asked.at(-1) !== token) asked.push(token);
        return token === accepts ? json({ rows: [] }) : json({ error: { code: 401, message: "x" } }, 401);
      }));
      return asked;
    }
    const renewed = () => json({ access_token: "new", expires_in: 3600 });
    const setUp = async (expiresIn?: number, keys = true) => {
      vi.stubEnv("GOOGLE_CLIENT_ID", keys ? "id" : "");
      vi.stubEnv("GOOGLE_CLIENT_SECRET", keys ? "s" : "");
      await prisma.transientEntry.deleteMany();
      const c = await login("GOOGLE", expiresIn);
      return { c, s: await source("SEARCH_CONSOLE", { connectionId: c.id }) };
    };

    it("a renewal that works: read with the new access, nothing to say", async () => {
      const { c, s } = await setUp();
      const asked = google("new", renewed);
      await run(s);
      expect(asked).toEqual(["tok", "renew", "new"]);
      expect(await stored(s.id)).toMatchObject({ reason: null });
      expect(await status(c.id)).toBe("ACTIVE");
    });

    it("a renewal Google refuses marks the connection", async () => {
      const { c, s } = await setUp();
      google(null, () => json({ error: "invalid_grant" }, 400));
      await run(s);
      expect(await stored(s.id)).toMatchObject({ reason: "reconnect", cause: "google-access-ended" });
      expect(await status(c.id)).toBe("ERROR");
    });

    it.each<[string, number, boolean, number, AccountProblemId]>([
      ["Google down", 503, true, 30 * 86_400_000, "provider-down"],
      ["Google down, two minutes before the access ends", 503, true, 120_000, "provider-down"],
      ["Google busy", 429, true, 30 * 86_400_000, "provider-busy"],
      ["our keys missing", 200, false, 30 * 86_400_000, "ours"],
    ])("a renewal that fails for now (%s): no mark, its cause", async (_name, code, keys, expiresIn, cause) => {
      const { c, s } = await setUp(expiresIn, keys);
      google(null, () => json({}, code));
      expect(await run(s)).toBeInstanceOf(Error); // retried
      expect(await stored(s.id)).toMatchObject({ reason: "failed", cause });
      expect(await status(c.id)).toBe("ACTIVE");
      expect((await liveFaults()).map((f) => f.text)).toEqual(cause === "ours" ? [expect.stringMatching(/^The app keys for Google .* aren't set/)] : []);
    });

    it("refused again with new access: failed, not marked", async () => {
      const { c, s } = await setUp();
      google(null, renewed);
      expect(await run(s)).toBeInstanceOf(Error);
      expect(await stored(s.id)).toMatchObject({ reason: "failed", error: DATA_SYNC_ERRORS.failed });
      expect(await status(c.id)).toBe("ACTIVE");
    });

    it("reconnected or disconnected during the run: the new login is used, a gone one isn't asked", async () => {
      const { c, s } = await setUp();
      const asked = google("mine", renewed);
      const inner = fetch;
      const during = (data: object) => {
        let done = false;
        vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
          if (!done) await prisma.integrationConnection.update({ where: { id: c.id }, data });
          done = true;
          return inner(url, init);
        }));
      };
      during({ encryptedCredentials: encryptCredentials({ accessToken: "mine", refreshToken: "r2" }, 1) });
      await run(s);
      expect(asked).toEqual(["tok", "mine"]);
      expect(await stored(s.id)).toMatchObject({ reason: null });
      await prisma.integrationConnection.update({ where: { id: c.id }, data: { encryptedCredentials: encryptCredentials({ accessToken: "tok", refreshToken: "r" }, 1) } });
      asked.length = 0;
      during({ status: "REVOKED", encryptedCredentials: null });
      await run(s);
      expect(asked).toEqual(["tok"]);
      expect(await status(c.id)).toBe("REVOKED");
    });
  });

  it("Search Console switched off in our project: ours, shown on Health, the login left alone", async () => {
    await prisma.transientEntry.deleteMany();
    const c = await login("GOOGLE");
    const s = await source("SEARCH_CONSOLE", { connectionId: c.id });
    answer(403, { error: { code: 403, message: "x", errors: [{ reason: "accessNotConfigured" }] } });
    await run(s);
    expect(await stored(s.id)).toMatchObject({ reason: "permission", cause: "ours" });
    expect((await liveFaults()).map((f) => f.text)).toEqual(["The Search Console API is off in our Google project"]);
    expect(await status(c.id)).toBe("ACTIVE");
  });
});
