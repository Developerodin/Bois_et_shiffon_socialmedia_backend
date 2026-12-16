// Shapes from Google's v26 docs (tests/fixtures/google-ads, built from the docs, not recorded).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import customer from "./fixtures/google-ads/customer.json";
import errors from "./fixtures/google-ads/errors.json";
import accessible from "./fixtures/google-ads/accessible-customers.json";
import direct from "./fixtures/google-ads/customer-client-direct.json";
import manager from "./fixtures/google-ads/customer-client-manager.json";
import subManager from "./fixtures/google-ads/customer-client-sub-manager.json";

const db = vi.hoisted(() => {
  const prisma = { integrationConnection: { findFirst: vi.fn() }, $transaction: (f: (tx: unknown) => unknown) => f(prisma) };
  return prisma;
});
const cache = vi.hoisted(() => ({ held: new Map<string, unknown>(), put: vi.fn() }));
const limits = vi.hoisted(() => ({ hit: vi.fn() }));
const save = vi.hoisted(() => vi.fn(async () => "src1"));
vi.mock("@/server/db/prisma", () => ({ prisma: db }));
vi.mock("@/server/db/transient", () => ({
  getTransient: vi.fn(async (key: string) => cache.held.get(key) ?? null),
  putTransient: cache.put,
}));
vi.mock("@/server/auth/rate-limit", () => ({ hitRateLimit: limits.hit }));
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
  cache.put.mockImplementation(async (key: string, value: unknown) => void cache.held.set(key, value));
  limits.hit.mockResolvedValue({ allowed: true });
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
  const pickerGoogle = () => {
    const seeds: Record<string, unknown> = { "1234567890": direct, "9876543210": manager, "5550001111": subManager };
    fetch.mockImplementation(async (url: string) => {
      if (url.endsWith(":listAccessibleCustomers")) return new Response(JSON.stringify(accessible));
      return new Response(JSON.stringify(seeds[/customers\/(\d{10})\//.exec(url)![1]]));
    });
  };

  it("a cached list costs no Google call; refresh re-reads it only once it is a minute old", async () => {
    cache.held.set("read:google-ads-accounts:c1", { at: Date.now(), accounts: listed });
    expect(await listGoogleAdAccountsFor(scope, "c1")).toEqual({ accounts: listed });
    expect(await listGoogleAdAccountsFor(scope, "c1", { refresh: true })).toEqual({ accounts: listed });
    expect(fetch).not.toHaveBeenCalled();
    cache.held.set("read:google-ads-accounts:c1", { at: Date.now() - 61_000, accounts: listed });
    pickerGoogle();
    expect((await listGoogleAdAccountsFor(scope, "c1", { refresh: true })).accounts.map((a) => a.id)).toEqual(["2223334444", "1234567890", "6667778888"]);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("two people opening the picker at once share one read; it is charged its worst case to the brand's day", async () => {
    pickerGoogle();
    const [a, b] = await Promise.all([listGoogleAdAccountsFor(scope, "c1"), listGoogleAdAccountsFor({ ...scope, userId: "u2" }, "c1")]);
    expect(a).toEqual(b);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(limits.hit).toHaveBeenCalledWith("google-ads:picker-day:b1", 300, 86_400_000, 31, db, true);
    expect(limits.hit).toHaveBeenCalledWith("google-ads:picker-workspace-day:w1", 600, 86_400_000, 31, db, true);
    // …and then to the count every brand shares, within the picker's part of it (2,880 less the syncs' 1,500).
    expect(limits.hit).toHaveBeenCalledWith("google-ads:ops-day", 1380, 86_400_000, 31, db, true);
  });

  it("a refusal is cached for 2 minutes (no second Google call); a reconnect isn't", async () => {
    fetch.mockResolvedValue(new Response(JSON.stringify(errors.not_approved.body), { status: 403 }));
    await expect(listGoogleAdAccountsFor(scope, "c1")).rejects.toMatchObject({ status: 503 });
    expect(cache.put).toHaveBeenCalledWith("read:google-ads-accounts:c1", expect.objectContaining({ refused: expect.objectContaining({ status: 503 }) }), 120_000);
    fetch.mockClear();
    await expect(listGoogleAdAccountsFor(scope, "c1")).rejects.toMatchObject({ status: 503 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("says the cause, also from the cached refusal: ours for our project, the account's own state on choosing", async () => {
    fetch.mockResolvedValue(new Response(JSON.stringify(errors.not_approved.body), { status: 403 }));
    await expect(listGoogleAdAccountsFor(scope, "c1")).rejects.toMatchObject({ status: 503, problem: "ours" });
    fetch.mockClear();
    await expect(listGoogleAdAccountsFor(scope, "c1")).rejects.toMatchObject({ status: 503, problem: "ours" });
    expect(fetch).not.toHaveBeenCalled();
    cache.held.set("read:google-ads-accounts:c1", { at: Date.now(), accounts: listed });
    const off = JSON.parse(JSON.stringify(customer));
    off[0].results[0].customer.status = "SUSPENDED";
    fetch.mockResolvedValueOnce(new Response(JSON.stringify(off)));
    await expect(chooseGoogleAdAccount(scope, { connectionId: "c1", customerId: "1234567890" })).rejects.toMatchObject({ status: 409, problem: "google-ads-suspended" });
  });

  it("over the brand's daily budget: 429 before any Google call, list or choose", async () => {
    limits.hit.mockImplementation(async (key: string) => ({ allowed: !key.startsWith("google-ads:picker-day:") }));
    await expect(listGoogleAdAccountsFor(scope, "c1")).rejects.toMatchObject({ status: 429, message: "Google Ads has been asked too often for this business today. Try again tomorrow." });
    cache.held.set("read:google-ads-accounts:c1", { at: Date.now(), accounts: listed });
    await expect(chooseGoogleAdAccount(scope, { connectionId: "c1", customerId: "1234567890" })).rejects.toMatchObject({ status: 429 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("over the count every brand shares: 429 before any Google call, list or choose", async () => {
    limits.hit.mockImplementation(async (key: string) => ({ allowed: key !== "google-ads:ops-day" }));
    await expect(listGoogleAdAccountsFor(scope, "c1")).rejects.toMatchObject({ status: 429, message: "Google Ads has been asked too often today. Try again tomorrow." });
    cache.held.set("read:google-ads-accounts:c1", { at: Date.now(), accounts: listed });
    await expect(chooseGoogleAdAccount(scope, { connectionId: "c1", customerId: "1234567890" })).rejects.toMatchObject({ status: 429 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a brand over its own budget adds nothing to the shared count", async () => {
    limits.hit.mockImplementation(async (key: string) => ({ allowed: !key.startsWith("google-ads:picker-day:") }));
    await expect(listGoogleAdAccountsFor(scope, "c1")).rejects.toMatchObject({ status: 429 });
    expect(limits.hit.mock.calls.map((c) => c[0])).not.toContain("google-ads:ops-day");
  });

  it("choosing from the cached list is one customer call; the manager comes from the list", async () => {
    cache.held.set("read:google-ads-accounts:c1", { at: Date.now(), accounts: listed });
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
    cache.held.set("read:google-ads-accounts:c1", { at: Date.now(), accounts: listed });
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
