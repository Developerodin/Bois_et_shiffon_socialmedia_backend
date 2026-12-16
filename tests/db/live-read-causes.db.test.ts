import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ perms: new Set(["ads.read", "analytics.read"]), brandId: "lr-a", userId: "u1", ws: "" }));
vi.mock("@/server/api/brand-route", () => ({
  authorizeBrandRoute: vi.fn(async () => ({ userId: auth.userId, workspaceId: auth.ws, brandId: auth.brandId, perms: auth.perms, clientReviewer: false })),
}));

import { encryptCredentials } from "@/server/crypto/credentials";
import { ANALYTICS_SCOPE } from "@/server/data/google-analytics";
import { RETRY_WAITS_MS } from "@/server/data/google-ads";
import { prisma } from "@/server/db/prisma";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { putTransient } from "@/server/db/transient";
import { GET as breakdown } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/breakdown/route";
import { GET as creatives } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/creatives/route";
import { GET as targeting } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/targeting/route";
import { GET as analytics } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/google/analytics/route";
import { GET as ai } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/search/ai/route";
import { GET as sources } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/search/sources/route";
import { markReconnect } from "@/server/services/stored-credentials";
import type { AccountProblemId } from "@/shared";

/** The live panels' error answers carry the cause beside today's status and text, through their routes; the providers are stubs. */
const params = Promise.resolve({ workspaceId: "w", brandId: "b" });
const RANGE = "from=2026-12-01&to=2026-12-02";
const GOOGLE = "1234567890";
const META_CAMPAIGN = "platform=META&accountId=act_111&campaignId=777";
const ask = (get: typeof targeting, query = RANGE) => get(new Request(`http://x/y?${query}`), { params });
const PANELS = {
  breakdown: () => ask(breakdown), creatives: () => ask(creatives, `${RANGE}&${META_CAMPAIGN}`), targeting: () => ask(targeting, META_CAMPAIGN),
  googleTargeting: () => ask(targeting, `platform=GOOGLE&accountId=${GOOGLE}&campaignId=111`),
  analytics: () => ask(analytics), ai: () => ask(ai, "from=2026-12-01&to=2026-12-02"), sources: () => ask(sources),
};
const ids: Record<string, string> = {};
let answer: () => Response;
let calls: number;
const metaError = (status: number, code: number, more: object = {}) => () => Response.json({ error: { message: "private text a@b.test", code, ...more } }, { status });
const googleError = (status: number, reason?: string) => () => Response.json({ error: { code: status, message: "private text a@b.test", ...(reason && { errors: [{ reason }] }) } }, { status });
const lastSync = (cause: AccountProblemId, reason = "permission") => prisma.dataSource.updateMany({ where: { kind: "META_ADS" }, data: { lastResult: { at: "2026-12-03T04:00:00Z", okAt: null, reason, cause, count: 0, error: "x" } } });
const body = async (res: Response) => {
  const b = await res.json();
  expect(JSON.stringify(b)).not.toMatch(/private|@|ya29|EAAB/);
  return { status: res.status, cause: b.cause, detail: b.detail as string };
};

beforeAll(async () => {
  auth.ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-live-causes" } })).id;
  const own = { workspaceId: auth.ws, brandId: "lr-a" };
  await prisma.brand.create({ data: { id: "lr-a", workspaceId: auth.ws, slug: "lr-a", displayName: "A" } });
  for (const provider of ["META_ADS", "GOOGLE_ADS", "GOOGLE"] as const) {
    ids[provider] = (await prisma.integrationConnection.create({ data: {
      ...own, provider, externalAccountId: provider, displayName: "owner@shop.test", scopes: [ANALYTICS_SCOPE], connectedByUserId: "u1", credentialKeyVersion: 1,
    } })).id;
  }
  const day = (d: string) => new Date(`${d}T00:00:00Z`);
  await prisma.dataSource.create({ data: { ...own, kind: "META_ADS", connectionId: ids.META_ADS, externalId: "act_111", label: "x", syncedThrough: day("2026-12-02") } });
  await prisma.dataSource.create({ data: { ...own, kind: "GOOGLE_ADS", connectionId: ids.GOOGLE_ADS, externalId: GOOGLE, label: "x" } });
  await prisma.dataSource.create({ data: { ...own, kind: "SEARCH_CONSOLE", connectionId: ids.GOOGLE, externalId: "sc-domain:shop.test", label: "x" } });
  await prisma.adCampaign.create({ data: { ...own, platform: "META", accountId: "act_111", campaignId: "777", name: "c", status: "ACTIVE", platformStatus: "x", readAt: new Date() } });
  await prisma.adCampaign.create({ data: { ...own, platform: "GOOGLE", accountId: GOOGLE, campaignId: "111", name: "c", status: "ACTIVE", platformStatus: "x", readAt: new Date() } });
  await prisma.adDay.create({ data: { ...own, platform: "META", accountId: "act_111", campaignId: "777", campaignName: "c", day: day("2026-12-01"), spend: 1, currency: "EUR", impressions: 1, clicks: 1, purchases: 0, purchaseValue: 0 } });
});
beforeEach(async () => {
  RETRY_WAITS_MS.splice(0, 2, 0, 0);
  vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
  vi.stubEnv("GOOGLE_ADS_API_BASE", "");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await prisma.transientEntry.deleteMany();
  await prisma.rateLimitBucket.deleteMany();
  await prisma.dataSource.updateMany({ data: { lastResult: { at: "2026-12-03T04:00:00Z", okAt: null, reason: null, count: 0, error: null } } });
  await prisma.integrationConnection.updateMany({ data: {
    status: "ACTIVE", problem: null, lastError: null, scopes: [ANALYTICS_SCOPE], tokenExpiresAt: new Date(Date.now() + 365 * 86_400_000),
    encryptedCredentials: encryptCredentials({ accessToken: "ya29.test", refreshToken: "rt" }),
  } });
  await putTransient("site-analytics:property:lr-a", { connectionId: ids.GOOGLE, propertyId: "properties/1", name: "Site" }, 86_400_000);
  calls = 0;
  vi.stubGlobal("fetch", vi.fn(async () => {
    calls++;
    return answer();
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const META = ["breakdown", "creatives", "targeting"] as const;

it.each(META)("%s: payment due or a disabled account, as the last sync found it, never says to reconnect", async (panel) => {
  answer = metaError(403, 200);
  for (const cause of ["meta-payment-due", "meta-account-disabled"] as const) {
    await lastSync(cause);
    const got = await body(await PANELS[panel]());
    expect(got).toMatchObject({ status: 409, cause });
    expect(got.detail).not.toMatch(/reconnect/i);
  }
});

it.each(META)("%s: a login refused just now, a missing permission, a fault of ours, busy, down, and a code we don't know", async (panel) => {
  const of = (a: () => Response) => {
    answer = a;
    return PANELS[panel]().then(body);
  };
  expect(await of(metaError(400, 190, { error_subcode: 460 }))).toEqual({ status: 409, cause: "meta-password-changed", detail: "Meta Ads access expired. Reconnect it in Connections." });
  expect(await of(metaError(403, 200))).toEqual({ status: 409, cause: "meta-permission", detail: "This Meta login can't read the ad account any more. Reconnect Meta Ads." });
  expect(await of(metaError(403, 200, { error_subcode: 5258003 }))).toMatchObject({ status: 409, cause: "ours" });
  expect(await of(metaError(400, 17))).toEqual({ status: 503, cause: "provider-busy", detail: "Meta is busy. Try again in a few minutes." });
  expect(await of(metaError(503, 2))).toEqual({ status: 502, cause: "provider-down", detail: "Meta didn't answer. Try again in a minute." });
  expect(await of(metaError(400, 100))).toEqual({ status: 502, cause: undefined, detail: "Meta didn't answer. Try again in a minute." });
});

it("creatives: a second try the account's allowance can't hold answers with the allowance, not as Meta's silence", async () => {
  await hitRateLimit("ads-live:META:act_111", 120, 3_600_000, 117);
  answer = metaError(400, 100);
  expect(await body(await PANELS.creatives())).toMatchObject({ status: 429, detail: "Meta has been asked about this ad account too often. Try again in an hour." });
  expect(calls).toBe(1);
});

it("AI results: a request Google doesn't accept says so, without 'try again in a minute'", async () => {
  answer = googleError(400);
  expect(await body(await PANELS.ai())).toEqual({ status: 502, cause: undefined, detail: "Google didn't accept this request for your site." });
});

it("an account marked before says why, as Connections does, and the provider isn't asked", async () => {
  await markReconnect(ids.META_ADS, "meta-app-removed");
  await markReconnect(ids.GOOGLE_ADS, "google-workspace-blocked");
  await markReconnect(ids.GOOGLE, "google-access-ended");
  for (const p of META) expect(await body(await PANELS[p]())).toMatchObject({ status: 409, cause: "meta-app-removed" });
  expect(await body(await PANELS.googleTargeting())).toMatchObject({ status: 409, cause: "google-workspace-blocked" });
  for (const p of ["analytics", "ai", "sources"] as const) expect(await body(await PANELS[p]())).toMatchObject({ status: 409, cause: "google-access-ended" });
  expect(calls).toBe(0);
});

it("an account marked by an older server, or disconnected, has no cause: today's words", async () => {
  await prisma.integrationConnection.updateMany({ data: { status: "ERROR", lastError: "Old text" } });
  expect(await body(await PANELS.breakdown())).toEqual({ status: 409, cause: undefined, detail: "Meta Ads access expired. Reconnect it in Connections." });
  await prisma.integrationConnection.updateMany({ data: { status: "REVOKED" } });
  for (const p of ["breakdown", "analytics", "ai"] as const) expect(await body(await PANELS[p]())).toMatchObject({ status: 409, cause: undefined });
});

it("a credentials key this server lacks is ours, on every panel; nothing is marked", async () => {
  vi.stubEnv("CREDENTIALS_ENCRYPTION_KEY", "");
  for (const p of Object.keys(PANELS) as (keyof typeof PANELS)[]) expect(await body(await PANELS[p]()), p).toMatchObject({ status: 503, cause: "ours" });
  expect(await prisma.integrationConnection.count({ where: { status: "ACTIVE" } })).toBe(3);
  expect(await prisma.transientEntry.count({ where: { key: { startsWith: "our-fault" } } })).toBe(0);
});

it("a Google renewal refused while the page waits says why", async () => {
  vi.stubEnv("GOOGLE_CLIENT_ID", "id");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "s");
  await prisma.integrationConnection.updateMany({ data: { tokenExpiresAt: new Date(Date.now() - 1000) } });
  answer = () => Response.json({ error: "admin_policy_enforced" }, { status: 400 });
  expect(await body(await PANELS.ai())).toMatchObject({ status: 409, cause: "google-workspace-blocked" });
  expect(await prisma.notification.count()).toBe(0);
});

it("search sources and AI results: the site, the permission, our project, busy", async () => {
  for (const [a, status, cause] of [
    [googleError(403, "forbidden"), 409, "google-site-access"], [googleError(403, "ACCESS_TOKEN_SCOPE_INSUFFICIENT"), 409, "google-scope-missing"],
    [googleError(403, "accessNotConfigured"), 409, "ours"], [googleError(403, "insufficientPermissions"), 409, undefined],
    [googleError(429), 503, "provider-busy"], [googleError(500), 502, "provider-down"], [googleError(401), 409, "google-access-ended"],
  ] as const) {
    answer = a;
    expect(await body(await PANELS.sources())).toMatchObject({ status, cause });
    expect(await body(await PANELS.ai())).toMatchObject({ status, cause });
  }
});

it("website figures: the permission left off (also before asking), the property lost, our project, busy", async () => {
  for (const [a, status, cause] of [
    [googleError(403), 409, "google-analytics-access"], [googleError(403, "ACCESS_TOKEN_SCOPE_INSUFFICIENT"), 409, "google-scope-missing"], [googleError(403, "SERVICE_DISABLED"), 409, "ours"],
    [googleError(429), 503, "provider-busy"], [googleError(500), 502, "provider-down"], [googleError(400), 502, undefined], [googleError(401), 409, "google-access-ended"],
  ] as const) {
    answer = a;
    expect(await body(await PANELS.analytics())).toMatchObject({ status, cause });
  }
  calls = 0;
  await prisma.integrationConnection.updateMany({ data: { scopes: [] } });
  expect(await body(await PANELS.analytics())).toEqual({ status: 409, cause: "google-scope-missing", detail: "Reconnect Google and allow Google Analytics." });
  expect(calls).toBe(0);
});
