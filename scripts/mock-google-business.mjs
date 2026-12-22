// A local stand-in for the Google Business Profile APIs (v4 reviews, Business Information, Performance), for running
// the server and worker without calling Google. Shapes from Google's docs and tests/fixtures/google-business (built
// from the docs, not recorded from a live account).
//
//   node scripts/mock-google-business.mjs [port]      (default 4520, or MOCK_GOOGLE_BUSINESS_PORT; 0: any free one, printed)
//   GOOGLE_BUSINESS_API_BASE=http://127.0.0.1:4520    (on the local server and worker; never in production)
//
// Answers, under one origin:
// - GET /v4/accounts/<a>/locations/<l>/reviews[?pageToken=page-2]   reviews-page-1.json, then reviews-page-2.json.
//   Their times are moved so the newest is a day old: one review stays past the 28-day line.
// - PUT /v4/accounts/<a>/locations/<l>/reviews/<id>/reply           { comment, updateTime } (an upsert, as Google's)
// - GET /info/v1/locations/<l>                                       location.json
// - GET /performance/v1/locations/<l>:fetchMultiDailyMetricsTimeSeries  made-up values for every asked day but each
//   7th (a gap), a value left out on even days (a 0).
// - Every call can be made to fail: POST /__fail?status=<400|401|403|404|429|500> ("none" clears); GET /__calls
//   counts the API calls answered.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const DIR = join(import.meta.dirname, "..", "tests", "fixtures", "google-business");
const fixture = (name) => JSON.parse(readFileSync(join(DIR, name), "utf8"));
const ERRORS = fixture("errors.json");
const METRICS = ["BUSINESS_IMPRESSIONS_DESKTOP_MAPS", "BUSINESS_IMPRESSIONS_DESKTOP_SEARCH", "BUSINESS_IMPRESSIONS_MOBILE_MAPS", "BUSINESS_IMPRESSIONS_MOBILE_SEARCH", "CALL_CLICKS", "BUSINESS_DIRECTION_REQUESTS", "WEBSITE_CLICKS"];
const port = Number(process.argv[2] ?? process.env.MOCK_GOOGLE_BUSINESS_PORT ?? 4520);
let fail = null;
let calls = 0;

/** The fixtures' newest change is 2026-12-21: every time moves by the same amount, so the newest is a day old now. */
const shift = Date.now() - 86_400_000 - Date.parse("2026-12-21T09:00:00Z");
const moved = (page) =>
  JSON.parse(JSON.stringify(fixture(page)), (k, v) => (/Time$/.test(k) && typeof v === "string" ? new Date(Date.parse(v) + shift).toISOString() : v));

function metrics(q) {
  const day = (p) => new Date(Date.UTC(Number(q.get(`dailyRange.${p}.year`)), Number(q.get(`dailyRange.${p}.month`)) - 1, Number(q.get(`dailyRange.${p}.day`))));
  const [from, to] = [day("start_date"), day("end_date")];
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) return [400, ERRORS["400"]];
  const asked = q.getAll("dailyMetric").length ? q.getAll("dailyMetric") : q.getAll("dailyMetrics");
  const series = asked.filter((m) => METRICS.includes(m)).map((m, i) => {
    const datedValues = [];
    for (let d = new Date(from); d <= to; d = new Date(d.getTime() + 86_400_000)) {
      const n = Math.floor(d.getTime() / 86_400_000);
      if (n % 7 === 0) continue;
      const date = { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
      datedValues.push(n % 2 === 0 && i === 0 ? { date } : { date, value: String((n % 13) + i) });
    }
    return { dailyMetric: m, timeSeries: { datedValues } };
  });
  return [200, { multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries: series }] }];
}

const send = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/__calls") return send(res, 200, { calls });
  if (url.pathname === "/__fail" && req.method === "POST") {
    const status = url.searchParams.get("status");
    fail = status && status !== "none" && ERRORS[status] ? status : null;
    return send(res, 200, { fail });
  }
  if (!/^Bearer \S+/.test(req.headers.authorization ?? "")) return send(res, 401, ERRORS["401"]);
  calls++;
  if (fail) return send(res, Number(fail), ERRORS[fail]);
  if (req.method === "GET" && /^\/v4\/accounts\/\d+\/locations\/\d+\/reviews$/.test(url.pathname)) {
    const token = url.searchParams.get("pageToken");
    if (token && token !== "page-2") return send(res, 400, ERRORS["400"]);
    return send(res, 200, moved(token ? "reviews-page-2.json" : "reviews-page-1.json"));
  }
  if (req.method === "PUT" && /^\/v4\/accounts\/\d+\/locations\/\d+\/reviews\/[\w-]+\/reply$/.test(url.pathname)) {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let comment;
      try {
        comment = JSON.parse(raw).comment;
      } catch {}
      if (typeof comment !== "string" || !comment) return send(res, 400, ERRORS["400"]);
      send(res, 200, { comment, updateTime: new Date().toISOString(), reviewReplyState: "PENDING" });
    });
    return;
  }
  if (req.method === "GET" && /^\/info\/v1\/locations\/\d+$/.test(url.pathname)) return send(res, 200, fixture("location.json"));
  if (req.method === "GET" && /^\/performance\/v1\/locations\/\d+:fetchMultiDailyMetricsTimeSeries$/.test(url.pathname)) {
    const [status, body] = metrics(url.searchParams);
    return send(res, status, body);
  }
  send(res, 404, ERRORS["404"]);
}).listen(port, "127.0.0.1", () => console.log(`mock Google Business Profile on http://127.0.0.1:${server.address().port}`));
