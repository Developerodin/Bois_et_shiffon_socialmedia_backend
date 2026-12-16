import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/auth", () => ({ auth: async () => (who.userId ? { user: { id: who.userId } } : null) }));

import type { IntegrationProvider } from "@prisma/client";
import { GET as callback } from "@/app/api/v1/integrations/[provider]/callback/route";
import { GET as readSwitch, PUT as flip } from "@/app/api/v1/me/problem-notices/route";
import { POST as shopifyToken } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/integrations/shopify/route";
import { POST as shopifyMcp } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/integrations/shopify/mcp/route";
import { enqueueCatalogSync } from "@/server/catalog/sync";
import { encryptCredentials } from "@/server/crypto/credentials";
import { registerSync, runDataSync, type SyncOutcome } from "@/server/data/sources";
import { prisma } from "@/server/db/prisma";
import { runDueJobs } from "@/server/jobs/runner";
import { countUnread, listNotifications, markRead } from "@/server/notifications/list";
import { connectFailed, reconcileProblems, sweepProblems, type ProblemNoticeData } from "@/server/notifications/problems";
import { createConnectState, disconnect, saveConnections } from "@/server/services/connections";
import { KnownFailure } from "@/server/services/reconnect-needed";
import { markReconnect } from "@/server/services/stored-credentials";
import { ACCOUNT_PROBLEMS, type AccountProblemId, type DataSourceKind, type DataSyncResult } from "@/shared";

/** The bell's account problems: when one opens, comes back and closes, who gets it and what the list sends. */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-01T05:30:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
let ws = "";
const ids = { owner: "", mate: "", viewer: "" };
const scope = () => ({ workspaceId: ws, brandId: "pn-a" });
const marked = (cause: AccountProblemId) => ({ status: "ERROR" as const, problem: cause, lastError: ACCOUNT_PROBLEMS[cause].text });
let n = 0;
const add = (provider: IntegrationProvider, data: object = {}) =>
  prisma.integrationConnection.create({
    data: { ...scope(), provider, externalAccountId: `x${n++}`, displayName: "owner@shop.test", scopes: [], credentialKeyVersion: 1, connectedByUserId: "u1", encryptedCredentials: encryptCredentials({ accessToken: "tok" }, 1), ...data },
  });
const source = (kind: DataSourceKind, connectionId: string | null = null, createdAt = new Date(T0 - 30 * DAY)) => prisma.dataSource.create({ data: { ...scope(), kind, externalId: `s${n++}`, connectionId, createdAt } });
/** A run's result as recordSync stores it, then what follows it. `okAt`: the last good one. */
async function ran(id: string, at: number, result: Partial<DataSyncResult> = {}) {
  const before = (await prisma.dataSource.findUniqueOrThrow({ where: { id } })).lastResult as DataSyncResult | null;
  const lastResult = { at: iso(at), okAt: result.reason ? (before?.okAt ?? null) : iso(at), reason: null, count: 0, error: null, ...result };
  await prisma.dataSource.update({ where: { id }, data: { lastResult } });
  await reconcileProblems(scope(), { now: new Date(at + 1000) });
}
const down = { reason: "failed", cause: "provider-down" } as const;
const frozen = { reason: "failed", cause: "shopify-frozen" } as const;
type Row = { userId: string; readAt: Date | null; data: ProblemNoticeData };
const all = async (userId = ids.owner) => (await prisma.notification.findMany({ where: { kind: "ACCOUNT_PROBLEM", userId }, orderBy: { createdAt: "asc" } })) as unknown as Row[];
const open = async (userId = ids.owner) => (await all(userId)).filter((r) => !r.data.fixedAt).map((r) => r.data.cause);

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-problem-notices" } })).id;
  await prisma.brand.create({ data: { id: "pn-a", workspaceId: ws, slug: "pn-a", displayName: "A" } });
  await prisma.brandProfile.create({ data: scope() });
  const manage = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "integrations.manage", "analytics.read", "ads.read", "crm.read", "crm.manage"] } });
  const read = await prisma.role.create({ data: { workspaceId: ws, slug: "viewer", name: "viewer", permissions: ["brand.read"] } });
  for (const k of ["owner", "mate", "viewer"] as const) {
    ids[k] = (await prisma.user.create({ data: { email: `${k}@problem-notices.test` } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: ids[k], roleId: (k === "viewer" ? read : manage).id } });
  }
});
beforeEach(async () => {
  who.userId = ids.owner;
  await prisma.notification.deleteMany();
  await prisma.transientEntry.deleteMany();
  await prisma.oAuthStateTransaction.deleteMany();
  await prisma.dataSource.deleteMany();
  await prisma.job.deleteMany();
  await prisma.integrationConnection.deleteMany();
  await prisma.rateLimitBucket.deleteMany();
  await prisma.brandProfile.updateMany({ data: { catalogSync: {} } });
  await prisma.user.updateMany({ data: { problemNotices: true } });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a connection that stops working", () => {
  it("rings the people who can fix it, once for five accounts, and closes when the last one is reconnected", async () => {
    const accounts = await Promise.all([1, 2, 3, 4, 5].map(() => add("META_ADS")));
    for (const c of accounts) await markReconnect(c.id, "meta-password-changed");
    for (const u of [ids.owner, ids.mate]) expect(await open(u)).toEqual(["meta-password-changed"]);
    expect(await all(ids.viewer)).toEqual([]);
    const [row] = await all();
    expect(row.data).toMatchObject({ provider: "META_ADS", place: "CONNECTIONS", week: 0 });
    expect(JSON.stringify(row.data)).not.toMatch(/@|tok/);

    const save = (list: typeof accounts) => saveConnections({ ...scope(), userId: ids.owner, provider: "META_ADS", accounts: list.map((c) => ({ externalAccountId: c.externalAccountId, displayName: "A", scopes: [], credentials: { accessToken: "new" }, tokenExpiresAt: null })) });
    await save(accounts.slice(0, 4));
    expect(await open()).toHaveLength(1);
    await save(accounts.slice(4));
    const [closed] = await all();
    expect(closed.data.fixedAt).toBeTruthy();
    expect(closed.readAt).not.toBeNull();
  });

  it("a disconnect closes it", async () => {
    const c = await add("PINTEREST");
    await markReconnect(c.id, "access-ended");
    expect(await open()).toEqual(["access-ended"]);
    await disconnect({ ...scope(), userId: ids.owner, connectionId: c.id });
    expect(await all()).toEqual([]); // gone, not "fixed"
  });

  it("two runs at once write one", async () => {
    await add("INSTAGRAM", marked("meta-app-removed"));
    await Promise.all(Array.from({ length: 6 }, () => reconcileProblems(scope())));
    expect(await all()).toHaveLength(1);
  });

  it("waits for one that is being closed, and reads what is true then", async () => {
    const c = await add("INSTAGRAM", marked("meta-app-removed"));
    let late: Promise<void> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('problems:' || 'pn-a'))`;
      late = reconcileProblems(scope());
      await new Promise((r) => setTimeout(r, 300));
      await tx.integrationConnection.update({ where: { id: c.id }, data: { status: "ACTIVE", problem: null, lastError: null } });
    });
    await late;
    expect(await all()).toEqual([]);
  });

  it("a row marked before causes were kept rings its provider's general one, and stays that one notice", async () => {
    await add("GOOGLE", { status: "ERROR", lastError: "owner@shop.test needs reconnecting" });
    await add("SHOPIFY", { status: "ERROR", lastError: "AskCart mode changed", scopes: ["askcart"] });
    await add("REDDIT", { status: "ERROR", lastError: "x" }); // never rings: a reconnect doesn't last
    await reconcileProblems(scope());
    expect((await open()).sort()).toEqual(["askcart-access-ended", "google-access-ended"]);

    // An older server marks again in its own words, over a cause it doesn't know.
    const ig = await add("INSTAGRAM", marked("meta-password-changed"));
    await reconcileProblems(scope());
    await prisma.integrationConnection.update({ where: { id: ig.id }, data: { lastError: "old words" } });
    await reconcileProblems(scope());
    expect((await open()).sort()).toEqual(["askcart-access-ended", "google-access-ended", "meta-password-changed"]);
  });

  it("an access that ends soon rings once, never again, and gives way to the real thing", async () => {
    const now = Date.now();
    const c = await add("META_ADS", { tokenExpiresAt: new Date(now + 5 * DAY) });
    await sweepProblems(new Date(now));
    await sweepProblems(new Date(now + 4 * DAY));
    expect(await open()).toEqual(["meta-access-ending"]);
    // Ended, and nothing has read it yet: not renewed, so not "fixed".
    await sweepProblems(new Date(now + 8 * DAY));
    expect((await all()).map((r) => [r.data.week, r.data.fixedAt])).toEqual([[0, undefined]]);
    await markReconnect(c.id, "meta-access-ended");
    expect((await all()).map((r) => r.data.cause)).toEqual(["meta-access-ended"]);
  });
});

describe("the weekly reminder", () => {
  it("replaces last week's with an unread one, says since when, and doesn't pile up", async () => {
    await add("INSTAGRAM", marked("meta-app-removed"));
    const start = Date.now();
    await sweepProblems(new Date(start));
    await markRead(ids.owner, ws, "all", true);
    await sweepProblems(new Date(start + 6.9 * DAY));
    expect((await all()).map((r) => [r.data.week, !!r.readAt])).toEqual([[0, true]]);
    for (const [days, week] of [[7.1, 1], [8, 1], [14.1, 2], [40, 5]]) {
      await sweepProblems(new Date(start + days * DAY));
      const rows = await all();
      expect(rows.map((r) => [r.data.week, !!r.readAt, r.data.since])).toEqual([[week, false, iso(start)]]);
    }
  });

  it("isn't written while the problem isn't seen, and someone given the permission later gets the current week's", async () => {
    const shop = await add("SHOPIFY");
    const s = await source("SHOPIFY_ORDERS", shop.id);
    await prisma.user.update({ where: { id: ids.mate }, data: { problemNotices: false } });
    await ran(s.id, T0, frozen);
    await ran(s.id, T0 + 7.5 * DAY, { reason: "failed" });
    expect((await all()).map((r) => r.data.week)).toEqual([0]);
    await ran(s.id, T0 + 8 * DAY, frozen);
    expect((await all()).map((r) => r.data.week)).toEqual([1]);
    await prisma.user.update({ where: { id: ids.mate }, data: { problemNotices: true } });
    await sweepProblems(new Date(T0 + 9 * DAY));
    expect((await all(ids.mate)).map((r) => [r.data.week, r.data.since])).toEqual([[1, (await all())[0].data.since]]);
  });
});

describe("a sync that fails", () => {
  it("closes only on a later good run of every source that had it", async () => {
    const shop = await add("SHOPIFY");
    const orders = await source("SHOPIFY_ORDERS", shop.id);
    const quotes = await source("SHOPIFY_QUOTES");
    await ran(quotes.id, T0 - DAY); // a good run before the problem proves nothing about it
    await ran(orders.id, T0, frozen);
    await ran(quotes.id, T0 + HOUR, frozen);
    expect(await open()).toEqual(["shopify-frozen"]);
    await ran(orders.id, T0 + DAY);
    expect(await open()).toHaveLength(1);
    for (const nothing of [{ reason: "failed" }, { reason: "failed", cause: "ours" }, { reason: "partial", cause: "account-skipped" }, down] as const) {
      await ran(quotes.id, T0 + DAY + HOUR, nothing);
      expect(await open()).toEqual(["shopify-frozen"]);
    }
    await ran(quotes.id, T0 + 2 * DAY);
    expect(await open()).toEqual([]);
  });

  it("another cause takes its place; nothing is called fixed", async () => {
    const s = await source("META_ADS", (await add("META_ADS")).id);
    await ran(s.id, T0, { reason: "permission", cause: "meta-account-access" });
    await ran(s.id, T0 + DAY, { reason: "permission", cause: "meta-payment-due" });
    expect((await all()).map((r) => [r.data.cause, r.data.fixedAt])).toEqual([["meta-payment-due", undefined]]);
  });

  it("ours and causes nobody can fix ring nobody", async () => {
    const s = await source("GOOGLE_ADS", (await add("GOOGLE_ADS")).id);
    await ran(s.id, T0, { reason: "failed", cause: "ours" });
    await ran(s.id, T0 + 3 * DAY, { reason: "rate_limited", cause: "google-ads-allowance" });
    expect(await all()).toEqual([]);
  });

  it("its connection's problem hides it, and a login refusal left on the result doesn't ring after a reconnect", async () => {
    const c = await add("META_ADS");
    const s = await source("META_ADS", c.id);
    await ran(s.id, T0, { reason: "permission", cause: "meta-payment-due" });
    await markReconnect(c.id, "meta-access-ended");
    expect(await open()).toEqual(["meta-access-ended"]);
    await prisma.integrationConnection.update({ where: { id: c.id }, data: { status: "ACTIVE", lastError: null, problem: null } });
    await ran(s.id, T0 + DAY, { reason: "reconnect", cause: "meta-access-ended" });
    expect(await open()).toEqual([]);
  });

  it("switched off, or its account disconnected: closed", async () => {
    const s = await source("SHOPIFY_QUOTES");
    await ran(s.id, T0, frozen);
    await prisma.dataSource.update({ where: { id: s.id }, data: { status: "OFF" } });
    await sweepProblems(new Date(T0 + DAY));
    expect(await all()).toEqual([]); // gone, not "fixed"
  });

  it("one that is always partial closes when it reads again, not when it only skipped the account", async () => {
    const s = await source("POST_METRICS");
    await ran(s.id, T0, { reason: "permission", cause: "meta-permission" });
    expect(await open()).toEqual(["meta-permission"]);
    await ran(s.id, T0 + DAY, { reason: "partial", cause: "account-skipped" });
    expect(await open()).toEqual(["meta-permission"]);
    await ran(s.id, T0 + 2 * DAY, { reason: "partial" });
    expect((await all()).map((r) => !!r.data.fixedAt)).toEqual([true]);
  });

  it("Google Ads switched off here: nothing rings, and an open one goes", async () => {
    vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
    await add("GOOGLE_ADS", marked("google-access-ended"));
    await ran((await source("GOOGLE_ADS")).id, T0, { reason: "permission", cause: "google-ads-access" });
    expect(await open()).toHaveLength(2);
    vi.stubEnv("GOOGLE_ADS_ENABLED", "");
    await sweepProblems(new Date(T0 + DAY));
    expect(await all()).toEqual([]);
  });

  it("a sync's notice is only for who can open its page", async () => {
    const mate = { workspaceId_userId: { workspaceId: ws, userId: ids.mate } };
    const { roleId } = await prisma.workspaceMember.findUniqueOrThrow({ where: mate });
    const role = await prisma.role.create({ data: { workspaceId: ws, slug: "connector", name: "connector", permissions: ["brand.read", "integrations.manage"] } });
    await prisma.workspaceMember.update({ where: mate, data: { roleId: role.id } });
    await add("INSTAGRAM", marked("meta-app-removed"));
    await ran((await source("META_ADS")).id, T0, { reason: "permission", cause: "meta-payment-due" });
    expect(await open(ids.mate)).toEqual(["meta-app-removed"]);
    expect((await open()).sort()).toEqual(["meta-app-removed", "meta-payment-due"]);
    // Written while they could open it, read after they can't.
    await prisma.notification.deleteMany({ where: { userId: ids.mate } });
    await prisma.notification.updateMany({ data: { userId: ids.mate } });
    expect((await listNotifications(ids.mate, ws, undefined, true)).notifications.map((x) => x.problem?.cause)).toEqual(["meta-app-removed"]);
    await prisma.workspaceMember.update({ where: mate, data: { roleId } });
  });
});

describe("a provider that is busy or doesn't answer", () => {
  it("rings after the second missed daily sync, not before, and once for busy and down", async () => {
    const s = await source("SHOPIFY_QUOTES");
    await ran(s.id, T0);
    await ran(s.id, T0 + DAY, down);
    await ran(s.id, T0 + DAY + HOUR, down); // a retry, or Sync now
    await sweepProblems(new Date(T0 + 2 * DAY - 600_000)); // over 47 h since the good one, but only one was missed
    expect(await all()).toEqual([]);
    await ran(s.id, T0 + 2 * DAY - 600_000, down);
    expect(await open()).toEqual(["provider-down"]);
    await ran(s.id, T0 + 3 * DAY, { reason: "rate_limited", cause: "provider-busy" });
    expect(await open()).toEqual(["provider-down"]);
    await ran(s.id, T0 + 4 * DAY);
    expect(await open()).toEqual([]);
  });

  it("never synced: counted from when it was added", async () => {
    const s = await source("SHOPIFY_QUOTES", null, new Date(T0));
    await ran(s.id, T0 + HOUR, down);
    await ran(s.id, T0 + DAY + HOUR, down);
    expect(await all()).toEqual([]);
    await ran(s.id, T0 + 2 * DAY + HOUR, down);
    expect(await open()).toHaveLength(1);
  });

  it("one always partial doesn't ring for one, does for two in a row, and a partial run is an answer", async () => {
    const s = await source("SHOPIFY_QUOTES"); // last whole run: never
    await ran(s.id, T0, { reason: "partial" });
    await ran(s.id, T0 + DAY, down);
    await ran(s.id, T0 + DAY + HOUR, down); // its retry: still one day missed
    expect(await all()).toEqual([]);
    await ran(s.id, T0 + 2 * DAY, { reason: "partial" });
    await ran(s.id, T0 + 3 * DAY, down);
    expect(await all()).toEqual([]);
    await ran(s.id, T0 + 4 * DAY, down);
    expect(await open()).toHaveLength(1);
    await ran(s.id, T0 + 5 * DAY, { reason: "partial" });
    expect((await all()).map((r) => !!r.data.fixedAt)).toEqual([true]);
  });

  it("products: an unknown last good sync rings late, never early", async () => {
    const shop = await add("SHOPIFY");
    const products = async (at: number, okAt: string | null | undefined) => {
      await prisma.brandProfile.updateMany({ where: scope(), data: { catalogSync: { at: iso(at), source: "SHOPIFY", count: 0, error: "x", reason: "failed", cause: "provider-down", connectionId: shop.id, okAt } } });
      await reconcileProblems(scope(), { now: new Date(at) });
    };
    await products(T0, null);
    await products(T0 + DAY, undefined);
    expect(await all()).toEqual([]);
    await products(T0 + 2 * DAY, null);
    expect(await open()).toEqual(["provider-down"]);
    expect((await all())[0].data.place).toBe("PRODUCTS");

    await prisma.notification.deleteMany();
    await prisma.transientEntry.deleteMany();
    await products(T0 + 5 * DAY, iso(T0 + 4 * DAY));
    expect(await all()).toEqual([]);
    await products(T0 + 6 * DAY, iso(T0 + 4 * DAY));
    expect(await open()).toHaveLength(1);
  });
});

describe("where it is called from", () => {
  const as = (f: () => SyncOutcome) => registerSync("SHOPIFY_QUOTES", async () => f());
  const run = (id: string) => runDataSync({ dataSourceId: id, ...scope(), kind: "SHOPIFY_QUOTES", mode: "manual" }, { jobId: "j1", leasedBy: "t" } as never).catch(() => undefined);

  it("a sync opens and closes it; a good run after a good one asks nothing", async () => {
    const s = await source("SHOPIFY_QUOTES");
    as(() => { throw new KnownFailure("x", "shopify-frozen"); });
    await run(s.id);
    expect(await open()).toEqual(["shopify-frozen"]);
    // A reconnect blanks the reason while the notice waits for the next run.
    await prisma.$executeRaw`UPDATE "DataSource" SET "lastResult" = "lastResult" || '{"reason": null, "error": null}' WHERE id = ${s.id}`;
    as(() => ({ count: 1 }));
    await run(s.id);
    expect(await open()).toEqual([]);
    const tx = vi.spyOn(prisma, "$transaction");
    await run(s.id);
    expect(tx).not.toHaveBeenCalled();
  });

  it("a notice that can't be written leaves the sync's result", async () => {
    const s = await source("SHOPIFY_QUOTES");
    as(() => ({ count: 0, reason: "permission", cause: "shopify-permission" }));
    vi.spyOn(prisma, "$transaction").mockRejectedValue(new Error("down"));
    await run(s.id);
    expect((await prisma.dataSource.findUniqueOrThrow({ where: { id: s.id } })).lastResult).toMatchObject({ cause: "shopify-permission" });
    vi.restoreAllMocks();
    expect(await all()).toEqual([]);
    await sweepProblems(new Date());
    expect(await open()).toEqual(["shopify-permission"]);
  });

  it("the product sync's job", async () => {
    await add("SHOPIFY", { externalAccountId: "shop.myshopify.com" });
    const job = async () => {
      await prisma.job.deleteMany();
      await enqueueCatalogSync(scope());
      await prisma.job.updateMany({ data: { runAt: new Date(0) } });
      await runDueJobs();
    };
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 402 })));
    await job();
    expect((await all()).map((r) => [r.data.cause, r.data.place])).toEqual([["shopify-frozen", "PRODUCTS"]]);
  });

  it("the sweep visits only businesses with a problem, and leaves archived ones", async () => {
    expect(await sweepProblems(new Date())).toBe(0);
    await add("INSTAGRAM", marked("meta-app-removed"));
    expect(await sweepProblems(new Date())).toBe(1);
    await prisma.brand.update({ where: { id: "pn-a" }, data: { status: "ARCHIVED" } });
    expect(await sweepProblems(new Date())).toBe(0);
    await prisma.brand.update({ where: { id: "pn-a" }, data: { status: "ACTIVE" } });
  });
});

describe("reading", () => {
  it("each is its own row with the server's sentence and link; the badge agrees; only who can fix it, and only a client that asks", async () => {
    await add("INSTAGRAM", marked("meta-app-removed"));
    await add("META_ADS", { tokenExpiresAt: new Date(Date.now() + 5 * DAY) });
    const ads = await add("META_ADS");
    const s = await source("META_ADS", ads.id);
    await ran(s.id, Date.now(), { reason: "permission", cause: "meta-payment-due" });
    const { notifications } = await listNotifications(ids.owner, ws, undefined, true);
    expect(notifications.map((x) => [x.kind, x.count, x.category, x.problem?.text.replace(/ends on .*/, "ends on"), x.action?.href]).sort()).toEqual([
      ["ACCOUNT_PROBLEM", 1, "action", "Meta's access to this ad account ends on", "/connections?problem=META_ADS"],
      ["ACCOUNT_PROBLEM", 1, "action", ACCOUNT_PROBLEMS["meta-app-removed"].text, "/connections?problem=INSTAGRAM"],
      ["ACCOUNT_PROBLEM", 1, "action", ACCOUNT_PROBLEMS["meta-payment-due"].text, "/ads?tab=ads"],
    ].sort());
    expect(JSON.stringify(notifications)).not.toContain(s.id);
    expect(await countUnread(ids.owner, ws, true)).toBe(3);
    // A web from before them.
    expect([(await listNotifications(ids.owner, ws)).notifications, await countUnread(ids.owner, ws)]).toEqual([[], 0]);
    expect([await markRead(ids.owner, ws, "all"), await countUnread(ids.owner, ws, true)]).toEqual([0, 3]);
    // Lost the permission.
    await prisma.notification.updateMany({ where: { userId: ids.mate }, data: { userId: ids.viewer } });
    expect([(await listNotifications(ids.viewer, ws, undefined, true)).notifications, await countUnread(ids.viewer, ws, true)]).toEqual([[], 0]);
  });

  it("reading one marks that one; a fixed one says so", async () => {
    const c = await add("INSTAGRAM", marked("meta-app-removed"));
    await add("PINTEREST", marked("access-ended"));
    await reconcileProblems(scope());
    const before = (await listNotifications(ids.owner, ws, undefined, true)).notifications;
    await markRead(ids.owner, ws, [before[0].id]);
    expect(await countUnread(ids.owner, ws, true)).toBe(1);
    await prisma.integrationConnection.update({ where: { id: c.id }, data: { status: "ACTIVE", problem: null, lastError: null } });
    await reconcileProblems(scope());
    const after = (await listNotifications(ids.owner, ws, undefined, true)).notifications.find((x) => x.problem?.provider === "INSTAGRAM")!;
    expect([after.category, !!after.problem?.fixedAt, !!after.readAt]).toEqual(["success", true, true]);
  });
});

describe("the person's own switch", () => {
  const put = (body: unknown) => flip(new Request("https://x", { method: "PUT", body: JSON.stringify(body) }));

  it("off clears theirs and writes no more, nobody else's change; on lets the sweep bring back what is broken", async () => {
    await add("INSTAGRAM", marked("meta-app-removed"));
    await sweepProblems(new Date());
    await markRead(ids.owner, ws, "all", true);
    expect(await (await readSwitch(new Request("https://x"))).json()).toEqual({ on: true });
    expect(await (await put({ on: false })).json()).toEqual({ on: false });
    await sweepProblems(new Date());
    expect([await open(), await open(ids.mate)]).toEqual([[], ["meta-app-removed"]]);
    await connectFailed({ ...scope(), userId: ids.owner, provider: "META", problem: "connect-refused" });
    expect(await all()).toEqual([]);
    await put({ on: true });
    await sweepProblems(new Date());
    expect((await all()).map((r) => r.readAt)).toEqual([null]);
  });

  it("turned off while a notice is being written leaves none", async () => {
    await add("INSTAGRAM", marked("meta-app-removed"));
    for (let i = 0; i < 8; i++) {
      await prisma.user.update({ where: { id: ids.owner }, data: { problemNotices: true } });
      await Promise.all([reconcileProblems(scope()), put({ on: false }), reconcileProblems(scope())]);
      expect(await open()).toEqual([]);
    }
  });

  it("a notice waits for a switch that is being saved", async () => {
    await add("INSTAGRAM", marked("meta-app-removed"));
    let late: Promise<void> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: ids.owner }, data: { problemNotices: false } });
      late = reconcileProblems(scope());
      await new Promise((r) => setTimeout(r, 300));
    });
    await late;
    expect([await open(), await open(ids.mate)]).toEqual([[], ["meta-app-removed"]]);
  });

  it("signed out, or no answer", async () => {
    expect((await put({ on: "no" })).status).toBe(400);
    who.userId = "";
    expect([(await put({ on: false })).status, (await readSwitch(new Request("https://x"))).status]).toEqual([401, 401]);
  });
});

describe("a connect that failed", () => {
  const visit = async (query: Record<string, string>) => callback(new Request(`https://x/cb?${new URLSearchParams(query)}`), { params: Promise.resolve({ provider: "pinterest" }) });
  const state = (userId = ids.owner) => createConnectState({ ...scope(), userId, provider: "PINTEREST" });
  beforeEach(() => {
    vi.stubEnv("PINTEREST_APP_ID", "a");
    vi.stubEnv("PINTEREST_APP_SECRET", "s");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })));
  });

  it("rings only who tried, once however many tries, without a reminder, until the next good connect", async () => {
    for (let i = 0; i < 3; i++) await visit({ code: "c", state: await state() });
    expect((await all()).map((r) => [r.data.cause, r.data.attempt])).toEqual([["connect-refused", true]]);
    expect(await all(ids.mate)).toEqual([]);
    await sweepProblems(new Date(Date.now() + 20 * DAY));
    expect(await all()).toHaveLength(1);
    const account = (externalAccountId: string) => ({ externalAccountId, displayName: "A", scopes: [], credentials: { accessToken: "t" }, tokenExpiresAt: null });
    await saveConnections({ ...scope(), userId: ids.mate, provider: "INSTAGRAM", accounts: [account("i")] });
    expect(await open()).toHaveLength(1);
    await saveConnections({ ...scope(), userId: ids.mate, provider: "PINTEREST", accounts: [account("p")] });
    expect((await all()).map((r) => [!!r.data.fixedAt, !!r.readAt])).toEqual([[true, true]]);
  });

  it("the provider's own refusal rings; their own Cancel and someone else's state don't", async () => {
    await visit({ error: "access_denied", state: await state() });
    await visit({ error: "server_error", state: await state(ids.mate) });
    await visit({ error: "server_error", state: "unknown" });
    await visit({ code: "c", state: await state(ids.mate) });
    expect([await all(), await all(ids.mate)]).toEqual([[], []]);
    await visit({ error: "server_error", state: await state() });
    expect(await open()).toEqual(["connect-no-answer"]);
  });

  it("a link that expired unused rings; one used before, the page alone", async () => {
    const used = await state();
    await visit({ code: "c", state: used });
    await prisma.notification.deleteMany();
    await prisma.oAuthStateTransaction.updateMany({ data: { consumedAt: new Date(Date.now() - HOUR) } });
    await visit({ code: "c", state: used });
    expect(await all()).toEqual([]);
    const late = await state();
    await prisma.oAuthStateTransaction.updateMany({ where: { consumedAt: null }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await visit({ code: "c", state: late });
    expect(await open()).toEqual(["connect-expired"]);
  });

  it("a pasted Shopify token and a store that doesn't answer ring; a mistyped form doesn't", async () => {
    const post = (route: typeof shopifyToken, body: object) => route(new Request("https://x", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve(scope()) });
    await post(shopifyToken, { shop: "", accessToken: "" });
    expect(await all()).toEqual([]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
    expect((await post(shopifyToken, { shop: "typo.myshopify.com", accessToken: "shpat_0123456789" })).status).toBe(502);
    expect(await all()).toEqual([]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 402 })));
    expect((await post(shopifyToken, { shop: "shop.myshopify.com", accessToken: "shpat_0123456789" })).status).toBe(502);
    expect(await open()).toEqual(["shopify-frozen"]);
    vi.stubEnv("UCP_PROFILE_URL", "");
    await post(shopifyMcp, { shop: "shop.myshopify.com" });
    expect(await all()).toHaveLength(1);
  });

  it("never throws", async () => {
    await expect(connectFailed({ workspaceId: "none", brandId: "none", userId: ids.owner, provider: "META", problem: "connect-refused" })).resolves.toBeUndefined();
  });
});
