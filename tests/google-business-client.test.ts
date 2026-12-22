import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUSINESS_METRICS, BusinessStop, classify, fetchDailyMetrics, fetchReviewPage, metricsUrl, parseDailyMetrics, parseReviewPage, reviewsUrl } from "@/server/data/google-business";
import { RETRY_WAITS_MS } from "@/server/data/google-call";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";

const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, "fixtures", "google-business", name), "utf8"));
const LOC = "accounts/1/locations/2";

beforeEach(() => {
  RETRY_WAITS_MS.splice(0, RETRY_WAITS_MS.length, 0, 0);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("URLs", () => {
  it("reviews: the v4 location path, 50 a page, newest change first, the page token encoded", () => {
    expect(reviewsUrl(LOC)).toBe("https://mybusiness.googleapis.com/v4/accounts/1/locations/2/reviews?pageSize=50&orderBy=updateTime%20desc");
    expect(reviewsUrl(LOC, "a+b/c=")).toBe("https://mybusiness.googleapis.com/v4/accounts/1/locations/2/reviews?pageSize=50&orderBy=updateTime%20desc&pageToken=a%2Bb%2Fc%3D");
    expect(() => reviewsUrl("accounts/1/locations/2/../../x")).toThrow();
    expect(() => reviewsUrl(LOC, "bad token")).toThrow();
  });

  it("metrics: Performance's locations/<id>, the 7 series and both days", () => {
    const url = new URL(metricsUrl(LOC, "2026-11-24", "2026-12-21"));
    expect(url.origin + url.pathname).toBe("https://businessprofileperformance.googleapis.com/v1/locations/2:fetchMultiDailyMetricsTimeSeries");
    expect(url.searchParams.getAll("dailyMetrics")).toEqual([...BUSINESS_METRICS]);
    expect(BUSINESS_METRICS).toHaveLength(7);
    expect(Object.fromEntries([...url.searchParams].filter(([k]) => k.startsWith("dailyRange")))).toEqual({
      "dailyRange.start_date.year": "2026", "dailyRange.start_date.month": "11", "dailyRange.start_date.day": "24",
      "dailyRange.end_date.year": "2026", "dailyRange.end_date.month": "12", "dailyRange.end_date.day": "21",
    });
    expect(() => metricsUrl(LOC, "2026-1-1", "2026-12-21")).toThrow();
  });

  it("the mock base moves all three hosts", () => {
    vi.stubEnv("GOOGLE_BUSINESS_API_BASE", "http://127.0.0.1:4520");
    expect(reviewsUrl(LOC)).toMatch(/^http:\/\/127\.0\.0\.1:4520\/v4\/accounts\/1\/locations\/2\/reviews\?/);
    expect(metricsUrl(LOC, "2026-12-01", "2026-12-01")).toMatch(/^http:\/\/127\.0\.0\.1:4520\/performance\/v1\/locations\/2:fetch/);
  });
});

describe("parsers", () => {
  it("a reviews page keeps ids, stars, times and the reply's flag and state: no name, no text, no reply text", () => {
    const page = parseReviewPage(fixture("reviews-page-1.json"));
    expect(page.nextPageToken).toBe("page-2");
    expect(page.reviews.map((r) => [r.reviewId, r.rating, r.replied, r.replyState])).toEqual([
      ["r-five", 5, true, "APPROVED"], ["r-one", 1, false, null], ["r-rejected", 2, false, "REJECTED"],
    ]);
    expect(page.reviews[0].updateTime.toISOString()).toBe("2026-12-21T09:00:00.000Z");
    const text = JSON.stringify(page);
    for (const s of ["Marie", "Superbe", "Late delivery", "Merci", "Call us", "Paul"]) expect(text).not.toContain(s);
    expect(Object.keys(page.reviews[0]).sort()).toEqual(["createTime", "rating", "replied", "replyState", "replyUpdateTime", "reviewId", "updateTime"]);
  });

  it("the last page has no token; a review with an unreadable id or time is left out and counted", () => {
    expect(parseReviewPage(fixture("reviews-page-2.json")).nextPageToken).toBeNull();
    const odd = parseReviewPage({ reviews: [{ reviewId: "a b", createTime: "2026-12-01T00:00:00Z" }, { reviewId: "ok", createTime: "nope" }, { reviewId: "fine", createTime: "2026-12-01T00:00:00Z" }] });
    expect(odd.reviews.map((r) => [r.reviewId, r.rating, r.updateTime.toISOString()])).toEqual([["fine", null, "2026-12-01T00:00:00.000Z"]]);
    expect(odd.skipped).toBe(2);
    expect(parseReviewPage(null)).toEqual({ reviews: [], nextPageToken: null, skipped: 0 });
  });

  it("daily numbers: a missing value is 0, a missing date gives no row, oldest first", () => {
    const days = parseDailyMetrics(fixture("metrics.json"));
    expect(days.map((d) => d.day)).toEqual(["2026-12-01", "2026-12-02", "2026-12-04"]);
    expect(days[0].values).toEqual({
      BUSINESS_IMPRESSIONS_DESKTOP_MAPS: 0, BUSINESS_IMPRESSIONS_DESKTOP_SEARCH: 20, BUSINESS_IMPRESSIONS_MOBILE_MAPS: 7, BUSINESS_IMPRESSIONS_MOBILE_SEARCH: 100,
      CALL_CLICKS: 3, BUSINESS_DIRECTION_REQUESTS: 0, WEBSITE_CLICKS: 10,
    });
    expect(days[1].values.CALL_CLICKS).toBe(0);
    expect(parseDailyMetrics({ multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries: [{ dailyMetric: "OTHER", timeSeries: { datedValues: [{ date: { year: 2026, month: 2, day: 30 }, value: "1" }] } }] }] })).toEqual([]);
  });
});

describe("classify and fetch", () => {
  it("each answer's class", () => {
    expect(classify(200, {})).toBeNull();
    expect(classify(401, {})).toBe("auth");
    for (const [status, reason] of [[403, "permission"], [404, "permission"], [429, "rate_limited"], [400, "failed"]] as const) {
      const r = classify(status, fixture("errors.json")[String(status)]);
      expect(r).toBeInstanceOf(BusinessStop);
      expect((r as BusinessStop).reason).toBe(reason);
    }
    expect(classify(500, {})).toBe("retry");
    expect(classify(0, null)).toBe("retry");
  });

  const access = (renew: () => Promise<string> = async () => "t2") => ({ current: async () => "t1", renew });
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  it("a 401 is renewed once and asked again; a second 401 is failed; a refused renew is reconnect", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(answer(401, {})).mockResolvedValueOnce(answer(200, fixture("reviews-page-2.json")));
    vi.stubGlobal("fetch", fetch);
    expect((await fetchReviewPage(access(), LOC, null)).reviews).toHaveLength(2);
    expect(fetch.mock.calls[1][1].headers.authorization).toBe("Bearer t2");

    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => answer(401, {})));
    await expect(fetchReviewPage(access(), LOC, null)).rejects.toMatchObject({ reason: "failed", code: "unauthenticated_after_renew" });

    await expect(fetchReviewPage(access(async () => { throw new ReconnectNeeded("x"); }), LOC, null)).rejects.toMatchObject({ reason: "reconnect" });
  });

  it("5xx and network errors are retried, then failed; 403, 404, 429 and 400 stop at once", async () => {
    const down = vi.fn().mockImplementation(async () => answer(503, {}));
    vi.stubGlobal("fetch", down);
    await expect(fetchDailyMetrics(access(), LOC, "2026-12-01", "2026-12-02")).rejects.toMatchObject({ reason: "failed" });
    expect(down).toHaveBeenCalledTimes(3);
    for (const [status, reason] of [[403, "permission"], [404, "permission"], [429, "rate_limited"], [400, "failed"]] as const) {
      const once = vi.fn().mockImplementation(async () => answer(status, fixture("errors.json")[String(status)]));
      vi.stubGlobal("fetch", once);
      await expect(fetchReviewPage(access(), LOC, null)).rejects.toMatchObject({ reason });
      expect(once).toHaveBeenCalledTimes(1);
    }
  });

  it("logs hold our reason, the status and Google's status word: no URL, token, name or text", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => answer(403, { error: { status: "PERMISSION_DENIED", message: "Marie's location secret" } })));
    await fetchReviewPage(access(), LOC, "tok123").catch(() => {});
    const text = JSON.stringify(log.mock.calls);
    expect(text).toContain("PERMISSION_DENIED");
    for (const s of ["Marie", "secret", "tok123", "locations/2", "t1", "googleapis"]) expect(text).not.toContain(s);
  });
});
