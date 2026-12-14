// A local stand-in for the Google Ads REST API, for running the server and worker without calling Google.
// Shapes come from Google's docs and tests/fixtures/google-ads (built from the docs, not recorded from a live account).
//
//   node scripts/mock-google-ads.mjs [port]        (default 4510, or MOCK_GOOGLE_ADS_PORT; 0: any free one, printed)
//   GOOGLE_ADS_API_BASE=http://127.0.0.1:4510      (on the local server and worker; never in production)
//
// Answers:
// - GET  /v26/customers:listAccessibleCustomers       accessible-customers.json
// - POST /v26/customers/<id>/googleAds:searchStream   by the query's FROM: customer_client (per seed fixture),
//   customer (the account's currency and zone), campaign (spend, or purchases when the query filters
//   conversion_action_category). Campaign days are made up for every day of the query's BETWEEN, so a backfill fills.
//   A campaign query without segments.date is the campaign list (status, delivery, budget): campaigns.json.
//   Every other query is answered from VIEWS, by its FROM, with the asked customer id in the resource names:
//   - the targeting read's (campaign_criterion, ad_group_criterion, geo_target_constant, asset_group_signal, audience),
//     about Search campaign 111 and Performance Max campaign 333 of campaigns.json;
//   - the products read's (shopping_performance_view, landing_page_view): the 30-day file, or the 7-day one when the
//     query holds LAST_7_DAYS. Shopping 222 (Shopify channel ids, a numeric SKU, an unknown id, an item with two
//     titles), paused PMax 333, and product pages for Search 111 and Display 444 (a home page, another host).
// - A customer id can be made to fail: MOCK_GOOGLE_ADS_FAIL="1234567890:quota,9876543210:not_approved", or at runtime
//   POST /__fail?customer=<id>&kind=<kind> (kind "none" clears). Kinds: the keys of errors.json, and "stream" (a
//   stream whose second element is an error).
// - GET /__calls: how many API calls it has answered (for checking the call budget by hand).
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = join(import.meta.dirname, "..", "tests", "fixtures", "google-ads");
const fixture = (name) => JSON.parse(readFileSync(join(DIR, name), "utf8"));
const ERRORS = fixture("errors.json");
const SEEDS = {
  "1234567890": "customer-client-direct.json",
  "9876543210": "customer-client-manager.json",
  "5550001111": "customer-client-sub-manager.json",
};
/** Queries answered from one fixture by their FROM: a file, or [30-day file, 7-day file] (LAST_7_DAYS picks the second). */
const VIEWS = {
  campaign_criterion: "campaign-criteria.json",
  ad_group_criterion: "ad-group-criteria.json",
  geo_target_constant: "geo-targets.json",
  asset_group_signal: "asset-group-signals.json",
  audience: "audiences.json",
  shopping_performance_view: ["shopping-products-30.json", "shopping-products-7.json"],
  landing_page_view: ["landing-pages-30.json", "landing-pages-7.json"],
};
const CAMPAIGNS = [
  { id: "111", name: "Search Brand" },
  { id: "222", name: "Shopping All" },
];

const port = Number(process.argv[2] ?? process.env.MOCK_GOOGLE_ADS_PORT ?? 4510);
const fails = new Map(
  (process.env.MOCK_GOOGLE_ADS_FAIL ?? "").split(",").filter(Boolean).map((p) => p.split(":")),
);
let calls = 0;

/** Every client any seed lists, by id: the account's currency and zone for FROM customer. */
function clients() {
  const out = new Map();
  for (const file of Object.values(SEEDS)) {
    for (const r of fixture(file)[0].results) out.set(r.customerClient.id, r.customerClient);
  }
  return out;
}

function days(query) {
  const m = /BETWEEN '(\d{4}-\d{2}-\d{2})' AND '(\d{4}-\d{2}-\d{2})'/.exec(query);
  if (!m) return [];
  const out = [];
  for (let d = new Date(`${m[1]}T00:00:00Z`); d.toISOString().slice(0, 10) <= m[2]; d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/** A stable small number from a day and a campaign, so the same window reads the same twice. */
const seed = (day, id) => [...`${day}${id}`].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 1000;

function campaignRows(customerId, query) {
  const purchases = /conversion_action_category/.test(query);
  const results = [];
  for (const day of days(query)) {
    for (const c of CAMPAIGNS) {
      const n = seed(day, c.id);
      const campaign = { resourceName: `customers/${customerId}/campaigns/${c.id}`, id: c.id, name: c.name };
      if (purchases) {
        if (n % 3 === 0) continue; // not every day converts
        results.push({ campaign, segments: { date: day, conversionActionCategory: "PURCHASE" }, metrics: { conversions: (n % 7) / 2, conversionsValue: (n % 7) * 21.5 } });
      } else {
        results.push({ campaign, segments: { date: day }, metrics: { costMicros: String((n + 100) * 50_000), impressions: String(n * 10 + 50), clicks: String(n % 40) } });
      }
    }
  }
  return [{ results, fieldMask: "", requestId: "mock" }];
}

function searchStream(customerId, query, loginCustomerId) {
  if (/FROM customer_client/.test(query)) {
    const file = SEEDS[customerId];
    return file ? [200, fixture(file)] : [ERRORS.permission.status, ERRORS.permission.body];
  }
  if (/FROM customer\b/.test(query)) {
    const known = clients().get(customerId);
    if (!known) return [ERRORS.permission.status, ERRORS.permission.body];
    // A client under a manager needs the manager's id in login-customer-id (the direct one does not).
    if (customerId !== "1234567890" && !loginCustomerId) return [ERRORS.permission.status, ERRORS.permission.body];
    const body = fixture("customer.json");
    Object.assign(body[0].results[0].customer, {
      resourceName: `customers/${customerId}`, id: customerId, descriptiveName: known.descriptiveName,
      currencyCode: known.currencyCode, timeZone: known.timeZone, status: known.status, testAccount: known.testAccount,
    });
    return [200, body];
  }
  if (/FROM campaign\b/.test(query)) return [200, /segments\.date/.test(query) ? campaignRows(customerId, query) : fixture("campaigns.json")];
  const table = /FROM (\w+)/.exec(query)?.[1];
  const view = VIEWS[table];
  if (view) {
    const file = Array.isArray(view) ? view[/LAST_7_DAYS/.test(query) ? 1 : 0] : view;
    return [200, JSON.parse(readFileSync(join(DIR, file), "utf8").replaceAll("customers/1234567890/", `customers/${customerId}/`))];
  }
  return [ERRORS.query.status, ERRORS.query.body];
}

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  if (url.pathname === "/__calls") return send(res, 200, { calls });
  if (url.pathname === "/__fail" && req.method === "POST") {
    const id = url.searchParams.get("customer");
    const kind = url.searchParams.get("kind");
    if (!id || !kind) return send(res, 400, { error: "customer and kind required" });
    if (kind === "none") fails.delete(id);
    else fails.set(id, kind);
    return send(res, 200, { fails: Object.fromEntries(fails) });
  }
  if (!/^Bearer \S+/.test(req.headers.authorization ?? "")) return send(res, ERRORS.auth.status, ERRORS.auth.body);
  calls++;
  if (req.method === "GET" && url.pathname === "/v26/customers:listAccessibleCustomers") {
    return send(res, 200, fixture("accessible-customers.json"));
  }
  const m = /^\/v26\/customers\/(\d{10})\/googleAds:searchStream$/.exec(url.pathname);
  if (req.method !== "POST" || !m) return send(res, 404, { error: { code: 404, message: "Not found", status: "NOT_FOUND" } });
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const fail = fails.get(m[1]);
    if (fail === "stream") return send(res, 200, fixture("stream-error.json"));
    if (fail && ERRORS[fail]) return send(res, ERRORS[fail].status, ERRORS[fail].body);
    let query = "";
    try {
      query = JSON.parse(raw).query ?? "";
    } catch {
      return send(res, ERRORS.query.status, ERRORS.query.body);
    }
    const [status, body] = searchStream(m[1], query, req.headers["login-customer-id"]);
    send(res, status, body);
  });
}).listen(port, "127.0.0.1", () => console.log(`mock Google Ads on http://127.0.0.1:${server.address().port}`));
