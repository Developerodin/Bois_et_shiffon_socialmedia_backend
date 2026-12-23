import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ userId: "" }));
const access = vi.hoisted(() => ({ denied: false }));
vi.mock("@/auth", () => ({ auth: async () => (session.userId ? { user: { id: session.userId } } : null) }));
vi.mock("@/server/auth/access", async (orig) => ({ ...(await orig<object>()), requireBrandAccess: async () => ({}) }));
vi.mock("@/server/auth/permissions", async (orig) => ({
  ...(await orig<object>()),
  requirePermission: async () => {
    if (access.denied) throw new AccessDeniedError("no");
  },
}));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: async () => ({ workspaceId: ws, brandId: "cc-a", userId: "u1", perms: new Set(["integrations.manage"]) }) }));
// The pacing between AskCart calls and its retry waits return at once.
vi.mock("node:timers/promises", async (orig) => {
  const real = await orig<typeof import("node:timers/promises")>();
  return { ...real, setTimeout: vi.fn((_ms: number, value?: unknown, opts?: object) => real.setTimeout(0, value, opts)) };
});

import type { IntegrationProvider } from "@prisma/client";
import { GET as askCartCallback } from "@/app/api/v1/integrations/askcart/callback/route";
import { GET as callback } from "@/app/api/v1/integrations/[provider]/callback/route";
import { POST as start } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/start/route";
import { POST as systemToken } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/integrations/meta-ads/system-token/route";
import { POST as shopifyToken } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/integrations/shopify/route";
import { POST as askCart } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/integrations/shopify/askcart/route";
import "@/server/jobs/runner"; // registers every kind's runner
import { AccessDeniedError } from "@/server/auth/errors";
import { encryptCredentials } from "@/server/crypto/credentials";
import { inbox } from "@/server/customers/inbox";
import { channelAnalytics } from "@/server/data/channel-analytics";
import { runDataSync } from "@/server/data/sources";
import { GRAPH } from "@/server/integrations/meta-version";
import { prisma } from "@/server/db/prisma";
import { businessProfile } from "@/server/google/business";
import { listMetaAdAccounts } from "@/server/integrations/meta-ads";
import { providerSlug } from "@/server/integrations/providers";
import { accessToken, createConnectState, disconnect, refreshExpiringTokens, saveConnections, toConnectionDto } from "@/server/services/connections";
import { liveFaults } from "@/server/services/our-faults";
import { resetAskCartPace } from "@/server/shopify/askcart";
import { askCartToken } from "@/server/shopify/askcart-token";
import { ACCOUNT_PROBLEMS, isConnectFailure, type AccountProblemId, type DataSourceKind } from "@/shared";

/** Why a connection broke, kept on it and sent with it; and why connecting failed. Real adapters, only `fetch` stubbed. */
let ws = "";
const scope = () => ({ workspaceId: ws, brandId: "cc-a" });
const me = () => ({ ...scope(), userId: "u1" });
const DAY = 86_400_000;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "retry-after": "0" } });
const answer = (body: unknown, status = 200) => vi.stubGlobal("fetch", vi.fn(async () => json(body, status)));
/** Meta's refusal of a login. Its text carries what must never be stored. */
const meta = (code: number, subcode?: number) => ({ error: { message: "PROVIDER TEXT Error validating access token", type: "OAuthException", code, ...(subcode && { error_subcode: subcode }) } });
const add = (provider: IntegrationProvider, data: object = {}, creds: object = { accessToken: "old", refreshToken: "r1" }) =>
  prisma.integrationConnection.create({
    data: { ...scope(), provider, externalAccountId: `${provider}-1`, displayName: "owner@shop.test", scopes: [], credentialKeyVersion: 1, connectedByUserId: "u1", encryptedCredentials: encryptCredentials(creds, 1), ...data },
  });
const row = (id: string) => prisma.integrationConnection.findUniqueOrThrow({ where: { id } });
/** Marked with the cause and its own sentence, and sent so. */
async function marked(id: string, cause: AccountProblemId) {
  const c = await row(id);
  expect(c).toMatchObject({ status: "ERROR", problem: cause, lastError: ACCOUNT_PROBLEMS[cause].text });
  expect(c.lastError).not.toMatch(/@|PROVIDER TEXT|[{}]/);
  expect(toConnectionDto(c).problem).toEqual({ cause });
}
const swallow = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e);
const run = async (kind: DataSourceKind, connectionId: string) => {
  const s = await prisma.dataSource.create({ data: { ...scope(), kind, externalId: "act_1", connectionId } });
  await swallow(runDataSync({ dataSourceId: s.id, ...scope(), kind, mode: "manual" }, { jobId: "j1", token: "t", signal: new AbortController().signal } as never));
  return (await prisma.dataSource.findUniqueOrThrow({ where: { id: s.id } })).lastResult as Record<string, unknown>;
};

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-connection-causes" } })).id;
  await prisma.brand.create({ data: { id: "cc-a", workspaceId: ws, slug: "cc-a", displayName: "A" } });
  await prisma.brandProfile.create({ data: scope() });
});
beforeEach(async () => {
  session.userId = "u1";
  access.denied = false;
  resetAskCartPace();
  for (const k of ["ASKCART_URL", "ASKCART_SECRET", "ASKCART_CLIENT_ID", "ASKCART_CLIENT_SECRET", "GOOGLE_ADS_ENABLED"]) vi.stubEnv(k, "");
  for (const k of ["GOOGLE_CLIENT", "REDDIT_CLIENT", "PINTEREST_APP", "INSTAGRAM_APP", "THREADS_APP", "META_APP"]) {
    vi.stubEnv(`${k}_ID`, "app");
    vi.stubEnv(`${k}_SECRET`, "shh");
  }
  await prisma.dataSource.deleteMany();
  await prisma.job.deleteMany();
  await prisma.oAuthStateTransaction.deleteMany();
  await prisma.integrationConnection.deleteMany();
  await prisma.rateLimitBucket.deleteMany();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("why a login can't be renewed", () => {
  it.each<[IntegrationProvider, string, unknown, AccountProblemId]>([
    ["INSTAGRAM", "no subcode", meta(190), "meta-access-ended"],
    ["INSTAGRAM", "102", meta(102), "meta-access-ended"],
    ["INSTAGRAM", "expired (463)", meta(190, 463), "meta-access-ended"],
    ["INSTAGRAM", "a subcode we don't know", meta(190, 999), "meta-access-ended"],
    ["THREADS", "app removed (458)", meta(190, 458), "meta-app-removed"],
    ["INSTAGRAM", "checkpoint (459)", meta(190, 459), "meta-confirm-in-app"],
    ["INSTAGRAM", "password (460)", meta(190, 460), "meta-password-changed"],
    ["THREADS", "unconfirmed (464)", meta(190, 464), "meta-confirm-in-app"],
    ["INSTAGRAM", "Page role (492)", meta(190, 492), "meta-page-role-lost"],
    ["GOOGLE", "invalid_grant", { error: "invalid_grant", error_description: "PROVIDER TEXT" }, "google-access-ended"],
    ["YOUTUBE", "invalid_grant", { error: "invalid_grant" }, "google-access-ended"],
    ["GOOGLE_ADS", "a Workspace policy", { error: "admin_policy_enforced" }, "google-workspace-blocked"],
    ["PINTEREST", "invalid_grant", { error: "invalid_grant" }, "access-ended"],
    ["REDDIT", "no renewing yet", {}, "reddit-access-ended"],
    ["META_ADS", "no renewing", {}, "meta-access-ended"],
  ])("%s, %s", async (provider, _name, body, cause) => {
    answer(body, 400);
    const c = await add(provider, { tokenExpiresAt: new Date(Date.now() - 1000) });
    await swallow(accessToken(c));
    await marked(c.id, cause);
  });

  it("Google letting only our own organization in is ours: not marked, reported once", async () => {
    answer({ error: "org_internal", error_description: "PROVIDER TEXT" }, 400);
    const c = await add("GOOGLE_BUSINESS", { tokenExpiresAt: new Date(Date.now() - 1000) });
    expect(await swallow(accessToken(c))).toMatchObject({ fault: "google-app-internal" });
    await refreshExpiringTokens();
    expect(await row(c.id)).toMatchObject({ status: "ACTIVE", problem: null });
    expect((await liveFaults()).map((f) => f.text)).toEqual(["Google lets only our own organization's accounts use our app"]);
  });

  it("a renewal refused after someone reconnected marks nothing", async () => {
    const c = await add("INSTAGRAM", { tokenExpiresAt: new Date(Date.now() - 1000) });
    vi.stubGlobal("fetch", vi.fn(async () => {
      await prisma.integrationConnection.update({ where: { id: c.id }, data: { encryptedCredentials: encryptCredentials({ accessToken: "new" }, 1) } });
      return json(meta(190, 460), 400);
    }));
    await swallow(accessToken(c));
    expect(await row(c.id)).toMatchObject({ status: "ACTIVE", problem: null });
  });
});

describe("why a login is refused while reading", () => {
  it("Meta Ads: the connection has the cause, and the sync too beside its reason", async () => {
    const c = await add("META_ADS");
    answer(meta(190, 460), 400);
    const last = await run("META_ADS", c.id);
    await marked(c.id, "meta-password-changed");
    expect(last).toMatchObject({ reason: "reconnect", cause: "meta-password-changed" });
  });

  it("posts, a channel's numbers, the inbox and the ad account list", async () => {
    answer(meta(190, 458), 400);
    const ig = await add("INSTAGRAM");
    const item = await prisma.contentItem.create({ data: { ...scope(), title: "P", channel: "INSTAGRAM_POST" } });
    const at = new Date(Date.now() - DAY);
    await prisma.publicationAttempt.create({
      data: { ...scope(), contentItemId: item.id, contentVersionId: "v", packageHash: "h", connectionId: ig.id, provider: "INSTAGRAM", target: {}, status: "PUBLISHED", runAt: at, publishedAt: at, externalId: "e1", createdByUserId: "u1" },
    });
    await run("POST_METRICS", ig.id);
    await marked(ig.id, "meta-app-removed");

    const again = async () => prisma.integrationConnection.update({ where: { id: ig.id }, data: { status: "ACTIVE", lastError: null, problem: null } });
    await again();
    await channelAnalytics(scope(), "instagram", 7);
    await marked(ig.id, "meta-app-removed");
    await prisma.integrationConnection.update({ where: { id: ig.id }, data: { status: "ACTIVE", lastError: null, problem: null, scopes: ["instagram_business_manage_messages"] } });
    await inbox(me());
    await marked(ig.id, "meta-app-removed");

    const ads = await add("META_ADS");
    await swallow(listMetaAdAccounts(me(), ads.id));
    await marked(ads.id, "meta-app-removed");
  });

  it("Pinterest's numbers and Search Console", async () => {
    answer({ code: 2, message: "PROVIDER TEXT" }, 401);
    const pin = await add("PINTEREST");
    await channelAnalytics(scope(), "pinterest", 7);
    await marked(pin.id, "access-ended");
    const google = await add("GOOGLE");
    await run("SEARCH_CONSOLE", google.id);
    await marked(google.id, "google-access-ended");
  });

  it.each<[string, number, unknown, AccountProblemId | null]>([
    ["refused", 401, {}, "google-access-ended"],
    ["no access to the profile", 403, { error: { code: 403, message: "PROVIDER TEXT", status: "PERMISSION_DENIED" } }, "google-business-access"],
    ["a permission left off", 403, { error: { code: 403, details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } }, "google-scope-missing"],
    ["the API off in our project", 403, { error: { code: 403, details: [{ reason: "SERVICE_DISABLED" }] } }, null],
    ["a limit", 403, { error: { code: 403, errors: [{ reason: "rateLimitExceeded" }] } }, null],
    ["a page that isn't Google's answer", 403, "<html>Forbidden</html>", null],
    ["gone", 404, {}, null],
  ])("Business Profile: %s", async (_name, status, body, cause) => {
    const c = await add("GOOGLE_BUSINESS", { externalAccountId: "accounts/1/locations/2" });
    answer(body, status);
    expect(await swallow(businessProfile(me()))).toBeInstanceOf(Error);
    if (cause) await marked(c.id, cause);
    else expect(await row(c.id)).toMatchObject({ status: "ACTIVE", problem: null });
  });

  it("Business Profile refuses the hour's access: renewed and asked once more, and marked only when Google refuses to renew", async () => {
    const c = await add("GOOGLE_BUSINESS", { externalAccountId: "accounts/1/locations/2", tokenExpiresAt: new Date(Date.now() + 40 * 60_000) });
    const renewal = { status: 200, works: true };
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("oauth2.googleapis.com")) return json(renewal.status === 200 ? { access_token: "new", expires_in: 3600 } : { error: "x" }, renewal.status);
      return renewal.works && new Headers(init?.headers).get("authorization") === "Bearer new" ? json({ title: "Shop" }) : json({ error: { code: 401 } }, 401);
    }));
    const again = () => prisma.integrationConnection.update({ where: { id: c.id }, data: { encryptedCredentials: encryptCredentials({ accessToken: "old", refreshToken: "r1" }, 1) } });
    expect(await businessProfile(me())).toMatchObject({ connected: true, name: "Shop" });

    await again();
    renewal.works = false; // refused with fresh access too: not the login
    expect(await swallow(businessProfile(me()))).toMatchObject({ status: 502 });
    expect(await row(c.id)).toMatchObject({ status: "ACTIVE", problem: null });

    await again();
    renewal.status = 503; // Google can't say now
    expect(await swallow(businessProfile(me()))).toBeInstanceOf(Error);
    expect(await row(c.id)).toMatchObject({ status: "ACTIVE", problem: null });

    renewal.status = 400;
    expect(await swallow(businessProfile(me()))).toMatchObject({ status: 409 });
    await marked(c.id, "google-access-ended");
  });

  it.each<[number, string, AccountProblemId]>([
    [401, "unauthorized", "askcart-access-ended"],
    [403, "insufficient_scope", "askcart-permission"],
    [503, "store_not_connected", "askcart-not-installed"],
  ])("AskCart %s %s", async (status, error, cause) => {
    vi.stubEnv("ASKCART_URL", "https://askcart.test");
    vi.stubEnv("ASKCART_CLIENT_ID", "id");
    vi.stubEnv("ASKCART_CLIENT_SECRET", "s");
    const c = await add("SHOPIFY", { externalAccountId: "shop.myshopify.com", scopes: ["askcart"] });
    answer({ error }, status);
    await run("SHOPIFY_ORDERS", c.id);
    await marked(c.id, cause);
  });

  it("AskCart refuses to renew; a pasted Shopify token is refused", async () => {
    vi.stubEnv("ASKCART_URL", "https://askcart.test");
    vi.stubEnv("ASKCART_CLIENT_ID", "id");
    vi.stubEnv("ASKCART_CLIENT_SECRET", "s");
    answer({ error: "invalid_grant" }, 400);
    const ask = await add("SHOPIFY", { externalAccountId: "a.myshopify.com", scopes: ["askcart"], tokenExpiresAt: new Date(Date.now() - 1000) });
    await swallow(askCartToken(ask));
    await marked(ask.id, "askcart-access-ended");

    answer({}, 401);
    const shop = await add("SHOPIFY", { externalAccountId: "b.myshopify.com" });
    await run("SHOPIFY_ORDERS", shop.id);
    await marked(shop.id, "shopify-token-refused");
  });
});

describe("what clears it", () => {
  const BROKEN = { status: "ERROR" as const, problem: "meta-password-changed", lastError: ACCOUNT_PROBLEMS["meta-password-changed"].text };
  const account = (id: string, tokenExpiresAt: Date | null = null) => ({ externalAccountId: id, displayName: "A", scopes: [], credentials: { accessToken: "new" }, tokenExpiresAt });

  it("a reconnect (both ways of saving) and a disconnect", async () => {
    const c = await add("META_ADS", BROKEN);
    await saveConnections({ ...me(), provider: "META_ADS", accounts: [account("META_ADS-1")] });
    expect(await row(c.id)).toMatchObject({ status: "ACTIVE", lastError: null, problem: null });
    await prisma.integrationConnection.update({ where: { id: c.id }, data: BROKEN });
    await saveConnections({ ...me(), provider: "META_ADS", accounts: [account("META_ADS-1", new Date(Date.now() + 60 * DAY))], keep: true });
    expect(await row(c.id)).toMatchObject({ status: "ACTIVE", lastError: null, problem: null });
    await prisma.integrationConnection.update({ where: { id: c.id }, data: BROKEN });
    await disconnect({ ...me(), connectionId: c.id });
    expect(await row(c.id)).toMatchObject({ status: "REVOKED", problem: null });
  });

  it("a renewal, AskCart's too (an older version reconnected it and left the cause)", async () => {
    const stale = { problem: "google-access-ended", tokenExpiresAt: new Date(Date.now() - 1000) };
    const g = await add("GOOGLE", stale);
    answer({ access_token: "new", expires_in: 3600 });
    await accessToken(g);
    expect(await row(g.id)).toMatchObject({ status: "ACTIVE", problem: null });
    vi.stubEnv("ASKCART_URL", "https://askcart.test");
    vi.stubEnv("ASKCART_CLIENT_ID", "id");
    vi.stubEnv("ASKCART_CLIENT_SECRET", "s");
    const a = await add("SHOPIFY", { ...stale, externalAccountId: "a.myshopify.com", scopes: ["askcart"] });
    await askCartToken(a);
    expect(await row(a.id)).toMatchObject({ status: "ACTIVE", problem: null });
  });
});

describe("what a connection is sent with", () => {
  it("a mark by an older version keeps its sentence and names no cause, also over a cause left behind", async () => {
    const old = { status: "ERROR" as const, lastError: "Access expired. Reconnect Shop." };
    for (const problem of [null, "meta-password-changed", "from-a-newer-server", "constructor"]) {
      const sent = toConnectionDto(await add("META", { ...old, problem, externalAccountId: `p-${problem}` }));
      expect(sent.lastError).toBe(old.lastError);
      expect(sent).not.toHaveProperty("problem");
    }
  });

  it("a working login that can't renew itself says when it ends, from 7 days ahead", async () => {
    const ends = (days: number) => new Date(Date.now() + days * DAY);
    const sent = async (provider: IntegrationProvider, tokenExpiresAt: Date | null, data: object = {}) => toConnectionDto(await add(provider, { tokenExpiresAt, externalAccountId: `${Math.random()}`, ...data }));
    const soon = ends(6);
    expect((await sent("META_ADS", soon, { lastError: "Reconnect Meta Ads before 2026-12-20." })).problem).toEqual({ cause: "meta-access-ending", until: soon.toISOString() });
    for (const [provider, at] of [["META_ADS", ends(8)], ["META_ADS", null], ["META_ADS", ends(-1)], ["INSTAGRAM", soon], ["GOOGLE", soon]] as const) {
      expect(await sent(provider, at)).not.toHaveProperty("problem");
    }
  });
});

describe("why connecting failed, on the way back", () => {
  const to = (res: Response) => new URL(new URL(res.headers.get("location")!).searchParams.get("next") ?? res.headers.get("location")!, "https://x").searchParams;
  const visit = async (provider: IntegrationProvider, query: Record<string, string>) =>
    to(await callback(new Request(`https://x/cb?${new URLSearchParams(query)}`), { params: Promise.resolve({ provider: providerSlug(provider) }) }));
  const arrive = async (provider: IntegrationProvider) => visit(provider, { code: "c", state: await createConnectState({ ...me(), provider }) });

  it.each([
    [{ error: "access_denied" }, "connect-cancelled"],
    [{ error: "access_denied", error_reason: "user_denied", error_description: "PROVIDER TEXT" }, "connect-cancelled"],
    [{ error: "server_error" }, "connect-no-answer"],
    [{ error: "temporarily_unavailable" }, "connect-no-answer"],
    [{ error: "invalid_scope" }, "ours"],
    [{ error: "admin_policy_enforced" }, "google-workspace-blocked"],
    [{ error: "org_internal" }, "ours"],
    [{ error: "anything_else" }, "connect-refused"],
    [{}, "connect-refused"],
  ])("%j: %s, today's text beside it", async (query, id) => {
    for (const q of [await visit("GOOGLE", { state: "s", ...query }), to(await askCartCallback(new Request(`https://x/cb?${new URLSearchParams({ state: "s", ...query })}`)))]) {
      expect(q.get("connectProblem")).toBe(id);
      expect(q.get("connectError")).toBe("Connection was cancelled or denied");
    }
  });

  it("the link, the person, their rights", async () => {
    expect((await visit("INSTAGRAM", { code: "c", state: "never-issued" })).get("connectProblem")).toBe("connect-expired");
    access.denied = true;
    expect((await arrive("INSTAGRAM")).get("connectProblem")).toBe("connect-not-allowed");
    access.denied = false;
    session.userId = "";
    expect((await arrive("INSTAGRAM")).get("connectProblem")).toBe("connect-signed-out");
    expect(to(await askCartCallback(new Request("https://x/cb?code=c&state=s"))).get("connectProblem")).toBe("connect-signed-out");
  });

  it.each<[string, IntegrationProvider, () => void, string]>([
    ["no answer", "INSTAGRAM", () => void vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed")))), "connect-no-answer"],
    ["down", "INSTAGRAM", () => answer({}, 503), "connect-no-answer"],
    ["busy", "THREADS", () => answer(meta(4), 400), "connect-no-answer"],
    ["our keys", "GOOGLE", () => answer({ error: "invalid_client", error_description: "PROVIDER TEXT" }, 401), "ours"],
    ["our app paused", "META_ADS", () => answer({ error: { message: "App not active: PROVIDER TEXT", code: 200 } }, 400), "ours"],
    ["the API off in our project", "YOUTUBE", () => vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("oauth2.googleapis.com")
      ? json({ access_token: "a", expires_in: 3600, scope: "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly" })
      : json({ error: { code: 403, message: "PROVIDER TEXT", details: [{ reason: "SERVICE_DISABLED" }] } }, 403)))), "ours"],
    ["no keys here", "GOOGLE", () => void vi.stubEnv("GOOGLE_CLIENT_ID", ""), "ours"],
    ["refused", "PINTEREST", () => answer({ error: "invalid_grant" }, 400), "connect-refused"],
    ["a box left unticked", "YOUTUBE", () => answer({ access_token: "a", expires_in: 3600, scope: "openid" }), "connect-youtube-permission"],
    ["no Page", "META", () => answer({ access_token: "a", data: [] }), "connect-no-page"],
    ["no Business Profile", "GOOGLE_BUSINESS", () => answer({ access_token: "a", expires_in: 3600, scope: "openid" }), "connect-no-business-profile"],
  ])("%s", async (_name, provider, stub, id) => {
    stub();
    const q = await arrive(provider);
    expect(q.get("connectProblem")).toBe(id);
    expect(isConnectFailure(id)).toBe(true);
    expect(q.get("connectError")).toBeTruthy();
    expect(q.toString()).not.toMatch(/PROVIDER/);
  });

  it("AskCart: another store, a refusal, no answer", async () => {
    vi.stubEnv("ASKCART_URL", "https://askcart.test");
    vi.stubEnv("ASKCART_CLIENT_ID", "id");
    vi.stubEnv("ASKCART_CLIENT_SECRET", "s");
    const back = async () => {
      const state = await createConnectState({ ...me(), provider: "SHOPIFY", codeVerifier: "v", shop: "a.myshopify.com" });
      return to(await askCartCallback(new Request(`https://x/cb?code=c&state=${state}`))).get("connectProblem");
    };
    answer({ access_token: "t", shop: { domain: "b.myshopify.com" } });
    expect(await back()).toBe("connect-other-store");
    answer({ error: "invalid_grant" }, 400);
    expect(await back()).toBe("connect-refused");
    answer({ error: "invalid_client" }, 401);
    expect(await back()).toBe("ours");
    answer({}, 502);
    expect(await back()).toBe("connect-no-answer");
  });
});

describe("why connecting failed, in the connect routes' answers", () => {
  type Route = (request: Request, context: { params: Promise<{ workspaceId: string; brandId: string }> }) => Promise<Response>;
  const post = async (route: Route, body: object) => {
    const res = await route(new Request("https://x", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve(scope()) });
    return (await res.json()) as { detail?: string; connectProblem?: string };
  };

  it("a provider this server has no keys for, or switched off", async () => {
    vi.stubEnv("PINTEREST_APP_ID", "");
    expect(await post(start, { provider: "PINTEREST" })).toMatchObject({ detail: "Pinterest isn't set up yet (missing app keys)", connectProblem: "ours" });
    expect(await post(start, { provider: "GOOGLE_ADS" })).toMatchObject({ connectProblem: "ours" });
  });

  it("a Shopify token", async () => {
    const token = { shop: "shop.myshopify.com", accessToken: "shpat_0123456789" };
    const scopes = (...handles: string[]) => ({ data: { shop: { name: "S" }, currentAppInstallation: { accessScopes: handles.map((handle) => ({ handle })) } } });
    for (const [body, status, id] of [
      [{}, 401, "shopify-token-refused"], [{}, 402, "shopify-frozen"], [{}, 403, "shopify-locked"], [{}, 404, "shopify-not-found"],
      [{}, 503, "connect-no-answer"], [scopes("read_orders"), 200, "shopify-permission"],
    ] as const) {
      answer(body, status);
      expect(await post(shopifyToken, token)).toMatchObject({ connectProblem: id });
    }
    expect(await post(shopifyToken, { shop: "" })).not.toHaveProperty("connectProblem"); // a mistyped form isn't an attempt
  });

  it("AskCart's one store", async () => {
    expect(await post(askCart, {})).toMatchObject({ connectProblem: "ours" });
    vi.stubEnv("ASKCART_URL", "https://askcart.test");
    vi.stubEnv("ASKCART_SECRET", "s");
    for (const [error, status, id] of [["x", 401, "ours"], ["store_not_connected", 503, "askcart-not-installed"], ["store_reconnect_needed", 503, "askcart-store-lapsed"], ["access_denied", 403, "askcart-data-access"], ["x", 502, "connect-no-answer"]] as const) {
      answer({ error }, status);
      expect(await post(askCart, {})).toMatchObject({ connectProblem: id });
    }
  });

  it("a Meta system token", async () => {
    const token = { token: "EAAB0123456789012345678" };
    const good = { app_id: "app", type: "SYSTEM_USER", is_valid: true, expires_at: 0, scopes: ["ads_read"] };
    const check = (debug: object, accounts: object[] = []) =>
      vi.stubGlobal("fetch", vi.fn(async (url: string) => json(url === `${GRAPH}/` ? [{ code: 200, body: JSON.stringify({ data: debug }) }] : { data: accounts })));
    for (const [debug, id] of [[{ is_valid: false }, "connect-refused"], [{ ...good, scopes: [] }, "connect-permission-missing"], [good, "connect-no-account"]] as const) {
      await prisma.rateLimitBucket.deleteMany();
      check(debug);
      expect(await post(systemToken, token)).toMatchObject({ connectProblem: id });
    }
    check(good, Array.from({ length: 51 }, (_, i) => ({ id: `act_${i}`, name: "A", currency: "EUR", timezone_name: "UTC", account_status: 1 })));
    expect(await post(systemToken, token)).toMatchObject({ connectProblem: "connect-too-many-accounts" });
    await prisma.rateLimitBucket.deleteMany();
    answer({}, 503);
    expect(await post(systemToken, token)).toMatchObject({ connectProblem: "connect-no-answer" });
  });
});
