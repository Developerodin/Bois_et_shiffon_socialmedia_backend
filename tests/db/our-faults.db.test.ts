import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The pacing between AskCart calls and its retry waits return at once.
vi.mock("node:timers/promises", async (orig) => {
  const real = await orig<typeof import("node:timers/promises")>();
  return { ...real, setTimeout: vi.fn((_ms: number, value?: unknown, opts?: object) => real.setTimeout(0, value, opts)) };
});

import type { IntegrationProvider } from "@prisma/client";
import { enqueueCatalogSync } from "@/server/catalog/sync";
import { encryptCredentials } from "@/server/crypto/credentials";
import { listSearchSites } from "@/server/data/search-sync";
import { enqueueSourceSync, listDataSources, runDataSync } from "@/server/data/sources";
import { turnOnShopifyOrders } from "@/server/data/shopify-orders-sync";
import { inbox } from "@/server/customers/inbox";
import { prisma } from "@/server/db/prisma";
import { businessProfile } from "@/server/google/business";
import { runDueJobs } from "@/server/jobs/runner";
import { accessToken, refreshExpiringTokens } from "@/server/services/connections";
import { liveFaults, reportFault } from "@/server/services/our-faults";
import { CredentialsUnavailable, ReconnectNeeded } from "@/server/services/reconnect-needed";
import { resetAskCartPace } from "@/server/shopify/askcart";
import { askCartToken } from "@/server/shopify/askcart-token";
import { ACCOUNT_PROBLEMS } from "@/shared";

/**
 * A missing or refused setting of ours never marks a customer's connection, says it is on our side, and is kept for the
 * console's Health; an access the platform really ended still marks it. Against Postgres and the real adapters, with
 * only `fetch` stubbed.
 */
const SECRET = "askcart_partner_secret_xyz";
const HOUR = 3_600_000;
const OURS = ACCOUNT_PROBLEMS.ours.text;
let ws: string;
const scope = () => ({ workspaceId: ws, brandId: "of-a" });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const answer = (body: unknown, status = 200) => {
  const f = vi.fn(async () => json(body, status));
  vi.stubGlobal("fetch", f);
  return f;
};
const state = async (id: string) => {
  const c = await prisma.integrationConnection.findUniqueOrThrow({ where: { id } });
  return [c.status, c.lastError];
};
const OK = ["ACTIVE", null];
/** An account named by an e-mail address, as Google's are. `expiresIn` -1000: its token has just expired. */
const add = (provider: IntegrationProvider, extra: { externalAccountId?: string; scopes?: string[]; expiresIn?: number | null; token?: string; refreshToken?: null } = {}) =>
  prisma.integrationConnection.create({
    data: {
      ...scope(), provider, externalAccountId: extra.externalAccountId ?? `${provider}-1`, displayName: "owner@shop.test", scopes: extra.scopes ?? [], credentialKeyVersion: 1, connectedByUserId: "u1",
      encryptedCredentials: encryptCredentials({ accessToken: extra.token ?? "old", ...(extra.refreshToken === null ? {} : { refreshToken: "r1" }) }, 1),
      tokenExpiresAt: extra.expiresIn === null ? null : new Date(Date.now() + (extra.expiresIn ?? -1000)),
    },
  });
const thrown = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as Error);
const catalogue = async () => (await prisma.brandProfile.findFirstOrThrow({ where: scope() })).catalogSync as Record<string, unknown>;
/** Every waiting job, now: a job just queued can be a fraction of a millisecond in the future for the database's clock. */
const runJobs = async () => {
  await prisma.job.updateMany({ where: { status: "PENDING" }, data: { runAt: new Date(0) } });
  await runDueJobs();
};
const faults = async () => (await liveFaults()).map((f) => f.text);
const KEYS = { GOOGLE: "CLIENT", REDDIT: "CLIENT", PINTEREST: "APP", INSTAGRAM: "APP", THREADS: "APP" };
let logs: { mock: { calls: unknown[][] } }[];

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-our-faults" } })).id;
  await prisma.brand.create({ data: { id: "of-a", workspaceId: ws, slug: "of-a", displayName: "A" } });
  await prisma.brandProfile.create({ data: scope() });
});
beforeEach(async () => {
  resetAskCartPace();
  for (const k of ["ASKCART_URL", "ASKCART_SECRET", "ASKCART_CLIENT_ID", "ASKCART_CLIENT_SECRET"]) vi.stubEnv(k, "");
  for (const [name, word] of Object.entries(KEYS)) {
    vi.stubEnv(`${name}_${word}_ID`, "id");
    vi.stubEnv(`${name}_${word}_SECRET`, "app_secret_value");
  }
  await prisma.publicationAttempt.deleteMany();
  await prisma.postMetric.deleteMany();
  await prisma.contentItem.deleteMany();
  await prisma.dataSource.deleteMany();
  await prisma.job.deleteMany();
  await prisma.integrationConnection.deleteMany();
  await prisma.transientEntry.deleteMany();
  await prisma.rateLimitBucket.deleteMany();
  logs = [vi.spyOn(console, "error").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {})];
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
/** Nothing logged for a fault of ours names the account, a setting's value or a provider's text. */
function cleanLogs() {
  const said = JSON.stringify(logs.flatMap((l) => l.mock.calls.map((c) => c.map((x) => (x instanceof Error ? x.message : x)))));
  expect(said).not.toBe("[]");
  for (const word of ["@", SECRET, "app_secret_value", "PROVIDER TEXT"]) expect(said).not.toContain(word);
}

describe("accessToken: whose fault a failed renewal is", () => {
  it("no app keys on this server: a live token is used, an expired one throws ours, never a mark", async () => {
    vi.stubEnv("PINTEREST_APP_SECRET", "");
    const f = answer({});
    const live = await add("PINTEREST", { expiresIn: HOUR });
    expect(await accessToken(live)).toBe("old");
    const dead = await add("PINTEREST", { externalAccountId: "p2" });
    const e = await thrown(accessToken(dead));
    expect(e).toBeInstanceOf(CredentialsUnavailable);
    expect(e).toMatchObject({ fault: "keys-missing:PINTEREST", message: "our fault: keys-missing:PINTEREST" });
    expect(f).not.toHaveBeenCalled();
    expect([await state(live.id), await state(dead.id)]).toEqual([OK, OK]);
    cleanLogs();
  });

  it.each(["invalid_client", "unauthorized_client", "disabled_client", "deleted_client"])("%s: our app keys refused, so ours", async (error) => {
    answer({ error, error_description: "PROVIDER TEXT" }, 401);
    const live = await add("GOOGLE", { expiresIn: 60_000 });
    expect(await accessToken(live)).toBe("old");
    const dead = await add("GOOGLE", { externalAccountId: "g2" });
    expect(await thrown(accessToken(dead))).toMatchObject({ fault: "keys-refused:GOOGLE" });
    expect([await state(live.id), await state(dead.id)]).toEqual([OK, OK]);
    cleanLogs();
  });

  it.each([
    ["429", () => void answer({ error: "rate_limit_exceeded", error_description: "PROVIDER TEXT" }, 429)],
    ["5xx", () => void answer({}, 503)],
    ["no answer", () => void vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))))],
  ])("%s on renewing: a live token is used, an expired one throws a plain error in our words, never a mark", async (_name, stub) => {
    stub();
    const live = await add("GOOGLE", { expiresIn: 60_000 });
    expect(await accessToken(live)).toBe("old");
    expect(await accessToken(live, { force: true })).toBe("old");
    const dead = await add("GOOGLE", { externalAccountId: "g2" });
    const e = await thrown(accessToken(dead));
    expect(e).not.toBeInstanceOf(ReconnectNeeded);
    expect(e).not.toBeInstanceOf(CredentialsUnavailable);
    expect(e?.message).toBe("The account's access couldn't be renewed just now");
    expect([await state(live.id), await state(dead.id)]).toEqual([OK, OK]);
    cleanLogs();
  });

  it.each(["INSTAGRAM", "THREADS"] as const)("%s: Meta pausing our app is ours, its limits are temporary, an ended session is the account's", async (provider) => {
    const c = await add(provider, { refreshToken: null });
    answer({ error: { message: "App not active: PROVIDER TEXT", type: "OAuthException", code: 200 } }, 400);
    expect(await thrown(accessToken(c))).toMatchObject({ fault: "meta-app-paused" });
    for (const code of [4, 17, 32, 613]) {
      answer({ error: { message: "PROVIDER TEXT", code } }, 400);
      expect((await thrown(accessToken(c)))?.message, String(code)).toBe("The account's access couldn't be renewed just now");
    }
    expect(await state(c.id)).toEqual(OK);
    cleanLogs();
    answer({ error: { message: "Error validating access token: PROVIDER TEXT", code: 190 } }, 400);
    expect(await thrown(accessToken(c))).toBeInstanceOf(ReconnectNeeded);
    expect((await state(c.id))[0]).toBe("ERROR");
  });

  it("an access really ended (invalid_grant), and a platform without a refresh (Reddit, keys or not), still mark", async () => {
    answer({ error: "invalid_grant", error_description: "PROVIDER TEXT" }, 400);
    const google = await add("GOOGLE", { expiresIn: 60_000 });
    expect(await thrown(accessToken(google))).toBeInstanceOf(ReconnectNeeded);
    expect((await state(google.id))[0]).toBe("ERROR");
    vi.stubEnv("REDDIT_CLIENT_ID", "");
    const reddit = await add("REDDIT", { expiresIn: HOUR });
    expect(await thrown(accessToken(reddit))).toBeInstanceOf(ReconnectNeeded);
    expect((await state(reddit.id))[0]).toBe("ERROR");
  });

  it("Business Profile: renewal 429 with an expired token stops before Google refuses it, and the account stays connected", async () => {
    const c = await add("GOOGLE_BUSINESS", { externalAccountId: "accounts/1/locations/2" });
    const f = vi.fn(async (url: string) => (url.includes("oauth2") ? json({}, 429) : json({ error: { code: 401, message: "PROVIDER TEXT" } }, 401)));
    vi.stubGlobal("fetch", f);
    await expect(businessProfile({ ...scope(), userId: "u1" })).rejects.toThrow("couldn't be renewed just now");
    expect(f).toHaveBeenCalledOnce();
    expect(await state(c.id)).toEqual(OK);
  });

  it("Search Console's site list: renewal 429 with an expired token says try again, not reconnect", async () => {
    const c = await add("GOOGLE");
    answer({}, 429);
    expect(await thrown(listSearchSites({ ...scope(), userId: "u1" }, c.id))).toMatchObject({ status: 502, message: "Search Console didn't answer. Try again later." });
    expect(await state(c.id)).toEqual(OK);
  });

  it("the daily renewal reports each fault once, however many accounts it stops", async () => {
    vi.stubEnv("GOOGLE_CLIENT_ID", "");
    answer({});
    for (const n of [1, 2, 3]) await add("GOOGLE", { externalAccountId: `g${n}` });
    await refreshExpiringTokens();
    expect(logs[0]!.mock.calls.filter((c) => c[0] === "[our-fault]")).toEqual([["[our-fault]", "keys-missing:GOOGLE", "GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET"]]);
    expect(await faults()).toEqual(["The app keys for Google Analytics & Search Console aren't set on one of our servers"]);
    expect(await prisma.integrationConnection.count({ where: { status: "ERROR" } })).toBe(0);
    cleanLogs();
  });
});

describe("a fault of ours while nothing is broken yet, and where a person reads it", () => {
  it("the daily renewal reports it while the tokens still work, and a page's read reports nothing", async () => {
    vi.stubEnv("INSTAGRAM_APP_SECRET", "");
    const c = await add("INSTAGRAM", { expiresIn: 24 * HOUR });
    answer({});
    expect(await accessToken(c)).toBe("old");
    expect(await faults()).toEqual([]);
    await refreshExpiringTokens();
    expect(await faults()).toEqual(["The app keys for Instagram aren't set on one of our servers"]);
    expect(await state(c.id)).toEqual(OK);
  });

  it("the inbox says it is on our side, never the fault's id", async () => {
    vi.stubEnv("INSTAGRAM_APP_SECRET", "");
    await add("INSTAGRAM", { scopes: ["instagram_business_manage_messages"] });
    answer({});
    const { accounts } = await inbox({ ...scope(), userId: "u1" });
    expect(accounts).toMatchObject([{ error: OURS }]);
  });
});

describe("AskCart: a server without its settings takes the job", () => {
  const single = () => add("SHOPIFY", { externalAccountId: "askcart", scopes: ["askcart"], token: "", refreshToken: null, expiresIn: null });
  const set = (env: Record<string, string>) => Object.entries(env).forEach(([k, v]) => vi.stubEnv(k, v));
  const SINGLE = { ASKCART_URL: "https://askcart.test", ASKCART_SECRET: SECRET, ASKCART_CLIENT_ID: "", ASKCART_CLIENT_SECRET: "" };
  const PER_STORE = { ASKCART_URL: "https://askcart.test", ASKCART_SECRET: "", ASKCART_CLIENT_ID: "portal", ASKCART_CLIENT_SECRET: "cs" };

  it.each([["no settings", {}], ["the other mode", PER_STORE]])("products, %s: not marked, said to be ours, retried, and done once the setting is there", async (_name, env) => {
    set(env);
    const c = await single();
    const f = answer({ items: [], nextCursor: null, complete: true });
    await enqueueCatalogSync(scope());
    await runJobs();
    expect(f).not.toHaveBeenCalled();
    expect(await state(c.id)).toEqual(OK);
    expect(await catalogue()).toMatchObject({ reason: "failed", cause: "ours", error: OURS });
    const job = await prisma.job.findFirstOrThrow({ where: { type: "catalog.sync" } });
    expect(job).toMatchObject({ status: "PENDING", attempts: 1 });
    expect(job.lastError).toContain("askcart-setup");
    expect(job.lastError).not.toContain("@");
    expect(await faults()).toEqual(["AskCart isn't set up on one of our servers"]);
    cleanLogs();

    set(SINGLE);
    await runJobs();
    expect(await catalogue()).toMatchObject({ reason: null, error: null });
    expect(await catalogue()).not.toHaveProperty("cause");
    expect((await prisma.job.findFirstOrThrow({ where: { type: "catalog.sync" } })).status).toBe("COMPLETED");
  });

  it("sales: the same, and the page gets the sentence and its cause", async () => {
    const c = await single();
    answer({ items: [], nextCursor: null, complete: true });
    const source = await prisma.dataSource.create({ data: { ...scope(), kind: "SHOPIFY_ORDERS", externalId: "askcart", connectionId: c.id, label: "S" } });
    const shown = async () => (await listDataSources(scope(), new Set(["crm.read"])))[0]!;
    await enqueueSourceSync(source, "manual");
    await runJobs();
    expect(await state(c.id)).toEqual(OK);
    expect(await shown()).toMatchObject({ status: "ACTIVE", lastResult: { reason: "failed", cause: "ours", error: OURS } });
    expect(await prisma.job.findFirstOrThrow({ where: { type: "data.sync" } })).toMatchObject({ status: "PENDING", attempts: 1 });
    cleanLogs();
    set(SINGLE);
    await runJobs();
    const { lastResult } = await shown();
    expect(lastResult).toMatchObject({ reason: null, error: null });
    expect(lastResult).not.toHaveProperty("cause");
  });

  it("our shared secret refused: ours. A store's own token refused: the store's, still marked", async () => {
    set(SINGLE);
    const shared = await single();
    answer({ error: "unauthorized" }, 401);
    expect(await turnOnShopifyOrders(scope(), shared.id)).toEqual({ ok: false, problem: "ours", askCart: true });
    expect(await state(shared.id)).toEqual(OK);
    await prisma.integrationConnection.delete({ where: { id: shared.id } });

    set(PER_STORE);
    const own = await add("SHOPIFY", { externalAccountId: "a.myshopify.com", scopes: ["askcart"], token: "tok_store", refreshToken: null, expiresIn: null });
    await enqueueCatalogSync(scope());
    await runJobs();
    expect((await state(own.id))[0]).toBe("ERROR");
    expect(await catalogue()).toMatchObject({ reason: "shopify-refused", cause: "askcart-access-ended" });
    expect(await faults()).toEqual([]);
  });

  it("renewing a store's token without our client id, or with it refused: ours, and a live token is used; a refused grant still marks", async () => {
    const c = await add("SHOPIFY", { externalAccountId: "a.myshopify.com", scopes: ["askcart"], token: "tok_store" });
    const token = async () => askCartToken(await prisma.integrationConnection.findUniqueOrThrow({ where: { id: c.id } }));
    expect(await thrown(token())).toMatchObject({ fault: "askcart-setup" }); // no ASKCART_URL
    set(SINGLE);
    expect(await thrown(token())).toMatchObject({ fault: "askcart-setup" }); // the other mode: no client id
    set(PER_STORE);
    answer({ error: "invalid_client" }, 401);
    expect(await thrown(token())).toMatchObject({ fault: "askcart-refused" });
    await prisma.integrationConnection.update({ where: { id: c.id }, data: { tokenExpiresAt: new Date(Date.now() + 60_000) } });
    expect(await token()).toBe("tok_store");
    expect(await state(c.id)).toEqual(OK);
    answer({ error: "invalid_grant" }, 400);
    expect(await thrown(token())).toBeInstanceOf(ReconnectNeeded);
    expect((await state(c.id))[0]).toBe("ERROR");
  });

  it("Shopify MCP without a public profile address: ours", async () => {
    vi.stubEnv("UCP_PROFILE_URL", "http://localhost:4000/x");
    const c = await add("SHOPIFY", { externalAccountId: "shop.test", scopes: ["mcp"], token: "", refreshToken: null, expiresIn: null });
    await enqueueCatalogSync(scope());
    await runJobs();
    expect(await state(c.id)).toEqual(OK);
    expect(await catalogue()).toMatchObject({ reason: "failed", cause: "ours" });
    expect(await faults()).toEqual(["Shopify MCP has no public profile address on one of our servers"]);
  });
});

describe("Google Ads: Google refuses our project", () => {
  it.each(["daily", "backfill"] as const)("%s: returned, not thrown, so nothing is charged again; the source and the login stay on", async (mode) => {
    vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
    const f = answer({ error: { details: [{ errors: [{ errorCode: { authorizationError: "CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION" } }] }] } }, 403);
    const c = await add("GOOGLE_ADS", { expiresIn: 30 * 24 * HOUR });
    const s = await prisma.dataSource.create({
      data: { ...scope(), kind: "GOOGLE_ADS", externalId: "2223334444", connectionId: c.id, label: "UK", settings: { currency: "GBP", reportsIn: "Europe/London" } },
    });
    await enqueueSourceSync(s, mode, mode === "backfill" ? { window: { from: "2026-11-01", to: "2026-11-30", end: "2026-12-10" } } : {});
    await runJobs();
    expect(f).toHaveBeenCalledOnce();
    expect((await prisma.job.findMany({ where: { type: "data.sync" } })).map((j) => j.status)).toEqual(["COMPLETED"]); // no retry, no new window
    const after = await prisma.dataSource.findUniqueOrThrow({ where: { id: s.id } });
    expect(after).toMatchObject({ status: "ACTIVE", lastResult: { reason: "failed", cause: "ours", error: OURS, okAt: null } });
    expect(await state(c.id)).toEqual(OK);
    expect(await faults()).toEqual(["Google hasn't approved our project for live Google Ads accounts"]);
  });
});

describe("posts numbers", () => {
  const MONTH = 30 * 24 * HOUR;
  async function account(provider: "INSTAGRAM" | "THREADS", expiresIn: number) {
    const c = await add(provider, { refreshToken: null, expiresIn });
    const item = await prisma.contentItem.create({ data: { ...scope(), title: provider, channel: provider === "THREADS" ? "THREADS_POST" : "INSTAGRAM_POST" } });
    const at = new Date(Date.now() - 24 * HOUR);
    await prisma.publicationAttempt.create({
      data: {
        ...scope(), contentItemId: item.id, contentVersionId: `${provider}-v`, packageHash: "h", connectionId: c.id, provider, target: {}, status: "PUBLISHED",
        runAt: at, publishedAt: at, externalId: `${provider}-ext`, createdByUserId: "u1",
      },
    });
    return c;
  }
  async function run() {
    const s = await prisma.dataSource.create({ data: { ...scope(), kind: "POST_METRICS", externalId: "" } });
    const error = await thrown(runDataSync({ dataSourceId: s.id, ...scope(), kind: "POST_METRICS", mode: "daily" }, { jobId: "j", leasedBy: null }));
    return { error, source: await prisma.dataSource.findUniqueOrThrow({ where: { id: s.id } }) };
  }
  const NUMBERS = { data: [{ name: "views", values: [{ value: 7 }] }, { name: "likes", values: [{ value: 1 }] }] };

  it("one account of ours is skipped: the others are read, and the result is partial, on our side", async () => {
    vi.stubEnv("INSTAGRAM_APP_SECRET", "");
    const ig = await account("INSTAGRAM", -1000);
    await account("THREADS", MONTH);
    answer(NUMBERS);
    const { error, source } = await run();
    expect(error).toBeNull();
    expect(await prisma.postMetric.count()).toBe(1);
    expect(source).toMatchObject({ status: "ACTIVE", lastResult: { reason: "partial", cause: "ours", error: OURS } });
    expect(await state(ig.id)).toEqual(OK);
    expect(await faults()).toEqual(["The app keys for Instagram aren't set on one of our servers"]);
  });

  it("every account of ours: thrown, so the job is retried, and each fault is reported", async () => {
    vi.stubEnv("INSTAGRAM_APP_SECRET", "");
    vi.stubEnv("THREADS_APP_SECRET", "");
    await account("INSTAGRAM", -1000);
    await account("THREADS", -1000);
    answer({});
    const { error, source } = await run();
    expect(error).toBeInstanceOf(CredentialsUnavailable);
    expect(source).toMatchObject({ status: "ACTIVE", lastResult: { reason: "failed", cause: "ours" } });
    expect(await faults()).toHaveLength(2);
  });

  it("the only account's renewal failed for now: thrown, so the job is retried, and not called ours", async () => {
    const ig = await account("INSTAGRAM", -1000);
    answer({}, 503);
    const { error, source } = await run();
    expect(error?.message).toBe("The account's access couldn't be renewed just now");
    expect(source).toMatchObject({ status: "ACTIVE", lastResult: { reason: "failed" } });
    expect(source.lastResult).toMatchObject({ cause: "provider-down" });
    expect(await state(ig.id)).toEqual(OK);
  });

  it("an account whose renewal only failed for now doesn't hold back the others, and isn't called ours", async () => {
    const ig = await account("INSTAGRAM", -1000);
    await account("THREADS", MONTH);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("refresh_access_token") ? json({}, 503) : json(NUMBERS))));
    const { error, source } = await run();
    expect(error).toBeNull();
    expect(await prisma.postMetric.count()).toBe(1);
    expect(source).toMatchObject({ lastResult: { reason: "partial" } });
    expect(source.lastResult).not.toHaveProperty("cause");
    expect(await state(ig.id)).toEqual(OK);
  });
});

describe("reportFault's e-mail to the platform admins", () => {
  const mails = () => prisma.emailOutbox.findMany({ orderBy: { createdAt: "asc" } });
  beforeEach(async () => {
    await prisma.emailOutbox.deleteMany();
    await prisma.user.deleteMany({ where: { email: { endsWith: "@fault-mail.test" } } });
    await prisma.user.createMany({
      data: [
        { email: "a@fault-mail.test", isPlatformAdmin: true }, { email: "b@fault-mail.test", isPlatformAdmin: true },
        { email: "gone@fault-mail.test", isPlatformAdmin: true, deletedAt: new Date() }, { email: "off@fault-mail.test", isPlatformAdmin: true, status: "DISABLED" }, { email: "customer@fault-mail.test" },
      ],
    });
  });
  afterEach(async () => {
    await prisma.emailOutbox.deleteMany();
    await prisma.user.deleteMany({ where: { email: { endsWith: "@fault-mail.test" } } });
  });

  it("only from production: one each a day per fault, however many meet it at once", async () => {
    await reportFault("askcart-setup");
    expect(await mails()).toEqual([]);
    vi.stubEnv("NODE_ENV", "production");
    await Promise.all(Array.from({ length: 6 }, () => reportFault("askcart-setup")));
    expect((await mails()).map((m) => m.to).sort()).toEqual(["a@fault-mail.test", "b@fault-mail.test"]);
    await prisma.transientEntry.updateMany({ where: { key: { startsWith: "our-fault-mail:" } }, data: { expiresAt: new Date(Date.now() - 1) } });
    await reportFault("askcart-setup");
    expect(await mails()).toHaveLength(4);
  });

  it("names the setting, never its value", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ASKCART_CLIENT_SECRET", "s3cret-value");
    await reportFault("askcart-setup");
    const [mail] = await mails();
    expect(mail.text).toContain("ASKCART");
    expect(JSON.stringify(mail)).not.toContain("s3cret-value");
  });

  it("one that can't be queued doesn't throw, and the next report tries again", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const tx = vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(new Error("down"));
    await expect(reportFault("askcart-setup")).resolves.toBeUndefined();
    tx.mockRestore();
    expect(await mails()).toEqual([]);
    await reportFault("askcart-setup");
    expect(await mails()).toHaveLength(2);
  });
});

describe("reportFault", () => {
  it("keeps one row per fault however often it is met, and it clears after 30 hours", async () => {
    for (let i = 0; i < 10; i++) await reportFault("askcart-setup");
    expect(await prisma.transientEntry.count()).toBe(1);
    const [fault] = await liveFaults();
    expect(fault).toMatchObject({ status: "warn" });
    const { expiresAt } = await prisma.transientEntry.findFirstOrThrow();
    expect(Math.round((+expiresAt - +fault!.last) / HOUR)).toBe(30);
    await prisma.transientEntry.updateMany({ data: { expiresAt: new Date(Date.now() - 1) } });
    expect(await liveFaults()).toEqual([]);
  });

  it("a write that fails is logged without its text and doesn't change the sync's result", async () => {
    const c = await add("SHOPIFY", { externalAccountId: "askcart", scopes: ["askcart"], token: "", refreshToken: null, expiresIn: null });
    await prisma.$executeRaw`ALTER TABLE "TransientEntry" RENAME TO "TransientEntry_gone"`;
    try {
      await enqueueCatalogSync(scope());
      await runJobs();
    } finally {
      await prisma.$executeRaw`ALTER TABLE "TransientEntry_gone" RENAME TO "TransientEntry"`;
    }
    expect(await catalogue()).toMatchObject({ reason: "failed", cause: "ours" });
    expect(await state(c.id)).toEqual(OK);
    expect(logs[0]!.mock.calls.map((l) => l[0])).toContain("[our-fault] not saved");
    cleanLogs();
  });
});
