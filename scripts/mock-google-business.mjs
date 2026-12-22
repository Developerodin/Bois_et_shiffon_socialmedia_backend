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
// - GET /v4/accounts/<a>/locations/<l>/reviews/<id>                 one review (404 once removed)
// - PUT /v4/accounts/<a>/locations/<l>/reviews/<id>/reply           { comment, updateTime, reviewReplyState: PENDING }
//   (an upsert, as Google's; the reviews it answers for show the reply from then on)
// - GET /info/v1/locations/<l>                                       location.json
// - GET /performance/v1/locations/<l>:fetchMultiDailyMetricsTimeSeries  made-up values for every asked day but each
//   7th (a gap), a value left out on even days (a 0).
// - Every call can be made to fail: POST /__fail?status=<400|401|403|404|429|500> ("none" clears); GET /__calls
//   counts the API calls answered and the reply PUTs received (`puts`, with the last text).
// - Reply PUTs only: POST /__reply?mode=<ok|slow|timeout|accept-then-500|lose>[&ms=<n>]: slow answers after ms
//   (default 3000); timeout keeps the reply and never answers (the client gives up); accept-then-500 keeps it and
//   answers 500; lose answers 500 and keeps nothing.
// - Google's moderation: POST /__moderate?state=<APPROVED|REJECTED>[&violation=REPETITIVE][&after=<ms>] moves every
//   PENDING reply to that state, now or after ms.
// - Reviews: POST /__review?id=<reviewId>&do=<edit|remove|add>[&stars=FIVE][&comment=…][&name=…]: edit moves its
//   updateTime and text, remove makes it 404, add puts a new review (created now) at the top of page 1.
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

// The reviews as they are now: the two pages, moved once, then changed by the calls below.
const pages = [moved("reviews-page-1.json"), moved("reviews-page-2.json")];
const allReviews = () => pages.flatMap((p) => p.reviews ?? []);
const findReview = (id) => allReviews().find((r) => r.reviewId === id);
const removed = new Set();
let replyMode = { mode: "ok", ms: 3000 };
let puts = 0;
let lastPut = null;

function moderate(state, violation) {
  for (const r of allReviews()) {
    if (r.reviewReply?.reviewReplyState !== "PENDING") continue;
    r.reviewReply.reviewReplyState = state;
    if (state === "REJECTED" && violation) r.reviewReply.policyViolation = violation;
  }
}

function reviewControl(q) {
  const id = q.get("id");
  const what = q.get("do");
  if (what === "add") {
    const now = new Date().toISOString();
    const r = { reviewId: id, reviewer: { displayName: q.get("name") ?? "Claire Martin" }, starRating: q.get("stars") ?? "FIVE", comment: q.get("comment") ?? "", createTime: now, updateTime: now };
    pages[0].reviews = [r, ...(pages[0].reviews ?? [])];
    return r;
  }
  const r = findReview(id);
  if (!r) return null;
  if (what === "remove") removed.add(id);
  if (what === "edit") {
    r.updateTime = new Date().toISOString();
    r.comment = q.get("comment") ?? `${r.comment ?? ""} (edited)`;
  }
  return r;
}

const visiblePage = (i) => ({ ...pages[i], reviews: (pages[i].reviews ?? []).filter((r) => !removed.has(r.reviewId)) });

function putReply(req, res, id) {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    let comment;
    try {
      comment = JSON.parse(raw).comment;
    } catch {}
    if (typeof comment !== "string" || !comment) return send(res, 400, ERRORS["400"]);
    puts++;
    lastPut = comment;
    const review = findReview(id);
    if (!review || removed.has(id)) return send(res, 404, ERRORS["404"]);
    const reply = { comment, updateTime: new Date().toISOString(), reviewReplyState: "PENDING" };
    const { mode, ms } = replyMode;
    if (mode === "lose") return send(res, 500, ERRORS["500"]);
    review.reviewReply = reply;
    if (mode === "timeout") return; // kept, never answered
    if (mode === "accept-then-500") return send(res, 500, ERRORS["500"]);
    if (mode === "slow") return void setTimeout(() => send(res, 200, reply), ms);
    send(res, 200, reply);
  });
}

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/__calls") return send(res, 200, { calls, puts, lastPut });
  if (url.pathname === "/__reply" && req.method === "POST") {
    replyMode = { mode: url.searchParams.get("mode") ?? "ok", ms: Number(url.searchParams.get("ms") ?? 3000) };
    return send(res, 200, replyMode);
  }
  if (url.pathname === "/__moderate" && req.method === "POST") {
    const state = url.searchParams.get("state");
    if (state !== "APPROVED" && state !== "REJECTED") return send(res, 400, { error: "state is APPROVED or REJECTED" });
    const after = Number(url.searchParams.get("after") ?? 0);
    const go = () => moderate(state, url.searchParams.get("violation"));
    if (after > 0) setTimeout(go, after);
    else go();
    return send(res, 200, { state, after });
  }
  if (url.pathname === "/__review" && req.method === "POST") {
    const r = reviewControl(url.searchParams);
    return r ? send(res, 200, r) : send(res, 404, { error: "no such review" });
  }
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
    return send(res, 200, visiblePage(token ? 1 : 0));
  }
  const one = url.pathname.match(/^\/v4\/accounts\/\d+\/locations\/\d+\/reviews\/([\w-]+)(\/reply)?$/);
  if (one && req.method === "GET" && !one[2]) {
    const r = findReview(one[1]);
    return r && !removed.has(one[1]) ? send(res, 200, r) : send(res, 404, ERRORS["404"]);
  }
  if (one && req.method === "PUT" && one[2]) return putReply(req, res, one[1]);
  if (req.method === "GET" && /^\/info\/v1\/locations\/\d+$/.test(url.pathname)) return send(res, 200, fixture("location.json"));
  if (req.method === "GET" && /^\/performance\/v1\/locations\/\d+:fetchMultiDailyMetricsTimeSeries$/.test(url.pathname)) {
    const [status, body] = metrics(url.searchParams);
    return send(res, status, body);
  }
  send(res, 404, ERRORS["404"]);
}).listen(port, "127.0.0.1", () => console.log(`mock Google Business Profile on http://127.0.0.1:${server.address().port}`));
