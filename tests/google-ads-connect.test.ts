// Shapes from Google's v26 docs (tests/fixtures/google-ads, built from the docs, not recorded).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import errors from "./fixtures/google-ads/errors.json";
import accessible from "./fixtures/google-ads/accessible-customers.json";

const db = vi.hoisted(() => ({
  integrationConnection: { updateMany: vi.fn(async () => ({ count: 1 })), findMany: vi.fn(async (): Promise<unknown[]> => []) },
  oAuthStateTransaction: {
    create: vi.fn(async () => ({})),
    findUnique: vi.fn(async (): Promise<unknown> => ({ codeVerifier: null })),
    updateMany: vi.fn(async () => ({ count: 1 })),
    findUniqueOrThrow: vi.fn(async () => ({ workspaceId: "w1", brandId: "b1" })),
  },
}));
const budget = vi.hoisted(() => ({ charge: vi.fn(async (): Promise<{ ok: true } | { ok: false; message: string }> => ({ ok: true })) }));
vi.mock("@/server/db/prisma", () => ({ prisma: db }));
const limits = vi.hoisted(() => ({ hit: vi.fn(async () => ({ allowed: true, count: 1 })) }));
vi.mock("@/server/auth/rate-limit", () => ({ hitRateLimit: limits.hit }));
vi.mock("@/server/integrations/google-ads-budget", () => ({ chargeGoogleAds: budget.charge }));
vi.mock("@/server/auth/access", () => ({ requireBrandAccess: vi.fn(async () => ({})) }));
vi.mock("@/server/auth/permissions", () => ({ requirePermission: vi.fn(async () => ({})) }));
vi.mock("@/server/crypto/credentials", () => ({ currentKeyVersion: () => 1, encryptCredentials: () => "sealed", decryptCredentials: () => ({ accessToken: "old-at", refreshToken: "rt" }) }));

import { PROVIDERS, PROVIDER_SLUGS, ProviderError } from "@/server/integrations/providers";
import { googleAdsApi } from "@/server/integrations/google-ads-api";
import { accessToken, completeConnect, ConnectionError, listProviders, startConnect } from "@/server/services/connections";
import type { IntegrationConnection } from "@prisma/client";

const ADWORDS = "https://www.googleapis.com/auth/adwords";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Google's token answer, userinfo, then listAccessibleCustomers (any reply). Records every call. */
function google(scope: string, list: [number, unknown] = [200, accessible]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "ya29.secret", refresh_token: "1//rt-secret", expires_in: 3599, scope });
    if (url.startsWith("https://openidconnect.googleapis.com/v1/userinfo")) return json({ sub: "1089", email: "ads@shop.test" });
    if (url.endsWith("/v26/customers:listAccessibleCustomers")) return json(list[1], list[0]);
    return json({}, 404);
  }));
  return calls;
}
const exchange = () => PROVIDERS.GOOGLE_ADS.exchange({ code: "c", clientId: "id", secret: "s", redirectUri: "https://app/cb" });

let logs: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("GOOGLE_CLIENT_ID", "id");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "secret");
  logs = [vi.spyOn(console, "error").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {})];
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const l of logs) l.mockRestore();
});
/** Nothing logged carries a token or a URL. */
const logged = () => JSON.stringify(logs.flatMap((l) => l.mock.calls));

describe("Google Ads connect", () => {
  it("asks for openid, email and adwords, offline, with consent, without the login's other grants", () => {
    const url = new URL(PROVIDERS.GOOGLE_ADS.authorizeUrl({ clientId: "id", redirectUri: "https://app/cb", state: "st", scope: PROVIDERS.GOOGLE_ADS.scopes.join(",") }));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("scope")).toBe(`openid email ${ADWORDS}`);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("include_granted_scopes")).toBeNull();
    expect(PROVIDERS.GOOGLE_ADS.envId).toBe("GOOGLE_CLIENT_ID");
    expect(PROVIDER_SLUGS.google_ads).toBe("GOOGLE_ADS");
  });

  it("makes one connection per login, named by its email, after checking it reaches an ad account", async () => {
    const calls = google(`openid email ${ADWORDS}`);
    const [a, ...rest] = await exchange();
    expect(rest).toEqual([]);
    expect([a.externalAccountId, a.displayName]).toEqual(["1089", "ads@shop.test"]);
    expect(a.credentials).toEqual({ accessToken: "ya29.secret", refreshToken: "1//rt-secret" });
    const list = calls.find((c) => c.url.includes("listAccessibleCustomers"))!;
    expect(list.url).toBe("https://googleads.googleapis.com/v26/customers:listAccessibleCustomers");
    const h = new Headers(list.init?.headers);
    expect(h.get("authorization")).toBe("Bearer ya29.secret");
    expect(h.get("developer-token")).toBeNull();
    expect(budget.charge).toHaveBeenCalledWith("sync", 1, null); // the syncs' share, outside any brand's or workspace's cap
  });

  it("with the day's shared count used up, refuses with fixed text and no Google Ads call", async () => {
    budget.charge.mockResolvedValueOnce({ ok: false, message: "Google Ads has been asked too often today. Try again tomorrow." });
    const calls = google(`openid email ${ADWORDS}`);
    await expect(exchange()).rejects.toThrow(new ProviderError("Google Ads has been asked too often today. Try again tomorrow.", undefined, undefined, { connect: "connect-google-ads-allowance" }));
    expect(calls.some((c) => c.url.includes("googleads"))).toBe(false);
  });

  it("refuses a consent without adwords, with fixed text and no Google Ads call", async () => {
    const calls = google("openid email");
    await expect(exchange()).rejects.toThrow("Google didn't grant Google Ads access. Connect again and allow access to your Google Ads accounts.");
    expect(calls.some((c) => c.url.includes("googleads"))).toBe(false);
  });

  it("zero accounts, a project without production access, and any other error each give fixed text", async () => {
    google(`openid email ${ADWORDS}`, [200, { resourceNames: [] }]);
    await expect(exchange()).rejects.toThrow(new ProviderError("This Google login has no Google Ads accounts.", undefined, undefined, { connect: "connect-no-google-ads" }));
    google(`openid email ${ADWORDS}`, [errors.not_approved.status, errors.not_approved.body]);
    await expect(exchange()).rejects.toThrow(new ProviderError("Google Ads isn't fully set up on this server yet. Ask your administrator.", undefined, undefined, { connect: "ours" }));
    for (const kind of ["permission", "quota", "query", "auth"] as const) {
      google(`openid email ${ADWORDS}`, [errors[kind].status, errors[kind].body]);
      await expect(exchange(), kind).rejects.toThrow(new ProviderError("Google didn't answer. Try again in a minute.", undefined, undefined, { connect: "connect-no-answer" }));
    }
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("googleads") ? new Response("<html>", { status: 200 }) : url.includes("userinfo") ? json({ sub: "1", email: "e" }) : json({ access_token: "ya29.secret", expires_in: 1, scope: ADWORDS }))));
    await expect(exchange()).rejects.toThrow(new ProviderError("Google didn't answer. Try again in a minute.", undefined, undefined, { connect: "connect-no-answer" }));
    expect(logged()).not.toMatch(/ya29|rt-secret|googleads\.googleapis|provider text/);
  });
});

describe("Google Ads connects a day per person", () => {
  const complete = (provider: "GOOGLE_ADS" | "YOUTUBE") => completeConnect({ provider, state: "s", code: "c", userId: "u1" });

  it("the 21st is refused in plain words, with no Google call and nothing charged; the log names the person", async () => {
    vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
    limits.hit.mockResolvedValueOnce({ allowed: false, count: 21 });
    const calls = google(`openid email ${ADWORDS}`);
    await expect(complete("GOOGLE_ADS")).rejects.toThrow(new ConnectionError("You've connected Google Ads too many times today. Try again tomorrow.", "connect-daily-limit"));
    expect(limits.hit).toHaveBeenCalledWith("google-ads:connect-day:u1", 20, 86_400_000);
    expect(calls).toEqual([]);
    expect(budget.charge).not.toHaveBeenCalled();
    expect(logged()).toContain("u1");
  });

  it("within the limit the exchange goes ahead; another provider isn't counted", async () => {
    vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
    const stop = new Error("exchange reached");
    const ads = vi.spyOn(PROVIDERS.GOOGLE_ADS, "exchange").mockRejectedValue(stop);
    const youtube = vi.spyOn(PROVIDERS.YOUTUBE, "exchange").mockRejectedValue(stop);
    await expect(complete("GOOGLE_ADS")).rejects.toThrow(stop);
    expect(limits.hit).toHaveBeenCalledTimes(1);
    limits.hit.mockClear();
    await expect(complete("YOUTUBE")).rejects.toThrow(stop);
    expect(limits.hit).not.toHaveBeenCalled();
    ads.mockRestore();
    youtube.mockRestore();
  });
});

describe("GOOGLE_ADS_ENABLED off", () => {
  const conn = (expiresInMs: number) =>
    ({ id: "c1", provider: "GOOGLE_ADS", status: "ACTIVE", displayName: "ads@shop.test", encryptedCredentials: "sealed", tokenExpiresAt: new Date(Date.now() + expiresInMs) }) as IntegrationConnection;

  it("lists Google Ads as not configured, and as configured once switched on", () => {
    const row = () => listProviders().find((p) => p.provider === "GOOGLE_ADS");
    expect(row()).toEqual({ provider: "GOOGLE_ADS", label: "Google Ads", configured: false, kind: "oauth" });
    vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
    expect(row()?.configured).toBe(true);
    // Every other provider is untouched by the switch.
    vi.stubEnv("GOOGLE_ADS_ENABLED", "");
    expect(listProviders().find((p) => p.provider === "YOUTUBE")?.configured).toBe(true);
  });

  it("start and complete refuse; complete saves nothing", async () => {
    await expect(startConnect({ workspaceId: "w1", brandId: "b1", userId: "u1", provider: "GOOGLE_ADS" })).rejects.toThrow(ConnectionError);
    expect(db.oAuthStateTransaction.create).not.toHaveBeenCalled();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(completeConnect({ provider: "GOOGLE_ADS", state: "s", code: "c", userId: "u1" })).rejects.toThrow("Google Ads isn't switched on on this server.");
    expect(fetch).not.toHaveBeenCalled();
    vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
    await expect(startConnect({ workspaceId: "w1", brandId: "b1", userId: "u1", provider: "GOOGLE_ADS" })).resolves.toMatch(/^https:\/\/accounts\.google\.com\//);
  });

  it("still refreshes a Google Ads token 5 minutes ahead, without marking reconnect", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ access_token: "new-at", expires_in: 3599 })));
    await expect(accessToken(conn(60 * 60_000))).resolves.toBe("old-at"); // an hour left: no refresh
    await expect(accessToken(conn(2 * 60_000))).resolves.toBe("new-at");
    expect(db.integrationConnection.updateMany).toHaveBeenCalledTimes(1);
    expect(db.integrationConnection.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ lastError: null }) }));
  });
});

describe("googleAdsApi", () => {
  it("defaults to Google and accepts only Google's origin in production", () => {
    expect(googleAdsApi()).toBe("https://googleads.googleapis.com");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("GOOGLE_ADS_API_BASE", "https://googleads.googleapis.com/");
    expect(googleAdsApi()).toBe("https://googleads.googleapis.com");
    for (const bad of ["http://127.0.0.1:4510", "http://localhost:4510", "https://evil.test", "http://googleads.googleapis.com"]) {
      vi.stubEnv("GOOGLE_ADS_API_BASE", bad);
      expect(() => googleAdsApi(), bad).toThrow(/GOOGLE_ADS_API_BASE/);
    }
  });

  it("outside production also takes a local mock over http, never credentials, a path, a query or a fragment", () => {
    vi.stubEnv("NODE_ENV", "development");
    for (const ok of ["http://127.0.0.1:4510", "http://localhost:4510/"]) {
      vi.stubEnv("GOOGLE_ADS_API_BASE", ok);
      expect(googleAdsApi(), ok).toBe(ok.replace(/\/$/, ""));
    }
    for (const bad of ["http://u:p@127.0.0.1:4510", "http://127.0.0.1:4510/?x=1", "http://127.0.0.1:4510/#f", "http://127.0.0.1:4510/v26", "https://127.0.0.1.evil.test", "http://10.0.0.1:4510", "not a url"]) {
      vi.stubEnv("GOOGLE_ADS_API_BASE", bad);
      expect(() => googleAdsApi(), bad).toThrow(/GOOGLE_ADS_API_BASE/);
    }
  });
});
