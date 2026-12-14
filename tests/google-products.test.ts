// The products reader: search() options, the four queries, sums, keys and stops. Shapes from Google's v26 docs.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import shopping30 from "./fixtures/google-ads/shopping-products-30.json";
import shopping7 from "./fixtures/google-ads/shopping-products-7.json";
import landing30 from "./fixtures/google-ads/landing-pages-30.json";
import landing7 from "./fixtures/google-ads/landing-pages-7.json";
import customer from "./fixtures/google-ads/customer.json";
import {
  assertReadUrl, fetchGoogleProducts, GoogleAdsStop, MAX_PRODUCT_ROWS, PRODUCT_SEARCH, productPage, RETRY_WAITS_MS, search, type GoogleAccess, type GoogleProductRow,
} from "@/server/data/google-ads";

type Reply = [number, unknown];
let calls: { url: string; query: string }[];
function stub(answer: (query: string) => Reply) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const query = init.body ? JSON.parse(String(init.body)).query : "";
    calls.push({ url, query });
    const [status, body] = answer(query);
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }));
}
/** Answers each query by its view and window, like the mock. */
const byView = (over: Partial<Record<"S30" | "S7" | "L30" | "L7", Reply>> = {}) =>
  stub((q) => {
    const k = `${/shopping_performance_view/.test(q) ? "S" : "L"}${/LAST_7_DAYS/.test(q) ? 7 : 30}` as "S30" | "S7" | "L30" | "L7";
    return over[k] ?? [200, { S30: shopping30, S7: shopping7, L30: landing30, L7: landing7 }[k]];
  });
const stream = (results: unknown[]): Reply => [200, [{ results }]];
const shopRow = (cid: string, id: string, title: string | null, cost: number, extra: Record<string, unknown> = {}) => ({
  campaign: { id: cid }, segments: title === null ? { productItemId: id } : { productItemId: id, productTitle: title },
  metrics: { costMicros: String(cost), clicks: "1", impressions: "10", conversions: 0, conversionsValue: 0, ...extra },
});
const landRow = (cid: string, url: string, cost: number) => ({ campaign: { id: cid }, landingPageView: { unexpandedFinalUrl: url }, metrics: { costMicros: String(cost), clicks: "1", impressions: "5" } });

const access = (): GoogleAccess => ({ current: async () => "ya29.t", renew: async () => "ya29.t" });
const TARGET = { customerId: "1234567890", loginCustomerId: null };
const BOTH = { shopping: true, links: true };
const read = async (kinds = BOTH, signal?: AbortSignal) => {
  const r = await fetchGoogleProducts(access(), TARGET, kinds, signal ?? new AbortController().signal);
  return r;
};
const rowsOf = async (kinds = BOTH) => {
  const r = await read(kinds);
  if (!r.rows) throw new Error(`stopped ${r.stoppedReason}`);
  return r.rows;
};
const find = (rows: GoogleProductRow[], campaignId: string, key: string, host: string | null = null) => rows.find((r) => r.campaignId === campaignId && r.key === key && r.host === host);

let logs: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  RETRY_WAITS_MS.splice(0, 2, 0, 0);
  logs = [vi.spyOn(console, "error").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {})];
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("search() options", () => {
  /** A Google that answers after 20 s: the call's own timeout decides (AbortSignal.timeout is watched, not waited out). */
  function slowGoogle() {
    const asked: number[] = [];
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => (asked.push(ms), real(ms)));
    calls = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push({ url, query: "" });
      if (asked.at(-1)! < 20_000) throw new DOMException("The operation timed out.", "TimeoutError");
      return new Response(JSON.stringify(customer), { status: 200 });
    }));
    return asked;
  }

  it("a 20 s answer succeeds with timeoutMs 60 s, and stops (3 attempts) at the default 15 s", async () => {
    const asked = slowGoogle();
    expect(await search(access(), TARGET, "SELECT customer.id FROM customer", undefined, { timeoutMs: 60_000 })).toHaveLength(1);
    expect(asked).toEqual([60_000]);
    asked.length = 0;
    calls = [];
    await expect(search(access(), TARGET, "SELECT customer.id FROM customer")).rejects.toMatchObject({ reason: "failed" });
    expect(asked).toEqual([15_000, 15_000, 15_000]);
    expect(calls).toHaveLength(3);
  });

  it("retries: 1 makes 2 attempts; the default makes 3", async () => {
    stub(() => [500, {}]);
    await expect(search(access(), TARGET, "SELECT customer.id FROM customer", undefined, { retries: 1 })).rejects.toMatchObject({ reason: "failed" });
    expect(calls).toHaveLength(2);
    stub(() => [500, {}]);
    await expect(search(access(), TARGET, "SELECT customer.id FROM customer")).rejects.toMatchObject({ reason: "failed" });
    expect(calls).toHaveLength(3);
  });

  it("maxBytes: a longer answer stops as capped, logged with its length only", async () => {
    stub(() => [200, [{ results: [{ campaign: { name: "secret-name" } }] }]]);
    const e = await search(access(), TARGET, "SELECT campaign.name FROM campaign", undefined, { maxBytes: 20 }).catch((x) => x);
    expect(e).toBeInstanceOf(GoogleAdsStop);
    expect(e.reason).toBe("capped");
    expect(JSON.stringify(logs.flatMap((l) => l.mock.calls))).not.toContain("secret-name");
    stub(() => [200, [{ results: [] }]]);
    expect(await search(access(), TARGET, "SELECT campaign.name FROM campaign", undefined, { maxBytes: 1_000 })).toEqual([]);
  });

  it("the products pass 60 s, 1 retry and 50 MB", () => {
    expect(PRODUCT_SEARCH).toEqual({ timeoutMs: 60_000, retries: 1, maxBytes: 50_000_000 });
  });
});

describe("fetchGoogleProducts: the queries", () => {
  it("reads only through searchStream; every query holds clicks > 0; only the 30-day Shopping one selects the title", async () => {
    byView();
    await rowsOf();
    expect(calls).toHaveLength(4);
    for (const c of calls) {
      expect(() => assertReadUrl(c.url)).not.toThrow();
      expect(c.query).toContain("metrics.clicks > 0");
    }
    expect(calls.map((c) => /product_title/.test(c.query))).toEqual([true, false, false, false]);
    expect(calls.map((c) => /FROM (\w+)/.exec(c.query)![1] + (/LAST_7_DAYS/.test(c.query) ? " 7" : / LAST_30_DAYS/.test(c.query) ? " 30" : ""))).toEqual([
      "shopping_performance_view 30", "shopping_performance_view 7", "landing_page_view 30", "landing_page_view 7",
    ]);
  });

  it("kinds give 2 or 4 calls", async () => {
    byView();
    await rowsOf({ shopping: true, links: false });
    expect(calls.every((c) => /shopping_performance_view/.test(c.query)) && calls.length === 2).toBe(true);
    byView();
    await rowsOf({ shopping: false, links: true });
    expect(calls.every((c) => /landing_page_view/.test(c.query)) && calls.length === 2).toBe(true);
    byView();
    await rowsOf(BOTH);
    expect(calls).toHaveLength(4);
  });
});

describe("fetchGoogleProducts: sums and keys", () => {
  it("the 7- and 30-day files land in their own windows, per key", async () => {
    byView();
    const rows = await rowsOf({ shopping: true, links: false });
    const oak = find(rows, "222", "shopify_fr_1001_2001")!;
    expect([oak.last30.cost, oak.last30.clicks, oak.last30.conversions, oak.last7.cost, oak.last7.clicks, oak.last7.conversions]).toEqual(["12.34", 30, "2.00", "3.10", 7, "1.00"]);
    expect(find(rows, "222", "88001234")!.last7.cost).toBe("0.50");
    expect(find(rows, "222", "88001234")!.last30.cost).toBe("6.50");
    // Only in the 30-day file: 7-day figures are zero.
    expect(find(rows, "222", "shopify_fr_1006_2060")!.last7).toEqual({ cost: "0.00", clicks: 0, impressions: 0, conversions: "0.00", conversionValue: "0.00" });
    // One item in two campaigns stays two rows.
    expect(find(rows, "333", "shopify_fr_1001_2001")!.last30.cost).toBe("1.50");
  });

  it("one item id with two titles is one row: raw figures summed, rounded once, the highest-cost title", async () => {
    byView({
      S30: stream([
        shopRow("222", "abc", "Cheaper title", 1_005_000, { conversions: 0.125, conversionsValue: 1.005 }),
        shopRow("222", "abc", "Dearer title", 1_005_001, { conversions: 0.125, conversionsValue: 1.005 }),
      ]),
      S7: stream([]),
    });
    const [row, ...rest] = await rowsOf({ shopping: true, links: false });
    expect(rest).toEqual([]);
    // Each row rounded alone would give 1.00 + 1.00 = 2.00 and 0.12 + 0.12 = 0.24.
    expect([row.last30.cost, row.last30.conversions, row.last30.conversionValue, row.last30.clicks, row.last30.impressions]).toEqual(["2.01", "0.25", "2.01", 2, 20]);
    expect(row.title).toBe("Dearer title");
  });

  it("titles tied on cost keep the alphabetically first, whatever the order", async () => {
    byView({ S30: stream([shopRow("222", "abc", "Zebra", 1_000_000), shopRow("222", "abc", "Apple", 1_000_000)]), S7: stream([]) });
    expect((await rowsOf({ shopping: true, links: false }))[0].title).toBe("Apple");
  });

  it("the fixture's item with two titles keeps the dearer one", async () => {
    byView();
    const arc = find(await rowsOf({ shopping: true, links: false }), "222", "shopify_fr_1005_2050")!;
    expect([arc.title, arc.last30.cost, arc.last30.clicks]).toEqual(["Lamp Arc", "4.00", 8]);
  });

  it("item ids are trimmed and lowercased: SHOPIFY_FR_1_2 and shopify_fr_1_2 are one key; empty and over-long ids are skipped", async () => {
    byView({
      S30: stream([shopRow("222", "SHOPIFY_FR_1_2", "A", 1_000_000), shopRow("222", " shopify_fr_1_2 ", "A", 2_000_000), shopRow("222", "", "E", 1), shopRow("222", "x".repeat(201), "L", 1)]),
      S7: stream([]),
    });
    const rows = await rowsOf({ shopping: true, links: false });
    expect(rows.map((r) => [r.key, r.last30.cost])).toEqual([["shopify_fr_1_2", "3.00"]]);
  });

  it("titles are capped at 150 characters with control characters taken out", async () => {
    byView({ S30: stream([shopRow("222", "abc", `Chair\u0000‮${"x".repeat(200)}`, 1)]), S7: stream([]) });
    const [row] = await rowsOf({ shopping: true, links: false });
    expect(row.title!.length).toBe(150);
    expect(row.title).not.toMatch(/[\u0000‮]/);
  });

  it("URL rows: one handle on two URLs of a host sums (www, case, slash and query aside); another host stays apart; no handle is skipped", async () => {
    byView();
    const rows = await rowsOf({ shopping: false, links: true });
    const own = find(rows, "111", "oslo-chair", "bois-chiffons.example")!;
    expect([own.last30.cost, own.last30.clicks, own.last7.cost, own.source, own.title]).toEqual(["6.00", 45, "1.30", "URL", null]);
    expect(find(rows, "111", "oslo-chair", "other-shop.example")!.last30.cost).toBe("0.70");
    expect(find(rows, "111", "chaise-été", "bois-chiffons.example")).toBeTruthy(); // decoded
    expect(rows.filter((r) => r.campaignId === "111")).toHaveLength(3); // the home page is skipped
    expect(rows.filter((r) => r.campaignId === "444").map((r) => r.key)).toEqual(["linen-throw"]); // a collection page too
    expect(JSON.stringify(rows)).not.toContain("http");
  });

  it("a 201-character handle is skipped; a 200-character one is kept; a handle that won't decode keeps its raw form", async () => {
    byView({
      L30: stream([landRow("111", `https://s.example/products/${"a".repeat(201)}`, 1), landRow("111", `https://s.example/products/${"b".repeat(200)}`, 1), landRow("111", "https://s.example/products/bad%E0%A4%A", 1)]),
      L7: stream([]),
    });
    const rows = await rowsOf({ shopping: false, links: true });
    expect(rows.map((r) => r.key)).toEqual(["b".repeat(200), "bad%e0%a4%a"]);
  });

  it("productPage: the host without www and the decoded, lowercased handle", () => {
    expect(productPage("https://WWW.Shop.example/fr/products/Chaise-%C3%A9T%C3%A9/?x=1#top")).toEqual({ host: "shop.example", handle: "chaise-été" });
    expect(productPage("https://shop.example/collections/all")).toBeNull();
    expect(productPage("not a url")).toBeNull();
    expect(productPage(null)).toBeNull();
  });

  it("a bad number or campaign id fails the read", async () => {
    byView({ S30: stream([shopRow("222", "abc", "A", 1, { clicks: { x: 1 } })]) });
    expect(await read({ shopping: true, links: false })).toEqual({ rows: null, stoppedReason: "failed" });
    byView({ S30: stream([{ ...shopRow("222", "abc", "A", 1), campaign: {} }]) });
    expect(await read({ shopping: true, links: false })).toEqual({ rows: null, stoppedReason: "failed" });
  });
});

describe("fetchGoogleProducts: stops", () => {
  it("a stop in the third query gives no rows at all", async () => {
    byView({ L30: [429, { error: { code: 429, status: "RESOURCE_EXHAUSTED" } }] });
    expect(await read()).toEqual({ rows: null, stoppedReason: "rate_limited" });
    expect(calls).toHaveLength(3);
  });

  it("more than MAX_PRODUCT_ROWS rows in one query stops as capped, logging the count only", async () => {
    expect(MAX_PRODUCT_ROWS).toBe(100_000);
    const many = Array.from({ length: MAX_PRODUCT_ROWS + 1 }, (_, i) => shopRow("222", `id-${i}`, "Secret title", 1));
    byView({ S30: stream(many) });
    expect(await read({ shopping: true, links: false })).toEqual({ rows: null, stoppedReason: "capped" });
    expect(JSON.stringify(logs.flatMap((l) => l.mock.calls))).not.toContain("Secret title");
  });

  it("an aborted signal stops with no retry", async () => {
    const ctl = new AbortController();
    calls = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push({ url, query: "" });
      ctl.abort();
      throw new DOMException("aborted", "AbortError");
    }));
    expect(await read(BOTH, ctl.signal)).toEqual({ rows: null, stoppedReason: "failed" });
    expect(calls).toHaveLength(1);
  });

  it("nothing is logged that holds a key, a title or a URL", async () => {
    byView();
    await rowsOf();
    const out = JSON.stringify(logs.flatMap((l) => l.mock.calls));
    for (const s of ["oslo", "Oslo", "http", "shopify_fr", "Mystery"]) expect(out).not.toContain(s);
  });
});
