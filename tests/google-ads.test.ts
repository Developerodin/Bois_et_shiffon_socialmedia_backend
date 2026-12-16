// Shapes from Google's v26 docs (tests/fixtures/google-ads, built from the docs, not recorded).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import accessible from "./fixtures/google-ads/accessible-customers.json";
import direct from "./fixtures/google-ads/customer-client-direct.json";
import manager from "./fixtures/google-ads/customer-client-manager.json";
import subManager from "./fixtures/google-ads/customer-client-sub-manager.json";
import customer from "./fixtures/google-ads/customer.json";
import spend from "./fixtures/google-ads/spend.json";
import purchases from "./fixtures/google-ads/purchases.json";
import streamError from "./fixtures/google-ads/stream-error.json";
import campaigns from "./fixtures/google-ads/campaigns.json";
import errors from "./fixtures/google-ads/errors.json";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";
import {
  assertReadUrl, fetchGoogleAdWindow, fetchGoogleCampaigns, googleAdsCall, GoogleAdsStop, listGoogleAdAccounts, RETRY_WAITS_MS, search, TooManyGoogleAdAccounts, type GoogleAccess,
} from "@/server/data/google-ads";

type Reply = [number, unknown];
type Call = { url: string; method: string; redirect?: RequestRedirect; headers: Headers; query: string | null };
let calls: Call[];

/** Answers each request with `answer(call)`; records every call. */
function stub(answer: (c: Call) => Reply) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const c: Call = { url, method: init.method ?? "GET", redirect: init.redirect, headers: new Headers(init.headers), query: init.body ? JSON.parse(String(init.body)).query : null };
    calls.push(c);
    const [status, body] = answer(c);
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }));
}
/** Replies in order. */
const seq = (...replies: Reply[]) => stub(() => replies.shift() ?? [500, {}]);
const err = (k: keyof typeof errors): Reply => [errors[k].status, errors[k].body];

const access = (): GoogleAccess & { renew: ReturnType<typeof vi.fn> } => ({ current: vi.fn(async () => "ya29.current"), renew: vi.fn(async () => "ya29.renewed") });
const TARGET = { customerId: "1234567890", loginCustomerId: null };
const VIA = { customerId: "2223334444", loginCustomerId: "9876543210" };

let logs: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  RETRY_WAITS_MS.splice(0, 2, 0, 0);
  logs = [vi.spyOn(console, "error").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {})];
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const l of logs) l.mockRestore();
});
const logged = () => JSON.stringify(logs.flatMap((l) => l.mock.calls));

describe("read-only", () => {
  it("only searchStream and listAccessibleCustomers are ever called, whatever the query or the base says", async () => {
    stub(() => [200, customer]);
    await search(access(), TARGET, "SELECT customer.id FROM customer");
    await googleAdsCall(access(), { list: true });
    expect(calls.map((c) => c.url)).toEqual([
      "https://googleads.googleapis.com/v26/customers/1234567890/googleAds:searchStream",
      "https://googleads.googleapis.com/v26/customers:listAccessibleCustomers",
    ]);
    // A base that would turn the call into another one (a path, a mutate) never reaches fetch.
    calls = [];
    for (const base of ["https://googleads.googleapis.com/v26/customers/1234567890/googleAds:mutate?x=", "https://googleads.googleapis.com/x"]) {
      vi.stubEnv("GOOGLE_ADS_API_BASE", base);
      await expect(search(access(), TARGET, "SELECT customer.id FROM customer"), base).rejects.toThrow("GOOGLE_ADS_API_BASE must be");
    }
    vi.unstubAllEnvs();
    expect(calls).toEqual([]);
  });

  it("the guard refuses a mutate URL and any other one", () => {
    const base = "https://googleads.googleapis.com/v26/customers";
    for (const ok of [`${base}:listAccessibleCustomers`, `${base}/1234567890/googleAds:searchStream`]) expect(() => assertReadUrl(ok), ok).not.toThrow();
    for (const bad of [
      `${base}/1234567890/googleAds:mutate`, `${base}/1234567890/campaigns:mutate`, `${base}/1234567890/campaignBudgets:mutate`, `${base}/1234567890/googleAds:search`,
      `${base}/1234567890:uploadClickConversions`, `${base}/1234567890/googleAds:mutate?x=/customers/1234567890/googleAds:searchStream`,
      `${base}/1234567890/googleAds:mutate/customers/1234567890/googleAds:searchStream`, `${base}/123/googleAds:searchStream`,
    ]) expect(() => assertReadUrl(bad), bad).toThrow("only read calls are allowed");
  });
});

describe("fetchGoogleCampaigns", () => {
  const read = (zone = "Europe/Paris") => fetchGoogleCampaigns(access(), TARGET, zone);
  const one = (campaign: Record<string, unknown>, campaignBudget?: Record<string, unknown>) =>
    seq([200, [{ results: [{ campaign: { id: "1", name: "C", status: "ENABLED", primaryStatus: "ELIGIBLE", ...campaign }, ...(campaignBudget ? { campaignBudget } : {}) }] }]]);

  it("one call with v26 field names, leaving removed campaigns out", async () => {
    seq([200, campaigns]);
    await read();
    expect(calls).toHaveLength(1);
    expect(calls[0].query).toBe(
      "SELECT campaign.id, campaign.name, campaign.status, campaign.primary_status, campaign.advertising_channel_type, campaign.start_date_time, campaign.end_date_time, campaign_budget.amount_micros, campaign_budget.total_amount_micros, campaign_budget.period, campaign_budget.explicitly_shared FROM campaign WHERE campaign.status != 'REMOVED'",
    );
  });

  it("maps status, delivery, channel, budgets (daily, total, shared) and times in the account's zone, across stream batches", async () => {
    seq([200, campaigns]);
    expect((await read()).campaigns).toEqual([
      { campaignId: "111", name: "Search Brand", status: "ACTIVE", platformStatus: "ENABLED", deliveryStatus: "ELIGIBLE", objective: "SEARCH", budget: "25.00", budgetPeriod: "DAILY", budgetShared: false, startAt: new Date("2026-10-31T23:00:00Z"), endAt: null },
      { campaignId: "222", name: "Shopping All", status: "ACTIVE", platformStatus: "ENABLED", deliveryStatus: "LIMITED", objective: "SHOPPING", budget: "1000.00", budgetPeriod: "LIFETIME", budgetShared: false, startAt: new Date("2026-11-14T23:00:00Z"), endAt: new Date("2026-12-26T22:59:59Z") },
      { campaignId: "333", name: "Performance Max – Winter", status: "PAUSED", platformStatus: "PAUSED", deliveryStatus: "PAUSED", objective: "PERFORMANCE_MAX", budget: "40.50", budgetPeriod: "DAILY", budgetShared: true, startAt: new Date("2026-09-30T22:00:00Z"), endAt: null },
      { campaignId: "444", name: "Display Remarketing", status: "ACTIVE", platformStatus: "ENABLED", deliveryStatus: "NOT_ELIGIBLE", objective: "DISPLAY", budget: "40.50", budgetPeriod: "DAILY", budgetShared: true, startAt: null, endAt: null },
    ]);
  });

  it("the first day starts and the last day ends when the account's day does: west and east of UTC", async () => {
    const days = { startDateTime: "2026-12-01 00:00:00", endDateTime: "2026-12-09 23:59:59" };
    one(days);
    expect((await read("America/Los_Angeles")).campaigns![0]).toMatchObject({ startAt: new Date("2026-12-01T08:00:00Z"), endAt: new Date("2026-12-10T07:59:59Z") });
    one(days);
    expect((await read("Australia/Sydney")).campaigns![0]).toMatchObject({ startAt: new Date("2026-11-30T13:00:00Z"), endAt: new Date("2026-12-09T12:59:59Z") });
  });

  it("the last day ends at its real last second where clocks go back at midnight or skip its last hour", async () => {
    one({ endDateTime: "2026-04-04 23:59:59" }); // Santiago: 24:00 becomes 23:00
    expect((await read("America/Santiago")).campaigns![0].endAt).toEqual(new Date("2026-04-05T03:59:59Z"));
    one({ endDateTime: "2026-10-29 23:59:59" });
    expect((await read("Africa/Cairo")).campaigns![0].endAt).toEqual(new Date("2026-10-29T21:59:59Z"));
    // Greenland: 23:00 becomes 24:00, so that day ends at 22:59:59 (UTC-2, then -1).
    for (const zone of ["America/Godthab", "America/Scoresbysund"]) {
      for (const [day, end] of [["2026-03-28", "2026-03-29T00:59:59Z"], ["2027-03-27", "2027-03-28T00:59:59Z"]]) {
        one({ endDateTime: `${day} 23:59:59` });
        expect((await read(zone)).campaigns?.[0].endAt, `${zone} ${day}`).toEqual(new Date(end!));
      }
    }
    one({ endDateTime: "2026-04-04 18:30:00" }); // an end with a time of its own is that time
    expect((await read("America/Santiago")).campaigns![0].endAt).toEqual(new Date("2026-04-04T21:30:00Z"));
  });

  it("past its deadline the read stops as failed", async () => {
    seq([200, campaigns]);
    vi.mocked(fetch).mockRejectedValue(new Error("aborted"));
    expect(await fetchGoogleCampaigns(access(), TARGET, "Europe/Paris", AbortSignal.abort())).toEqual({ campaigns: null, stoppedReason: "failed" });
    expect(fetch).toHaveBeenCalledTimes(1); // no retries
  });

  it("a midnight start the zone skips is the day's first real instant; another missing time or an unreadable one fails the read", async () => {
    one({ startDateTime: "2026-09-06 00:00:00" }); // Santiago: clocks go from 00:00 to 01:00
    expect((await read("America/Santiago")).campaigns![0].startAt).toEqual(new Date("2026-09-06T04:00:00Z"));
    one({ startDateTime: "2026-03-29 02:30:00" });
    expect(await read()).toEqual({ campaigns: null, stoppedReason: "failed" });
    one({ endDateTime: "2026-12-26" });
    expect(await read()).toEqual({ campaigns: null, stoppedReason: "failed" });
  });

  it("no budget, a zero one or an unknown period is no budget; text that isn't an enum name is dropped", async () => {
    one({ primaryStatus: "Eligible <b>", advertisingChannelType: 7 }, { amountMicros: "0", period: "DAILY", explicitlyShared: true });
    expect((await read()).campaigns![0]).toMatchObject({ deliveryStatus: null, objective: null, budget: null, budgetPeriod: null, budgetShared: false });
    one({}, { amountMicros: "5000000", period: "UNKNOWN" });
    expect((await read()).campaigns![0]).toMatchObject({ budget: null, budgetPeriod: null });
    one({});
    expect((await read()).campaigns![0]).toMatchObject({ budget: null, budgetPeriod: null, budgetShared: false });
  });

  it("an unknown status, a row without an id or a bad amount fails the whole read: nothing is marked removed by mistake", async () => {
    for (const bad of [{ status: "UNKNOWN" }, { status: undefined }, { status: "SERVING" }, { id: undefined }]) {
      one(bad);
      expect(await read(), JSON.stringify(bad)).toEqual({ campaigns: null, stoppedReason: "failed" });
    }
    one({}, { amountMicros: "abc", period: "DAILY" });
    expect(await read()).toEqual({ campaigns: null, stoppedReason: "failed" });
  });

  it("an account without campaigns is a complete, empty read; Google's stops come back as the reason", async () => {
    seq([200, [{ results: [], fieldMask: "", requestId: "r" }]]);
    expect(await read()).toEqual({ campaigns: [] });
    seq(err("quota"));
    expect(await read()).toEqual({ campaigns: null, stoppedReason: "rate_limited" });
    seq(err("permission"));
    expect(await read()).toEqual({ campaigns: null, stoppedReason: "permission" });
    seq([200, streamError]);
    expect(await read()).toEqual({ campaigns: null, stoppedReason: "failed" });
  });
});

describe("googleAdsCall", () => {
  it("POSTs the query to searchStream with the token, the manager header only when set, and no developer-token", async () => {
    seq([200, customer], [200, customer]);
    await googleAdsCall(access(), { ...TARGET, query: "SELECT customer.id FROM customer" });
    await googleAdsCall(access(), { ...VIA, query: "SELECT customer.id FROM customer" });
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["POST", "https://googleads.googleapis.com/v26/customers/1234567890/googleAds:searchStream"],
      ["POST", "https://googleads.googleapis.com/v26/customers/2223334444/googleAds:searchStream"],
    ]);
    expect(calls[0].headers.get("authorization")).toBe("Bearer ya29.current");
    expect(calls[0].headers.get("login-customer-id")).toBeNull();
    expect(calls[1].headers.get("login-customer-id")).toBe("9876543210");
    for (const c of calls) expect(c.headers.get("developer-token")).toBeNull();
    for (const c of calls) expect(c.redirect).toBe("error"); // a redirect never carries the token elsewhere
  });

  it("refuses a bad customer id, manager id or day before any fetch", async () => {
    seq();
    for (const bad of ["123", "12345678901", "123-456-7890", "1234567890/../x", "1234567890:mutate"]) {
      await expect(googleAdsCall(access(), { customerId: bad, query: "x" }), bad).rejects.toThrow(/10 digits/);
      await expect(googleAdsCall(access(), { customerId: "1234567890", loginCustomerId: bad, query: "x" }), bad).rejects.toThrow(/10 digits/);
    }
    for (const [f, t] of [["2026-11-01' OR 1=1 --", "2026-11-02"], ["2026-11-02", "2026-11-01"], ["2026-10-01", "2026-11-30"]]) {
      await expect(fetchGoogleAdWindow(access(), TARGET, f, t), f).rejects.toThrow();
    }
    expect(calls).toEqual([]);
  });

  it("401 → one renew → success; 401 twice → failed; a refused renew → reconnect", async () => {
    let a = access();
    seq(err("auth"), [200, customer]);
    await expect(googleAdsCall(a, { ...TARGET, query: "q" })).resolves.toEqual(customer);
    expect(a.renew).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => c.headers.get("authorization"))).toEqual(["Bearer ya29.current", "Bearer ya29.renewed"]);

    a = access();
    seq(err("auth"), err("auth"));
    await expect(googleAdsCall(a, { ...TARGET, query: "q" })).rejects.toMatchObject({ reason: "failed" });
    expect(a.renew).toHaveBeenCalledTimes(1);

    a = access();
    a.renew.mockRejectedValueOnce(new ReconnectNeeded("gone"));
    seq(err("auth"));
    await expect(googleAdsCall(a, { ...TARGET, query: "q" })).rejects.toMatchObject({ reason: "reconnect" });
  });

  it("classifies each error kind; retries 5xx and transient errors twice", async () => {
    const cases: [keyof typeof errors, string, Record<string, true>][] = [
      ["permission", "permission", {}],
      ["not_enabled", "permission", { disabled: true }],
      ["not_approved", "permission", { projectNotApproved: true }],
      ["quota", "rate_limited", {}],
      ["query", "failed", {}],
    ];
    for (const [kind, reason, flags] of cases) {
      seq(err(kind));
      const e = (await googleAdsCall(access(), { ...TARGET, query: "q" }).catch((x) => x)) as GoogleAdsStop;
      expect(e, kind).toBeInstanceOf(GoogleAdsStop);
      expect([e.reason, e.flags], kind).toEqual([reason, flags]);
      expect(calls, kind).toHaveLength(1);
    }
    seq(err("internal"), err("transient"), [200, customer]);
    await expect(googleAdsCall(access(), { ...TARGET, query: "q" })).resolves.toEqual(customer);
    seq(err("internal"), err("internal"), err("transient"));
    await expect(googleAdsCall(access(), { ...TARGET, query: "q" })).rejects.toMatchObject({ reason: "failed" });
    expect(calls).toHaveLength(3);
    // Only our reason, the status and the code name: never Google's text, a URL or a token.
    expect(logged()).toContain("quotaError.RESOURCE_EXHAUSTED");
    expect(logged()).not.toMatch(/ya29|googleads\.googleapis|provider text|Too many requests/);
  });

  it("a network error is retried, then failed; bad JSON is failed", async () => {
    calls = [];
    vi.stubGlobal("fetch", vi.fn(async () => { calls.push({} as Call); throw new TypeError("fetch failed"); }));
    await expect(googleAdsCall(access(), { ...TARGET, query: "q" })).rejects.toMatchObject({ reason: "failed" });
    expect(calls).toHaveLength(3);
    seq([200, "<html>oops"]);
    await expect(googleAdsCall(access(), { ...TARGET, query: "q" })).rejects.toMatchObject({ reason: "failed" });
  });

  it("a retry pause ends at the signal's deadline, with the deadline stop, not after the full wait", async () => {
    RETRY_WAITS_MS.splice(0, 2, 5_000, 5_000);
    calls = [];
    vi.stubGlobal("fetch", vi.fn(async () => { calls.push({} as Call); return new Response("{}", { status: 503 }); }));
    const started = Date.now();
    await expect(googleAdsCall(access(), { ...TARGET, query: "q" }, AbortSignal.timeout(100))).rejects.toMatchObject({ reason: "failed", code: "deadline" });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(calls).toHaveLength(1);
  });
});

/** Answers by the query's FROM, like the mock server: customer, spend, purchases. */
const windowAnswer = (overrides: Partial<Record<"customer" | "spend" | "purchases", Reply>> = {}) => (c: Call): Reply => {
  if (/FROM customer\b/.test(c.query ?? "")) return overrides.customer ?? [200, customer];
  if (/conversion_action_category/.test(c.query ?? "")) return overrides.purchases ?? [200, purchases];
  return overrides.spend ?? [200, spend];
};

describe("fetchGoogleAdWindow", () => {
  it("reads one window in exactly 3 calls and merges spend and Purchase conversions per campaign day", async () => {
    stub(windowAnswer());
    const w = await fetchGoogleAdWindow(access(), TARGET, "2026-11-01", "2026-11-03");
    expect(calls).toHaveLength(3);
    expect(calls[2].query).toContain("segments.conversion_action_category = 'PURCHASE'");
    expect(calls[2].query).toMatch(/SELECT .*segments\.conversion_action_category.* FROM campaign/);
    expect(calls[1].query).toContain("segments.date BETWEEN '2026-11-01' AND '2026-11-03'");
    expect(w).toEqual({
      currency: "EUR",
      timeZone: "Europe/Paris",
      days: [
        {
          day: "2026-11-01",
          campaigns: [
            // 12,345,000 micros = 12.345 → 12.34 (half-even); 149.905 → 149.90 (half-even).
            { campaignId: "111", name: "Search Brand", spend: "12.34", impressions: 1000, clicks: 25, purchases: "2.50", purchaseValue: "149.90" },
            { campaignId: "222", name: "Shopping All", spend: "5.00", impressions: 400, clicks: 9, purchases: "0.00", purchaseValue: "0.00" },
          ],
        },
        {
          day: "2026-11-02",
          campaigns: [
            { campaignId: "111", name: "Search Brand", spend: "0.02", impressions: 3, clicks: 0, purchases: "0.00", purchaseValue: "0.00" },
            // A purchases-only row (a retraction): spend 0, negative as Google reports it.
            { campaignId: "333", name: "Old Display", spend: "0.00", impressions: 0, clicks: 0, purchases: "-1.00", purchaseValue: "-20.00" },
          ],
        },
        { day: "2026-11-03", campaigns: [] },
      ],
    });
  });

  it("a 30-day window is still 3 calls; numbers sent as JSON numbers are read too", async () => {
    const numeric = JSON.parse(JSON.stringify(spend).replace(/"(\d+)"/g, "$1"));
    stub(windowAnswer({ spend: [200, numeric] }));
    const w = await fetchGoogleAdWindow(access(), TARGET, "2026-10-08", "2026-11-06");
    expect(calls).toHaveLength(3);
    expect(w.days).toHaveLength(30);
    expect(w.days.find((d) => d.day === "2026-11-01")!.campaigns[0]).toMatchObject({ spend: "12.34", impressions: 1000 });
  });

  it("an account not enabled is permission + disabled after one call; each stop returns no days", async () => {
    const closed = JSON.parse(JSON.stringify(customer));
    closed[0].results[0].customer.status = "CANCELED";
    stub(windowAnswer({ customer: [200, closed] }));
    expect(await fetchGoogleAdWindow(access(), TARGET, "2026-11-01", "2026-11-03")).toEqual({ days: [], currency: "EUR", timeZone: "Europe/Paris", stoppedReason: "permission", disabled: true, problem: "google-ads-inactive" });
    expect(calls).toHaveLength(1);

    stub(windowAnswer({ purchases: err("quota") }));
    expect(await fetchGoogleAdWindow(access(), TARGET, "2026-11-01", "2026-11-03")).toMatchObject({ days: [], stoppedReason: "rate_limited" });
    stub(windowAnswer({ spend: [200, streamError] }));
    expect(await fetchGoogleAdWindow(access(), TARGET, "2026-11-01", "2026-11-03")).toMatchObject({ days: [], stoppedReason: "failed" });
    stub(windowAnswer({ customer: err("not_enabled") }));
    expect(await fetchGoogleAdWindow(access(), TARGET, "2026-11-01", "2026-11-03")).toMatchObject({ days: [], stoppedReason: "permission", disabled: true });
    stub(windowAnswer({ customer: err("not_approved") }));
    expect(await fetchGoogleAdWindow(access(), TARGET, "2026-11-01", "2026-11-03")).toMatchObject({ stoppedReason: "permission", fault: "google-ads-project" });
    expect(logged()).toContain("project_not_approved");
    // ACTION_NOT_PERMITTED may be the login's own missing rights: still the account's permission, not a fault of ours.
    const [status, body] = err("not_approved");
    stub(windowAnswer({ customer: [status, JSON.parse(JSON.stringify(body).replaceAll("CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION", "ACTION_NOT_PERMITTED"))] }));
    const refused = await fetchGoogleAdWindow(access(), TARGET, "2026-11-01", "2026-11-03");
    expect(refused).toMatchObject({ stoppedReason: "permission" });
    expect(refused).not.toHaveProperty("fault");
  });

  it.each([["CLOSED", "google-ads-inactive"], ["SUSPENDED", "google-ads-suspended"], ["UNKNOWN", undefined], [undefined, undefined]])("account status %s names its cause when we know it", async (status, problem) => {
    const other = JSON.parse(JSON.stringify(customer));
    other[0].results[0].customer.status = status;
    stub(windowAnswer({ customer: [200, other] }));
    const w = await fetchGoogleAdWindow(access(), TARGET, "2026-11-01", "2026-11-03");
    expect(w).toMatchObject({ stoppedReason: "permission", disabled: true });
    expect(w.problem).toBe(problem);
  });

  it.each<[number, object, string, string | undefined]>([
    [403, { authorizationError: "USER_PERMISSION_DENIED" }, "permission", "google-ads-access"],
    [403, { authorizationError: "CUSTOMER_NOT_ENABLED" }, "permission", "google-ads-inactive"],
    [403, { authorizationError: "SOMETHING_NEW" }, "permission", undefined],
    [401, { authenticationError: "NOT_ADS_USER" }, "failed", "google-ads-access"],
    [401, { authenticationError: "CUSTOMER_NOT_FOUND" }, "failed", "google-ads-access"],
    [401, { authenticationError: "TWO_STEP_VERIFICATION_NOT_ENROLLED" }, "failed", "google-two-step"],
    [401, { authenticationError: "OAUTH_TOKEN_INVALID" }, "failed", undefined],
    [400, { queryError: "BAD_FIELD" }, "failed", undefined],
    [500, { internalError: "INTERNAL_ERROR" }, "failed", "provider-down"],
    [429, { quotaError: "RESOURCE_EXHAUSTED" }, "rate_limited", undefined],
  ])("%s %j: the stop stays, its cause is named", async (status, errorCode, stoppedReason, problem) => {
    stub(() => [status, { error: { code: status, message: "secret", details: [{ errors: [{ errorCode, message: "secret" }] }] } }]);
    const w = await fetchGoogleAdWindow(access(), TARGET, "2026-11-01", "2026-11-03");
    expect(w.stoppedReason).toBe(stoppedReason);
    expect(w.problem).toBe(problem);
    expect(JSON.stringify(w)).not.toContain("secret");
  });

  it("a login allowed without the Google Ads box", async () => {
    stub(() => [403, { error: { code: 403, status: "PERMISSION_DENIED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } }]);
    expect(await fetchGoogleAdWindow(access(), TARGET, "2026-11-01", "2026-11-03")).toMatchObject({ stoppedReason: "permission", problem: "google-scope-missing" });
  });

  it("a malformed number or a row outside the window is failed", async () => {
    const bad = JSON.parse(JSON.stringify(spend));
    bad[0].results[0].metrics.costMicros = "12abc";
    stub(windowAnswer({ spend: [200, bad] }));
    expect(await fetchGoogleAdWindow(access(), TARGET, "2026-11-01", "2026-11-03")).toMatchObject({ stoppedReason: "failed" });
    stub(windowAnswer());
    expect(await fetchGoogleAdWindow(access(), TARGET, "2026-11-02", "2026-11-03")).toMatchObject({ stoppedReason: "failed" });
  });
});

describe("listGoogleAdAccounts", () => {
  const seeds: Record<string, unknown> = { "1234567890": direct, "9876543210": manager, "5550001111": subManager };
  const pickerAnswer = (override: Record<string, Reply> = {}) => (c: Call): Reply => {
    if (c.url.endsWith(":listAccessibleCustomers")) return [200, accessible];
    const id = /customers\/(\d{10})\//.exec(c.url)![1];
    return override[id] ?? [200, seeds[id]];
  };

  it("direct + manager + sub-manager in 1 + 2 + 1 calls; enabled non-managers only; direct wins over via-manager", async () => {
    stub(pickerAnswer());
    const list = await listGoogleAdAccounts(access());
    expect(calls).toHaveLength(4);
    expect(calls.map((c) => [c.url.replace(/^.*\/customers/, ""), c.headers.get("login-customer-id")])).toEqual([
      [":listAccessibleCustomers", null],
      ["/1234567890/googleAds:searchStream", "1234567890"],
      ["/9876543210/googleAds:searchStream", "9876543210"],
      ["/5550001111/googleAds:searchStream", "9876543210"],
    ]);
    expect(list).toEqual([
      { id: "2223334444", name: "Client Shop UK", currency: "GBP", timeZone: "Europe/London", viaManager: "9876543210", testAccount: false },
      { id: "1234567890", name: "Direct Shop", currency: "EUR", timeZone: "Europe/Paris", viaManager: null, testAccount: false },
      { id: "6667778888", name: "Test Client", currency: "USD", timeZone: "America/New_York", viaManager: "9876543210", testAccount: true },
    ]);
  });

  it("a seed Google refuses is skipped; not-approved and quota stop the whole list", async () => {
    stub(pickerAnswer({ "9876543210": err("not_enabled") }));
    expect((await listGoogleAdAccounts(access())).map((a) => a.id)).toEqual(["1234567890"]);
    stub(pickerAnswer({ "9876543210": err("permission") }));
    expect((await listGoogleAdAccounts(access())).map((a) => a.id)).toEqual(["1234567890"]);
    stub(pickerAnswer({ "9876543210": err("not_approved") }));
    await expect(listGoogleAdAccounts(access())).rejects.toMatchObject({ reason: "permission", flags: { projectNotApproved: true } });
    stub(pickerAnswer({ "1234567890": err("quota") }));
    await expect(listGoogleAdAccounts(access())).rejects.toMatchObject({ reason: "rate_limited" });
  });

  it("more than 50 accounts is refused with the count", async () => {
    const many = JSON.parse(JSON.stringify(manager));
    many[0].results = Array.from({ length: 51 }, (_, i) => ({ customerClient: { ...manager[0].results[1].customerClient, id: String(3000000000 + i), level: "1" } }));
    stub(pickerAnswer({ "9876543210": [200, many] }));
    const e = await listGoogleAdAccounts(access()).catch((x) => x);
    expect(e).toBeInstanceOf(TooManyGoogleAdAccounts);
    expect(e.message).toBe("This Google login can reach 52 ad accounts; at most 50 can be listed. Use a login with only this business's accounts.");
  });

  it("more than 20 accounts reached directly (60) is refused after the first call; more than 10 sub-managers too", async () => {
    const sixty = { resourceNames: Array.from({ length: 60 }, (_, i) => `customers/${4000000000 + i}`) };
    stub((c) => (c.url.endsWith(":listAccessibleCustomers") ? [200, sixty] : [200, direct]));
    const e = await listGoogleAdAccounts(access()).catch((x) => x);
    expect(e).toBeInstanceOf(TooManyGoogleAdAccounts);
    expect(e.message).toBe("This Google login reaches more ad accounts than can be listed here (at most 50). Use a login with only this business's accounts.");
    expect(calls).toHaveLength(1);

    const subs = JSON.parse(JSON.stringify(manager));
    subs[0].results = Array.from({ length: 11 }, (_, i) => ({ customerClient: { ...manager[0].results[1].customerClient, id: String(5000000000 + i), level: "1", manager: true } }));
    stub(pickerAnswer({ "9876543210": [200, subs] }));
    await expect(listGoogleAdAccounts(access())).rejects.toBeInstanceOf(TooManyGoogleAdAccounts);
  });

  it("stops at the caller's deadline", async () => {
    const ctl = new AbortController();
    calls = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith(":listAccessibleCustomers")) return new Response(JSON.stringify(accessible));
      ctl.abort();
      init.signal?.throwIfAborted();
      return new Response("[]");
    }));
    await expect(listGoogleAdAccounts(access(), ctl.signal)).rejects.toMatchObject({ reason: "failed", code: "deadline" });
  });
});
