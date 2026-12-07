// Shapes from Google's v26 docs (tests/fixtures/google-ads, built from the docs, not recorded).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import customer from "./fixtures/google-ads/customer.json";
import errors from "./fixtures/google-ads/errors.json";

const db = vi.hoisted(() => ({ integrationConnection: { findFirst: vi.fn() } }));
const cache = vi.hoisted(() => ({ held: new Map<string, unknown>(), cachedRead: vi.fn(), forgetRead: vi.fn() }));
const save = vi.hoisted(() => vi.fn(async () => "src1"));
vi.mock("@/server/db/prisma", () => ({ prisma: db }));
vi.mock("@/server/db/read-cache", async (orig) => ({
  ...(await orig<object>()),
  cachedRead: cache.cachedRead,
  forgetRead: cache.forgetRead,
}));
vi.mock("@/server/auth/rate-limit", () => ({ hitRateLimit: vi.fn(async () => ({ allowed: true })) }));
vi.mock("@/server/services/connections", async (orig) => ({ ...(await orig<object>()), accessToken: vi.fn(async () => "ya29.token") }));
vi.mock("@/server/data/ad-sources", () => ({ saveAdSource: save }));

import { chooseGoogleAdAccount, listGoogleAdAccountsFor } from "@/server/integrations/google-ads";

const scope = { workspaceId: "w1", brandId: "b1", userId: "u1" };
const conn = { id: "c1", workspaceId: "w1", brandId: "b1", provider: "GOOGLE_ADS", status: "ACTIVE", displayName: "ads@shop.test", encryptedCredentials: "sealed" };
const listed = [
  { id: "1234567890", name: "Direct Shop", currency: "EUR", timeZone: "Europe/Paris", viaManager: null, testAccount: false },
  { id: "2223334444", name: "Client Shop UK", currency: "GBP", timeZone: "Europe/London", viaManager: "9876543210", testAccount: false },
];
let fetch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
  db.integrationConnection.findFirst.mockResolvedValue(conn);
  cache.held.clear();
  cache.cachedRead.mockImplementation(async (key: string, _ttl: number, load: () => Promise<unknown>) => (cache.held.has(key) ? cache.held.get(key) : load()));
  fetch = vi.fn(async () => new Response(JSON.stringify(customer)));
  vi.stubGlobal("fetch", fetch);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Google Ads picker", () => {
  it("a cached list costs no Google call; refresh drops the cache first", async () => {
    cache.held.set("read:google-ads-accounts:c1", listed);
    expect(await listGoogleAdAccountsFor(scope, "c1")).toEqual({ accounts: listed });
    expect(fetch).not.toHaveBeenCalled();
    await listGoogleAdAccountsFor(scope, "c1", { refresh: true });
    expect(cache.forgetRead).toHaveBeenCalledWith("read:google-ads-accounts:c1");
  });

  it("choosing from the cached list is one customer call; the manager comes from the list", async () => {
    cache.held.set("read:google-ads-accounts:c1", listed);
    const uk = JSON.parse(JSON.stringify(customer));
    Object.assign(uk[0].results[0].customer, { currencyCode: "GBP", timeZone: "Europe/London" });
    fetch.mockResolvedValueOnce(new Response(JSON.stringify(uk)));
    await expect(chooseGoogleAdAccount(scope, { connectionId: "c1", customerId: "2223334444" })).resolves.toBe("src1");
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://googleads.googleapis.com/v26/customers/2223334444/googleAds:searchStream");
    expect(new Headers(init.headers).get("login-customer-id")).toBe("9876543210");
    expect(save).toHaveBeenCalledWith(scope, expect.objectContaining({
      kind: "GOOGLE_ADS", externalId: "2223334444", connectionId: "c1", label: "Client Shop UK",
      settings: expect.objectContaining({ currency: "GBP", reportsIn: "Europe/London", loginCustomerId: "9876543210", backfill: expect.objectContaining({ days: 30 }) }),
    }));
  });

  it("an account not in the list, a disabled one, a test one in production, and Google's errors are refused with fixed text", async () => {
    cache.held.set("read:google-ads-accounts:c1", listed);
    await expect(chooseGoogleAdAccount(scope, { connectionId: "c1", customerId: "5555555555" })).rejects.toMatchObject({ status: 409 });
    const closed = JSON.parse(JSON.stringify(customer));
    closed[0].results[0].customer.status = "CANCELED";
    fetch.mockResolvedValueOnce(new Response(JSON.stringify(closed)));
    await expect(chooseGoogleAdAccount(scope, { connectionId: "c1", customerId: "1234567890" })).rejects.toMatchObject({ status: 409, message: "This ad account isn't enabled in Google Ads." });
    const test = JSON.parse(JSON.stringify(customer));
    test[0].results[0].customer.testAccount = true;
    vi.stubEnv("NODE_ENV", "production");
    fetch.mockResolvedValueOnce(new Response(JSON.stringify(test)));
    await expect(chooseGoogleAdAccount(scope, { connectionId: "c1", customerId: "1234567890" })).rejects.toMatchObject({ status: 409 });
    vi.stubEnv("NODE_ENV", "test");
    fetch.mockResolvedValueOnce(new Response(JSON.stringify(errors.not_approved.body), { status: 403 }));
    await expect(chooseGoogleAdAccount(scope, { connectionId: "c1", customerId: "1234567890" })).rejects.toMatchObject({ status: 503, message: "Google Ads isn't fully set up on this server yet. Ask your administrator." });
    fetch.mockResolvedValueOnce(new Response(JSON.stringify(errors.query.body), { status: 400 }));
    await expect(chooseGoogleAdAccount(scope, { connectionId: "c1", customerId: "1234567890" })).rejects.toMatchObject({ status: 502, message: "Google didn't answer. Try again in a minute." });
    expect(save).not.toHaveBeenCalled();
  });

  it("switched off, another brand's connection: 404 before any Google call", async () => {
    vi.stubEnv("GOOGLE_ADS_ENABLED", "");
    await expect(listGoogleAdAccountsFor(scope, "c1")).rejects.toMatchObject({ status: 404 });
    vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
    db.integrationConnection.findFirst.mockResolvedValueOnce(null);
    await expect(chooseGoogleAdAccount(scope, { connectionId: "c9", customerId: "1234567890" })).rejects.toMatchObject({ status: 404 });
    expect(fetch).not.toHaveBeenCalled();
  });
});
