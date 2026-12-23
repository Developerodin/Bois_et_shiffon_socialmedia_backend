// recorded 2026-11-23, Marketing API v23.0 (shape from docs)
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GRAPH } from "@/server/integrations/providers";
import { fetchAdCreatives, fetchAdReach, fetchAdWindow, PURCHASE_ATTRIBUTION, stepCount } from "@/server/data/meta-ads";

const TOKEN = "EAAB.secret-token-value";
const ACCT = "1234567890";

type Reply = [number, unknown, Record<string, string>?];
let urls: string[];
let adsetUrls: string[];
let auths: string[];
let bodies: string[];
let methods: string[];

/**
 * Each request gets the next reply: [status, json, headers?]. The ad-set level read of each chunk (level=adset) takes
 * its replies from `adsets` instead (an empty page when none are left), so the campaign-level cases read as before.
 */
function stub(replies: Reply[], adsets: Reply[] = []) {
  urls = [];
  adsetUrls = [];
  auths = [];
  methods = [];
  bodies = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      auths.push((init.headers as Record<string, string>).authorization);
      methods.push(init.method ?? "GET");
      bodies.push(String(init.body ?? ""));
      const adset = new URL(url).searchParams.get("level") === "adset";
      (adset ? adsetUrls : urls).push(url);
      const [status, json, headers] = (adset ? adsets.shift() ?? [200, { data: [] }] : replies.shift()) ?? [500, {}];
      return Response.json(json, { status, headers });
    }),
  );
}

const ACCOUNT: Reply = [200, { id: `act_${ACCT}`, currency: "EUR", timezone_name: "Europe/Paris", account_status: 1 }];
const row = (day: string, id: string, extra: Record<string, unknown> = {}) => ({
  campaign_id: id,
  campaign_name: `Campaign ${id}`,
  spend: "12.30",
  impressions: "1000",
  clicks: "25",
  actions: [
    { action_type: "link_click", value: "25" },
    { action_type: "omni_purchase", value: "3" },
    { action_type: "offsite_conversion.fb_pixel_purchase", value: "2" },
  ],
  action_values: [{ action_type: "omni_purchase", value: "149.90" }],
  account_currency: "EUR",
  date_start: day,
  date_stop: day,
  ...extra,
});
const page = (data: unknown[], after?: string): Reply => [
  200,
  { data, paging: after ? { cursors: { before: "b", after }, next: `https://graph.facebook.com/v23.0/act_${ACCT}/insights?access_token=${TOKEN}&after=${after}` } : { cursors: { before: "b", after: "z" } } },
];
const graphError = (status: number, code: number, message = "error"): Reply => [status, { error: { message, type: "OAuthException", code } }];
const param = (u: string, k: string) => new URL(u).searchParams.get(k);

let logs: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logs = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  logs.mockRestore();
});

describe("fetchAdWindow", () => {
  it("reads two pages from the after cursor and maps purchases from omni_purchase", async () => {
    stub([ACCOUNT, page([row("2026-11-01", "c1")], "CUR1"), page([row("2026-11-02", "c2", { spend: "0.5" })])]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-03");

    expect(w.stoppedReason).toBeUndefined();
    expect(w).toMatchObject({ currency: "EUR", timeZone: "Europe/Paris" });
    expect(w.days.map((d) => d.day)).toEqual(["2026-11-01", "2026-11-02", "2026-11-03"]);
    expect(w.days[0].campaigns).toEqual([{ campaignId: "c1", name: "Campaign c1", spend: "12.30", impressions: 1000, clicks: 25, purchases: "3", purchaseValue: "149.90", addsToCart: 0, paymentInfo: 0 }]);
    expect(w.days[1].campaigns[0].spend).toBe("0.5");
    expect(w.days[2].campaigns).toEqual([]);

    const [, first, second] = urls;
    expect(param(first, "level")).toBe("campaign");
    expect(param(first, "time_increment")).toBe("1");
    expect(param(first, "limit")).toBe("500");
    expect(param(first, PURCHASE_ATTRIBUTION.param)).toBe("true");
    expect(JSON.parse(param(first, "time_range")!)).toEqual({ since: "2026-11-01", until: "2026-11-03" });
    expect(param(first, "after")).toBeNull();
    expect(param(second, "after")).toBe("CUR1");
    // Built by us, not paging.next: no token anywhere in a URL.
    for (const u of urls) expect(u).not.toContain(TOKEN);
    expect(auths.every((a) => a === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("falls back to the pixel purchase when omni_purchase is missing", async () => {
    stub([ACCOUNT, page([row("2026-11-01", "c1", { actions: [{ action_type: "offsite_conversion.fb_pixel_purchase", value: "2" }], action_values: [] })])]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-01");
    expect(w.days[0].campaigns[0]).toMatchObject({ purchases: "2", purchaseValue: "0" });
  });

  it("splits a long window into 7-day chunks", async () => {
    stub([ACCOUNT, page([]), page([])]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-10");
    expect(w.days).toHaveLength(10);
    expect(JSON.parse(param(urls[1], "time_range")!)).toEqual({ since: "2026-11-01", until: "2026-11-07" });
    expect(JSON.parse(param(urls[2], "time_range")!)).toEqual({ since: "2026-11-08", until: "2026-11-10" });
  });

  it("stops as failed on a currency mismatch, keeping no rows of that chunk", async () => {
    stub([ACCOUNT, page([row("2026-11-01", "c1"), row("2026-11-01", "c2", { account_currency: "USD" })])]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-02");
    expect(w.stoppedReason).toBe("failed");
    expect(w.days).toEqual([]);
  });

  it("stops as rate_limited on code 17, keeping completed chunks", async () => {
    stub([ACCOUNT, page([row("2026-11-01", "c1")]), graphError(400, 17, "User request limit reached")]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-10");
    expect(w.stoppedReason).toBe("rate_limited");
    expect(w.days.map((d) => d.day)).toEqual(["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07"]);
  });

  it("stops as rate_limited when the usage header is at 80 %, dropping the unfinished chunk", async () => {
    const usage = { "x-business-use-case-usage": JSON.stringify({ "999": [{ type: "ads_insights", call_count: 80, total_cputime: 10, total_time: 10, estimated_time_to_regain_access: 0 }] }) };
    stub([ACCOUNT, [200, { data: [row("2026-11-01", "c1")], paging: { cursors: { after: "CUR1" }, next: "x" } }, usage]]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-03");
    expect(w.stoppedReason).toBe("rate_limited");
    expect(w.days).toEqual([]);
    expect(urls).toHaveLength(2);
  });

  it.each([
    ["no data list", [200, {}] as Reply],
    ["a next page but no cursor", [200, { data: [], paging: { next: "https://graph.facebook.com/x" } }] as Reply],
  ])("an OK answer with %s is a failed read, never days without ads", async (_what, reply) => {
    stub([ACCOUNT, reply]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-07");
    expect(w).toMatchObject({ days: [], stoppedReason: "failed" });
  });

  it("asks to reconnect on 190", async () => {
    stub([graphError(400, 190, `Error validating access token ${TOKEN}`)]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-02");
    expect(w).toEqual({ days: [], currency: null, timeZone: null, stoppedReason: "reconnect", refusal: "meta-access-ended" });
  });

  it("reads an account in its grace period (status 9) like an active one", async () => {
    stub([[200, { currency: "EUR", timezone_name: "Europe/Paris", account_status: 9 }], page([row("2026-11-01", "c1")])]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-02");
    expect(w.stoppedReason).toBeUndefined();
    expect(w.days).toHaveLength(2);
  });

  it.each([2, 3])("marks a disabled (2) or unsettled (3) account as permission + disabled: %s", async (account_status) => {
    stub([[200, { currency: "EUR", timezone_name: "Europe/Paris", account_status }]]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-02");
    expect(w).toMatchObject({ stoppedReason: "permission", disabled: true, days: [] });
  });

  it.each([
    [2, "meta-account-disabled"], [3, "meta-payment-due"], [7, "meta-account-review"], [100, "meta-account-closed"], [101, "meta-account-closed"], [8, "meta-payment-due"], [201, undefined],
  ])("an account_status we don't read (%s) names its cause when we know it", async (account_status, problem) => {
    stub([[200, { currency: "EUR", timezone_name: "Europe/Paris", account_status }]]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-02");
    expect(w).toMatchObject({ stoppedReason: "permission", disabled: true });
    expect(w.problem).toBe(problem);
  });

  it.each<[string, number, object, string, string | undefined]>([
    ["no permission", 403, { code: 200 }, "permission", "meta-permission"],
    ["no permission (10)", 400, { code: 10 }, "permission", "meta-permission"],
    ["a 403 without a code", 403, {}, "permission", "meta-permission"],
    ["can't see the account", 400, { code: 100, error_subcode: 33 }, "failed", "meta-account-access"],
    ["insights denied", 400, { code: 100, error_subcode: 3191001 }, "failed", "meta-account-access"],
    ["another 100", 400, { code: 100, error_subcode: 7 }, "failed", undefined],
    ["limit 341", 400, { code: 341 }, "failed", "provider-busy"],
    ["our app blocked", 400, { code: 200, error_subcode: 5258005 }, "permission", "ours"],
    ["our app paused", 400, { code: 200, message: "App not active: x" }, "failed", "ours"],
    ["our app paused, as a refused token", 400, { code: 190, message: "App not active: x" }, "failed", "ours"],
    ["our app paused, as a 401", 401, { message: "App not active: x" }, "failed", "ours"],
    ["a policy block (368)", 400, { code: 368 }, "failed", undefined],
    ["down", 503, {}, "failed", "provider-down"],
    ["a code we don't know", 400, { code: 99999 }, "failed", undefined],
    ["busy", 400, { code: 17 }, "rate_limited", undefined],
    ["token refused", 400, { code: 190, error_subcode: 463 }, "reconnect", undefined],
  ])("%s: the stop stays, its cause is named", async (_name, status, error, stoppedReason, problem) => {
    const answer: Reply = [status, Object.keys(error).length ? { error: { message: "secret text", ...error } } : {}];
    stub([answer, answer, answer]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-02");
    expect(w.stoppedReason).toBe(stoppedReason);
    expect(w.problem).toBe(problem);
    expect(w.fault).toBe(problem === "ours" ? "meta-app-paused" : undefined);
    expect(JSON.stringify(w)).not.toContain("secret");
  });

  it("no answer at all is down; an account in its grace period that is refused has a payment due", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    expect(await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-02")).toMatchObject({ stoppedReason: "failed", problem: "provider-down" });
    stub([[200, { currency: "EUR", timezone_name: "Europe/Paris", account_status: 9 }], graphError(403, 200)]);
    expect(await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-02")).toMatchObject({ stoppedReason: "permission", problem: "meta-payment-due" });
  });

  it("halves the chunk on 'reduce the amount of data' and retries, down to one day", async () => {
    const reduce = graphError(500, 1, "Please reduce the amount of data you're asking for, then retry your request");
    stub([ACCOUNT, reduce, page([row("2026-11-01", "c1")]), page([])]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-07");
    expect(w.stoppedReason).toBeUndefined();
    expect(urls.slice(1).map((u) => JSON.parse(param(u, "time_range")!))).toEqual([
      { since: "2026-11-01", until: "2026-11-07" },
      { since: "2026-11-01", until: "2026-11-04" },
      { since: "2026-11-05", until: "2026-11-07" },
    ]);
    expect(w.days).toHaveLength(7);

    stub([ACCOUNT, reduce, reduce, reduce]);
    const one = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-03");
    expect(one.stoppedReason).toBe("failed"); // 3 → 2 → 1 day, then gives up
  });

  it("retries a network error, then stops as failed", async () => {
    stub([ACCOUNT, [502, {}], [502, {}], [502, {}]]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-01");
    expect(w.stoppedReason).toBe("failed");
    expect(urls).toHaveLength(4);
  });

  it("stops as capped past the time limit, keeping completed chunks", async () => {
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    stub([ACCOUNT, page([])]);
    const f = globalThis.fetch as ReturnType<typeof vi.fn>;
    const inner = f.getMockImplementation() as (...a: Parameters<typeof fetch>) => Promise<Response>;
    f.mockImplementation(async (...a: Parameters<typeof fetch>) => {
      now += 3 * 60_000;
      return inner(...a);
    });
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-10");
    clock.mockRestore();
    expect(w.stoppedReason).toBe("capped");
    expect(w.days).toHaveLength(7);
  });

  it("never puts the token in the result or the log", async () => {
    for (const reply of [graphError(400, 190, `bad token ${TOKEN}`), graphError(400, 10, `no permission ${TOKEN}`), graphError(400, 4, TOKEN)]) {
      stub([ACCOUNT, reply]);
      const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-01");
      expect(JSON.stringify(w)).not.toContain(TOKEN);
    }
    expect(logs).toHaveBeenCalled();
    expect(JSON.stringify(logs.mock.calls)).not.toContain(TOKEN);
    expect(JSON.stringify(logs.mock.calls)).not.toContain("graph.facebook.com");
  });
});

const adsetRow = (day: string, campaign: string, adset: string, extra: Record<string, unknown> = {}) => ({
  campaign_id: campaign,
  adset_id: adset,
  adset_name: `Ad set ${adset}`,
  spend: "4.10",
  impressions: "300",
  clicks: "7",
  actions: [{ action_type: "omni_purchase", value: "1" }, { action_type: "omni_add_to_cart", value: "5" }],
  action_values: [{ action_type: "omni_purchase", value: "50.00" }],
  account_currency: "EUR",
  date_start: day,
  date_stop: day,
  ...extra,
});

describe("stepCount", () => {
  it("takes the first action type present, never adding two, and 0 when none is", () => {
    expect(stepCount([{ action_type: "offsite_conversion.fb_pixel_add_to_cart", value: "4" }, { action_type: "omni_add_to_cart", value: "6" }], "add_to_cart")).toBe(6);
    expect(stepCount([{ action_type: "offsite_conversion.fb_pixel_add_to_cart", value: "4" }], "add_to_cart")).toBe(4);
    expect(stepCount([{ action_type: "link_click", value: "4" }], "add_to_cart")).toBe(0);
    expect(stepCount(undefined, "add_payment_info")).toBe(0);
    expect(stepCount([{ action_type: "omni_add_payment_info", value: "2" }, { action_type: "offsite_conversion.fb_pixel_add_payment_info", value: "3" }], "add_payment_info")).toBe(3);
  });
});

describe("fetchAdWindow: funnel and ad sets", () => {
  it("reads both levels per chunk (2 GETs from GRAPH, token in the header only) and maps the funnel and ad sets", async () => {
    const actions = [
      { action_type: "omni_purchase", value: "3" },
      { action_type: "omni_add_to_cart", value: "11" },
      { action_type: "offsite_conversion.fb_pixel_add_to_cart", value: "9" },
      { action_type: "offsite_conversion.fb_pixel_add_payment_info", value: "4" },
    ];
    stub([ACCOUNT, page([row("2026-11-01", "c1", { actions })])], [page([adsetRow("2026-11-01", "111", "222"), adsetRow("2026-11-02", "111", "223", { actions: [] })])]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-02");

    expect(w.stoppedReason).toBeUndefined();
    expect(w.days[0].campaigns[0]).toMatchObject({ campaignId: "c1", purchases: "3", addsToCart: 11, paymentInfo: 4 });
    expect(w.days[0].adSets).toEqual([{ campaignId: "111", adSetId: "222", name: "Ad set 222", spend: "4.10", impressions: 300, clicks: 7, purchases: "1", purchaseValue: "50.00" }]);
    expect(w.days[1].adSets!.map((a) => a.adSetId)).toEqual(["223"]);
    expect(w.days[1].campaigns).toEqual([]);

    expect(urls).toHaveLength(2); // the account, then the campaign level
    expect(adsetUrls).toHaveLength(1);
    const a = new URL(adsetUrls[0]);
    expect(adsetUrls[0].startsWith(`${GRAPH}/act_${ACCT}/insights?`)).toBe(true);
    expect(a.searchParams.get("time_increment")).toBe("1");
    expect(a.searchParams.get("fields")).toBe("campaign_id,adset_id,adset_name,spend,impressions,clicks,actions,action_values,account_currency");
    expect(a.searchParams.get(PURCHASE_ATTRIBUTION.param)).toBe("true");
    for (const u of [...urls, ...adsetUrls]) expect(u).not.toContain(TOKEN);
    expect(methods.every((m) => m === "GET")).toBe(true);
  });

  it("drops a chunk whose ad-set level stops, keeping the chunks before it", async () => {
    stub([ACCOUNT, page([row("2026-11-01", "c1")]), page([row("2026-11-08", "c2")])], [page([]), graphError(400, 17)]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-10");
    expect(w.stoppedReason).toBe("rate_limited");
    expect(w.days.map((d) => d.day)).toEqual(["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07"]);
  });

  it("halves the chunk on code 100 subcode 1487534 (too much data per call)", async () => {
    const tooMuch: Reply = [400, { error: { code: 100, error_subcode: 1487534, message: "Please reduce the amount of data" } }];
    stub([ACCOUNT, tooMuch, page([]), page([])]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-07");
    expect(w.stoppedReason).toBeUndefined();
    expect(urls.slice(1).map((u) => JSON.parse(param(u, "time_range")!))).toEqual([
      { since: "2026-11-01", until: "2026-11-07" },
      { since: "2026-11-01", until: "2026-11-04" },
      { since: "2026-11-05", until: "2026-11-07" },
    ]);
    // The same code on the ad-set level halves too.
    stub([ACCOUNT, page([]), page([]), page([])], [tooMuch, page([]), page([])]);
    const again = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-07");
    expect(again.stoppedReason).toBeUndefined();
    expect(again.days).toHaveLength(7);
  });

  it("stops as rate_limited when the insights throttle header is at 80 % with pages to come", async () => {
    const throttle = { "x-fb-ads-insights-throttle": JSON.stringify({ app_id_util_pct: 80, acc_id_util_pct: 10, ads_api_access_tier: "development_access" }) };
    stub([ACCOUNT, [200, { data: [row("2026-11-01", "c1")], paging: { cursors: { after: "CUR1" }, next: "x" } }, throttle]]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-03");
    expect(w.stoppedReason).toBe("rate_limited");
    expect(w.days).toEqual([]);
    // On the last page of the window: kept, and marked busy.
    stub([ACCOUNT, page([row("2026-11-01", "c1")])], [[200, { data: [] }, throttle]]);
    const busy = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-03");
    expect(busy).toMatchObject({ busy: true });
    expect(busy.days).toHaveLength(3);
  });

  it.each([
    ["an ad set id that isn't digits", adsetRow("2026-11-01", "111", "__proto__")],
    ["a campaign id that isn't digits", adsetRow("2026-11-01", "c1", "222")],
    ["a day outside the chunk", adsetRow("2026-10-31", "111", "222")],
    ["another currency", adsetRow("2026-11-01", "111", "222", { account_currency: "USD" })],
  ])("stops as failed on %s", async (_name, bad) => {
    stub([ACCOUNT, page([])], [page([bad])]);
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-02");
    expect(w.stoppedReason).toBe("failed");
    expect(w.days).toEqual([]);
  });

  it("asks both levels for every status, ARCHIVED and DELETED included", async () => {
    stub([ACCOUNT, page([])]);
    await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-02");
    const c = JSON.parse(param(urls[1], "filtering")!);
    const a = JSON.parse(param(adsetUrls[0], "filtering")!);
    expect(c).toEqual([{ field: "campaign.effective_status", operator: "IN", value: expect.arrayContaining(["ACTIVE", "PAUSED", "ARCHIVED", "DELETED"]) }]);
    expect(a).toEqual([{ field: "adset.effective_status", operator: "IN", value: expect.arrayContaining(["ACTIVE", "CAMPAIGN_PAUSED", "ARCHIVED", "DELETED"]) }]);
  });

  it("created: reads from the account's first day in its zone, nothing before it; an unreadable one changes nothing", async () => {
    const born = (created_time: unknown): Reply => [200, { ...(ACCOUNT[1] as object), created_time }];
    stub([born("2026-11-01T23:30:00+0000"), page([])]); // 2 Nov in Paris
    const w = await fetchAdWindow(TOKEN, ACCT, "2026-10-30", "2026-11-03", { created: true });
    expect(param(urls[0], "fields")).toContain("created_time");
    expect(JSON.parse(param(urls[1], "time_range")!)).toEqual({ since: "2026-11-02", until: "2026-11-03" });
    expect(w.days.map((d) => d.day)).toEqual(["2026-11-02", "2026-11-03"]);
    stub([born("2026-11-20T10:00:00+0000")]);
    expect(await fetchAdWindow(TOKEN, ACCT, "2026-10-30", "2026-11-03", { created: true })).toEqual({ days: [], currency: "EUR", timeZone: "Europe/Paris" });
    stub([born("soon"), page([])]);
    expect((await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-02", { created: true })).days).toHaveLength(2);
  });

  it("names a refusal of the dates, and only that", async () => {
    for (const [code, message, dates] of [[3018, "x", true], [100, "(#100) The time_range start is not valid", true], [100, "Invalid parameter", undefined], [1, "since", undefined]] as const) {
      stub([ACCOUNT, graphError(400, code, message)]);
      const w = await fetchAdWindow(TOKEN, ACCT, "2026-11-01", "2026-11-02");
      expect([w.stoppedReason, w.refusedDates]).toEqual(["failed", dates]);
    }
  });
});

describe("fetchAdReach", () => {
  const range = { from: "2026-11-01", to: "2026-11-30" };
  const far = () => Date.now() + 60_000;

  it("reads campaign, ad set and account reach in 3 GETs with no breakdowns; an absent number is null, never 0", async () => {
    stub([
      page([{ campaign_id: "111", reach: "5000", frequency: "1.84" }, { campaign_id: "112" }]),
      page([{ reach: "7200", frequency: "2.9" }]),
    ], [page([{ campaign_id: "111", adset_id: "222", reach: "3000", frequency: "2.1" }, { campaign_id: "111", adset_id: "223", reach: "40" }])]);
    const r = await fetchAdReach(TOKEN, ACCT, range, far());
    expect(r).toEqual({
      campaigns: { "111": { reach: 5000, frequency: 1.84 }, "112": { reach: null, frequency: null } },
      adSets: { "222": { reach: 3000, frequency: 2.1 }, "223": { reach: 40, frequency: null } },
      account: { reach: 7200, frequency: 2.9 },
    });
    expect(urls).toHaveLength(2);
    expect(new URL(urls[1]).searchParams.get("level")).toBe("account");
    expect(new URL(urls[1]).searchParams.get("fields")).toBe("reach,frequency");
    expect(adsetUrls).toHaveLength(1);
    for (const u of [...urls, ...adsetUrls]) {
      const q = new URL(u).searchParams;
      expect(u.startsWith(`${GRAPH}/act_${ACCT}/insights?`)).toBe(true);
      expect(q.get("breakdowns")).toBeNull();
      expect(q.get("time_increment")).toBeNull();
      expect(JSON.parse(q.get("time_range")!)).toEqual({ since: range.from, until: range.to });
      expect(u).not.toContain(TOKEN);
    }
    expect(new URL(urls[0]).searchParams.get("level")).toBe("campaign");
  });

  it("an account with no row in the range (nothing delivered) has null account reach", async () => {
    stub([page([]), page([])]);
    expect((await fetchAdReach(TOKEN, ACCT, range, far())).account).toBeNull();
  });

  it("rejects ids that aren't Meta's digits (__proto__ and the like)", async () => {
    stub([page([{ campaign_id: "__proto__", reach: "1" }])]);
    await expect(fetchAdReach(TOKEN, ACCT, range, far())).rejects.toMatchObject({ reason: "failed" });
    stub([page([])], [page([{ campaign_id: "111", adset_id: "constructor", reach: "1" }])]);
    await expect(fetchAdReach(TOKEN, ACCT, range, far())).rejects.toMatchObject({ reason: "failed" });
  });

  it("stops as capped at the deadline and isn't tried again on a server error", async () => {
    stub([page([])]);
    await expect(fetchAdReach(TOKEN, ACCT, range, Date.now() - 1)).rejects.toMatchObject({ reason: "capped" });
    stub([[500, {}], [500, {}]]);
    await expect(fetchAdReach(TOKEN, ACCT, range, far())).rejects.toMatchObject({ reason: "failed" });
    expect(urls).toHaveLength(1);
  });

  it("maps Meta's codes to our reasons without its text", async () => {
    stub([graphError(400, 190, `bad ${TOKEN}`)]);
    await expect(fetchAdReach(TOKEN, ACCT, range, far())).rejects.toMatchObject({ reason: "reconnect" });
    expect(JSON.stringify(logs.mock.calls)).not.toContain(TOKEN);
  });
});

describe("fetchAdCreatives", () => {
  const range = { from: "2026-11-01", to: "2026-11-30" };
  const row = (ad_id: string, more = {}) => ({ ad_id, ad_name: `Ad ${ad_id}`, adset_name: "Set", spend: "10.50", impressions: "100", clicks: "7", account_currency: "EUR", actions: [{ action_type: "omni_purchase", value: "2" }], action_values: [{ action_type: "omni_purchase", value: "300.00" }], ...more });
  /** Meta's answer to a batch: one item per creative, in the order asked. */
  const batch = (...bodies: object[]): Reply => [200, bodies.map((b) => ({ code: 200, body: JSON.stringify(b) }))];
  const read = () => fetchAdCreatives(TOKEN, ACCT, "111", range, Date.now() + 60_000);

  it("joins each ad's figures with what it looks like, asking the account for that campaign only", async () => {
    stub([
      page([row("1"), row("2"), row("3")]),
      page([{ id: "1", effective_status: "ACTIVE", preview_shareable_link: "https://fb.me/x", creative: { id: "71" } }, { id: "2", effective_status: "ADSET_PAUSED", creative: { id: "72" } }, { id: "9", creative: { id: "79" } }]),
      batch(
        { body: " Hello ", title: "Table", image_url: "https://cdn/x.jpg" },
        { product_set_id: "9", thumbnail_url: "https://cdn/t.jpg", object_story_spec: { template_data: { message: "Shop {{product.name}}", name: "{{product.price}}" } } },
      ),
      page([{ id: "5", name: "Oak table", image_url: "https://cdn/oak.jpg" }]),
    ]);
    const r = await read();
    expect(r).toMatchObject({ currency: "EUR", more: 0, looks: true, spend: "31.5" });
    expect(r.ads[0]).toEqual({ adId: "1", name: "Ad 1", adSet: "Set", on: true, format: "image", picture: "https://cdn/x.jpg", title: "Table", text: "Hello", link: "https://fb.me/x", spend: "10.50", impressions: 100, clicks: 7, purchases: 2, purchaseValue: "300.00" });
    expect(r.ads[1]).toMatchObject({ on: false, format: "catalogue", picture: "https://cdn/oak.jpg", title: null, text: "Shop Oak table" });
    expect(r.ads[2]).toMatchObject({ on: null, format: null, picture: null, spend: "10.50" });
    const q = new URL(urls[0]).searchParams;
    expect(urls[0].startsWith(`${GRAPH}/act_${ACCT}/insights?`)).toBe(true);
    expect(JSON.parse(q.get("filtering")!)).toMatchObject([{ field: "campaign.id", operator: "IN", value: ["111"] }, { field: "ad.effective_status", operator: "IN" }]);
    expect(urls[1].startsWith(`${GRAPH}/111/ads?`)).toBe(true);
    const asked = (JSON.parse(new URLSearchParams(bodies[2]).get("batch")!) as { relative_url: string }[]).map((b) => new URL(b.relative_url, "https://x"));
    expect(asked.map((u) => [u.pathname, u.searchParams.get("thumbnail_width"), u.searchParams.get("thumbnail_height")])).toEqual([["/71", "480", "480"], ["/72", "480", "480"]]);
    expect(urls[3].startsWith(`${GRAPH}/9/products?`)).toBe(true);
    expect(urls.join()).not.toContain(TOKEN);
  });
  it("a catalogue ad whose products Meta refuses has no picture: never its grey symbol, nor Meta's codes", async () => {
    stub([page([row("1")]), page([{ id: "1", creative: { id: "71" } }]), batch({ product_set_id: "9", title: "{{product.name}}", body: "Hello", thumbnail_url: "https://cdn/t.jpg" }), [400, { error: { code: 100 } }]]);
    expect(await read()).toMatchObject({ looks: true, ads: [{ format: "catalogue", picture: null, title: null, text: "Hello" }] });
  });
  it("keeps the figures when Meta won't say what the ads look like, and drops a link that isn't https", async () => {
    stub([page([row("1")]), [400, { error: { code: 100 } }]]);
    expect(await read()).toMatchObject({ looks: false, ads: [{ spend: "10.50", picture: null }] });
    stub([page([row("1")]), page([{ id: "1", creative: { id: "71" } }]), batch({ image_url: "javascript:alert(1)" })]);
    expect((await read()).ads[0].picture).toBeNull();
  });
  it("asks again without the deleted ads when Meta refuses that filter", async () => {
    stub([[400, { error: { code: 100 } }], page([row("1")]), page([])]);
    expect((await read()).ads).toHaveLength(1);
    expect(JSON.parse(new URL(urls[1]).searchParams.get("filtering")!)).toHaveLength(1);
  });
  it("reads the creatives one by one when Meta refuses them together", async () => {
    stub([page([row("1")]), page([{ id: "1", creative: { id: "71" } }]), [400, { error: { code: 100 } }], [200, { body: "Hello", thumbnail_url: "https://cdn/t.jpg" }]]);
    expect(await read()).toMatchObject({ looks: true, ads: [{ text: "Hello", picture: "https://cdn/t.jpg" }] });
    expect(urls[3].startsWith(`${GRAPH}/71?`)).toBe(true);
  });
  it("books every call past the first three before making it, and leaves it out when the account has none left", async () => {
    const refused: Parameters<typeof stub>[0] = [[400, { error: { code: 100 } }], page([row("1"), row("2")]), page([{ id: "1", creative: { id: "71" } }, { id: "2", creative: { id: "72" } }]), [400, { error: { code: 100 } }], [200, { product_set_id: "9" }], [200, { body: "B" }], page([{ id: "5", image_url: "https://cdn/oak.jpg" }])];
    const more = vi.fn(async (calls: number) => calls > 0);
    const booked = () => fetchAdCreatives(TOKEN, ACCT, "111", range, Date.now() + 60_000, more);
    stub([...refused]);
    await booked();
    expect(more.mock.calls).toEqual([[1], [2], [1]]); // without the deleted ads, the two creatives, the one product set
    expect(urls).toHaveLength(3 + 1 + 2 + 1);
    more.mockImplementation(async (calls) => calls < 2);
    stub([...refused]);
    expect(await booked()).toMatchObject({ looks: false, ads: [{ spend: "10.50" }, { spend: "10.50" }] });
    expect(urls).toHaveLength(4);
  });
  it("a lost login is an error, and a campaign without ads asks nothing more", async () => {
    stub([page([row("1")]), [401, { error: { code: 190 } }]]);
    await expect(read()).rejects.toMatchObject({ reason: "reconnect" });
    stub([page([])]);
    expect((await read()).ads).toEqual([]);
    expect(urls).toHaveLength(1);
  });
});
