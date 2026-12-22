import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ ws: "", perms: new Set<string>() }));
vi.mock("@/server/api/brand-route", () => ({
  authorizeBrandRoute: vi.fn(async () => ({ userId: "u1", workspaceId: auth.ws, brandId: "gr-a", perms: auth.perms, clientReviewer: false })),
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { prisma } from "@/server/db/prisma";
import { authorizeBrandRoute } from "@/server/api/brand-route";
import { encryptCredentials } from "@/server/crypto/credentials";
import { BUSINESS_METRICS } from "@/server/data/google-business";
import { businessSummary, EARLIEST_DAYS } from "@/server/data/google-business-read";
import { BUSINESS_DAYS_SOURCE } from "@/server/data/google-business-source";
import { addDays, zoneToday } from "@/server/data/sources";
import { GET as summary } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/google/business/summary/route";
import { GET as reviews } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/google/reviews/route";
import { PUT as reply } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/google/reviews/[reviewId]/reply/route";
import type { BusinessSummaryDto } from "@/shared";

/**
 * The Business Profile tab and the reviews list against Postgres, with Google stubbed at fetch: stored days for the
 * last 28 days and live ones before, the clamp, the 10-minute cache of raw rows, the review counts by local day, and
 * the list's later pages.
 */
const B = "gr-a";
const LOC = "accounts/1/locations/2";
const DAY = 86_400_000;
const params = Promise.resolve({ workspaceId: "w", brandId: "b" });
const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, "..", "fixtures", "google-business", name), "utf8"));
const values = (n: number) => Object.fromEntries(BUSINESS_METRICS.map((m) => [m, n]));
type Asked = { url: URL; method: string };
let asked: Asked[] = [];
let failWith: number | null = null;

/** Google: Performance gives 1 of each series for every asked day but the 10th of a month (a gap). */
function fakeGoogle(input: string | URL | Request, init?: RequestInit) {
  const url = new URL(String(input));
  asked.push({ url, method: init?.method ?? "GET" });
  const json = (status: number, body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  if (failWith) return json(failWith, fixture("errors.json")[String(failWith)] ?? {});
  if (url.pathname.endsWith(":fetchMultiDailyMetricsTimeSeries")) {
    const q = url.searchParams;
    const d = (p: string) => Date.UTC(Number(q.get(`dailyRange.${p}.year`)), Number(q.get(`dailyRange.${p}.month`)) - 1, Number(q.get(`dailyRange.${p}.day`)));
    const datedValues: { date: { year: number; month: number; day: number }; value: string }[] = [];
    for (let t = d("start_date"); t <= d("end_date"); t += DAY) {
      const day = new Date(t);
      if (day.getUTCDate() === 10) continue;
      datedValues.push({ date: { year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate() }, value: "1" });
    }
    return json(200, { multiDailyMetricTimeSeries: [{ dailyMetricTimeSeries: BUSINESS_METRICS.map((m) => ({ dailyMetric: m, timeSeries: { datedValues } })) }] });
  }
  if (url.pathname.endsWith("/reply")) return json(200, { comment: JSON.parse(String(init?.body)).comment, updateTime: "2026-12-22T10:00:00Z", reviewReplyState: "PENDING" });
  if (url.pathname.endsWith("/reviews")) return json(200, url.searchParams.get("pageToken") ? fixture("reviews-page-2.json") : fixture("reviews-page-1.json"));
  if (url.pathname.includes("/locations/")) return json(200, fixture("location.json"));
  return json(404, {});
}
const performanceCalls = () => asked.filter((a) => a.url.pathname.endsWith(":fetchMultiDailyMetricsTimeSeries"));
const range = (url: URL) => {
  const q = url.searchParams;
  const day = (p: string) => `${q.get(`dailyRange.${p}.year`)}-${q.get(`dailyRange.${p}.month`)!.padStart(2, "0")}-${q.get(`dailyRange.${p}.day`)!.padStart(2, "0")}`;
  return [day("start_date"), day("end_date")];
};
const get = (path: string) => new Request(`http://x/api/${path}`);

beforeAll(async () => {
  auth.ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-google-business-read" } })).id;
  await prisma.brand.create({ data: { id: B, workspaceId: auth.ws, slug: B, displayName: "A" } });
  await prisma.brandProfile.create({ data: { brandId: B, workspaceId: auth.ws, timeZone: "UTC" } });
  await prisma.integrationConnection.create({
    data: { workspaceId: auth.ws, brandId: B, provider: "GOOGLE_BUSINESS", externalAccountId: LOC, displayName: "Bois Paris", scopes: [],
      encryptedCredentials: encryptCredentials({ accessToken: "ya29.test", refreshToken: "rt" }), credentialKeyVersion: 1, connectedByUserId: "u1", tokenExpiresAt: new Date(Date.now() + 365 * DAY) },
  });
});
beforeEach(async () => {
  asked = [];
  failWith = null;
  auth.perms = new Set(["analytics.read", "inbox.read", "publish.execute"]);
  vi.stubEnv("GOOGLE_BUSINESS_SYNC_ENABLED", "true");
  vi.stubGlobal("fetch", vi.fn(fakeGoogle));
  vi.spyOn(console, "error").mockImplementation(() => {});
  await prisma.transientEntry.deleteMany({});
  await prisma.rateLimitBucket.deleteMany({});
  await prisma.analyticsDay.deleteMany({});
  await prisma.googleReview.deleteMany({});
  await prisma.dataSource.deleteMany({});
  await prisma.brandProfile.update({ where: { brandId: B }, data: { timeZone: "UTC" } });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("summary", () => {
  const today = () => zoneToday("UTC");
  const open = async (from: string, to: string) => {
    const res = await summary(get(`google/business/summary?from=${from}&to=${to}`), { params });
    return { res, body: (await res.json()) as Extract<BusinessSummaryDto, { hasLocation: true }> };
  };

  it("404 while the switch is off; analytics.read is the key; a malformed range is 422", async () => {
    vi.stubEnv("GOOGLE_BUSINESS_SYNC_ENABLED", "");
    expect((await summary(get("google/business/summary?from=2026-12-01&to=2026-12-02"), { params })).status).toBe(404);
    expect(vi.mocked(authorizeBrandRoute).mock.calls.at(-1)![2]).toBe("analytics.read");
    vi.stubEnv("GOOGLE_BUSINESS_SYNC_ENABLED", "true");
    expect((await summary(get("google/business/summary?from=2026-12-02&to=2026-12-01"), { params })).status).toBe(422);
    expect(asked).toEqual([]);
  });

  it("no stored days yet: one live call for the period and the one before; sums equal the days; a missing day is a gap; no-store", async () => {
    const t = today();
    const { res, body } = await open(addDays(t, -14), addDays(t, -1));
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(performanceCalls().map((a) => range(a.url))).toEqual([[addDays(t, -28), addDays(t, -1)]]);
    expect(body.range).toEqual({ from: addDays(t, -14), to: addDays(t, -1) });
    const gaps = Array.from({ length: 14 }, (_, i) => addDays(t, -14 + i)).filter((d) => d.endsWith("-10")).length;
    expect(body.days).toHaveLength(14 - gaps);
    expect(body.totals).toEqual({ calls: 14 - gaps, directions: 14 - gaps, websiteClicks: 14 - gaps, searchViews: 2 * (14 - gaps), mapsViews: 2 * (14 - gaps) });
    expect(body).not.toHaveProperty("locationName");
    expect(body.newReviews).toEqual({ days: [], total: 0, zone: "UTC", copySyncedAt: null });
  });

  it("stored days answer the last 28; only older days are read live; the cache holds raw rows, no totals, and serves a second open", async () => {
    const t = today();
    for (let i = 1; i <= 28; i++) {
      await prisma.analyticsDay.create({ data: { workspaceId: auth.ws, brandId: B, source: BUSINESS_DAYS_SOURCE, accountId: LOC, day: new Date(`${addDays(t, -i)}T00:00:00Z`), readAt: new Date(), data: values(5) } });
    }
    const { body } = await open(addDays(t, -40), addDays(t, -1));
    expect(performanceCalls().map((a) => range(a.url))).toEqual([[addDays(t, -80), addDays(t, -29)]]);
    expect(body.days.filter((d) => d.day >= addDays(t, -28)).every((d) => d.calls === 5)).toBe(true);
    expect(body.days.filter((d) => d.day < addDays(t, -28)).every((d) => d.calls === 1)).toBe(true);
    const cached = await prisma.transientEntry.findMany({ where: { key: { startsWith: "read:google-business-metrics:" } } });
    expect(cached).toHaveLength(1);
    const text = JSON.stringify(cached[0].value);
    expect(text).toContain("CALL_CLICKS");
    for (const k of ["totals", "calls", "searchViews"]) expect(text).not.toContain(k);
    await open(addDays(t, -40), addDays(t, -1));
    expect(performanceCalls()).toHaveLength(1);
  });

  it("a range past what Google keeps and past yesterday is clamped, not refused: one call from earliest, previous not covered", async () => {
    const t = today();
    const { res, body } = await open(addDays(t, -EARLIEST_DAYS - 100), addDays(t, 5));
    expect(res.status).toBe(200);
    expect(body.range).toEqual({ from: addDays(t, -EARLIEST_DAYS), to: addDays(t, -1) });
    expect(body.earliest).toBe(addDays(t, -EARLIEST_DAYS));
    expect(performanceCalls().map((a) => range(a.url))).toEqual([[addDays(t, -EARLIEST_DAYS), addDays(t, -1)]]);
    expect(body.previousCovered).toBe(false);
  });

  it("the location's name only with integrations.manage; Google busy is 503 with a fixed text", async () => {
    auth.perms = new Set(["analytics.read", "integrations.manage"]);
    const t = today();
    expect((await open(addDays(t, -3), addDays(t, -1))).body.locationName).toBe("Bois Paris");
    await prisma.transientEntry.deleteMany({});
    failWith = 429;
    const res = await summary(get(`google/business/summary?from=${addDays(t, -9)}&to=${addDays(t, -1)}`), { params });
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain("Quota");
  });

  it("new reviews land on the brand's local day (Paris and New York, near midnight); counts only", async () => {
    for (const [zone, now, created, day] of [
      ["Europe/Paris", "2026-12-22T10:00:00Z", "2026-12-20T23:30:00Z", "2026-12-21"], // 00:30 in Paris
      ["Europe/Paris", "2026-12-22T10:00:00Z", "2026-12-20T22:30:00Z", "2026-12-20"], // 23:30 in Paris
      ["America/New_York", "2026-12-22T10:00:00Z", "2026-12-21T04:30:00Z", "2026-12-20"], // 23:30 in New York
      ["America/New_York", "2026-12-22T10:00:00Z", "2026-12-21T05:30:00Z", "2026-12-21"], // 00:30 in New York
    ] as const) {
      await prisma.googleReview.deleteMany({});
      await prisma.brandProfile.update({ where: { brandId: B }, data: { timeZone: zone } });
      await prisma.googleReview.create({ data: { workspaceId: auth.ws, brandId: B, locationId: LOC, reviewId: "r", rating: 1, createTime: new Date(created), updateTime: new Date(created) } });
      const body = (await businessSummary({ workspaceId: auth.ws, brandId: B }, { from: "2026-12-01", to: "2026-12-21" }, { manage: false }, new Date(now))) as Extract<BusinessSummaryDto, { hasLocation: true }>;
      expect([zone, body.newReviews.days]).toEqual([zone, [{ day, count: 1 }]]);
      expect(Object.keys(body.newReviews.days[0])).toEqual(["day", "count"]);
    }
  });

  it("no connection: no location", async () => {
    await prisma.integrationConnection.updateMany({ data: { status: "ERROR" } });
    expect((await open("2026-12-01", "2026-12-02")).body).toEqual({ hasLocation: false });
    await prisma.integrationConnection.updateMany({ data: { status: "ACTIVE" } });
  });
});

describe("reviews list and reply", () => {
  it("switch off: today's answer, no nextCursor, the cursor ignored", async () => {
    vi.stubEnv("GOOGLE_BUSINESS_SYNC_ENABLED", "");
    const res = await reviews(get("google/reviews?cursor=page-2"), { params });
    const body = await res.json();
    expect(body).not.toHaveProperty("nextCursor");
    expect(body.reviewUrl).toBe("https://g.page/r/test/review");
    expect(body.reviews.map((r: { id: string }) => r.id)).toEqual(["r-five", "r-one", "r-rejected"]);
    expect(asked.every((a) => !a.url.searchParams.has("pageToken"))).toBe(true);
  });

  it("page 1 carries nextCursor; a cursor goes to Google encoded, with no location call and no reviewUrl; no-store", async () => {
    const one = await (await reviews(get("google/reviews"), { params })).json();
    expect(one.nextCursor).toBe("page-2");
    asked = [];
    const res = await reviews(get("google/reviews?cursor=page-2"), { params });
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const two = await res.json();
    expect(two).toMatchObject({ nextCursor: null });
    expect(two).not.toHaveProperty("reviewUrl");
    expect(asked.map((a) => [a.url.pathname, a.url.searchParams.get("pageToken")])).toEqual([[`/v4/${LOC}/reviews`, "page-2"]]);
  });

  it("a cursor over 1,000 characters is 400; a cursor page Google refuses is 409 reload; page 1 keeps its 502", async () => {
    expect((await reviews(get(`google/reviews?cursor=${"a".repeat(1001)}`), { params })).status).toBe(400);
    failWith = 400;
    expect((await reviews(get("google/reviews?cursor=other"), { params })).status).toBe(409);
    expect((await reviews(get("google/reviews"), { params })).status).toBe(502);
  });

  it("a reply over 4,096 bytes is a 422 validation problem and never sent", async () => {
    const res = await reply(new Request("http://x", { method: "PUT", body: JSON.stringify({ comment: "é".repeat(2049) }) }), { params: Promise.resolve({ workspaceId: "w", brandId: "b", reviewId: "r-one" }) });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ type: "https://api.brandpilot/errors/validation", detail: "This reply is too long for Google. Shorten it and try again." });
    expect(asked).toEqual([]);
  });

  it("page 1 carries the profile card and totals; replies carry Google's state and its reason only when rejected", async () => {
    const one = await (await reviews(get("google/reviews"), { params })).json();
    expect(one).toMatchObject({ average: 4.3, total: 4, name: "Bois Test", address: "12 rue X, 75011 Paris", verified: true, reviewUrl: "https://g.page/r/test/review" });
    const replies = Object.fromEntries(one.reviews.map((r: { id: string; reply: unknown }) => [r.id, r.reply]));
    expect(replies["r-five"]).toEqual({ comment: "Merci Marie !", updatedAt: "2026-12-21T09:00:00Z", state: "APPROVED", policyViolation: null });
    expect(replies["r-rejected"]).toMatchObject({ state: "REJECTED", policyViolation: "ADVERTISING_AND_SOLICITATION" });
    expect(replies["r-one"]).toBeNull();
  });

  it("a later page has no totals or profile details, and is read from Google each time (not cached)", async () => {
    const read = async () => (await reviews(get("google/reviews?cursor=page-2"), { params })).json();
    const two = await read();
    for (const k of ["average", "total", "reviewUrl", "name", "address", "verified"]) expect(two).not.toHaveProperty(k);
    expect(two.reviews[0].reply).toMatchObject({ state: "PENDING", policyViolation: null });
    await read();
    expect(asked.filter((a) => a.url.searchParams.get("pageToken") === "page-2")).toHaveLength(2);
    expect(await prisma.transientEntry.count({ where: { key: { startsWith: `read:google-reviews:${B}:` } } })).toBe(0);
  });

  it("a reply answers with Google's state and drops the cached page 1", async () => {
    await reviews(get("google/reviews"), { params });
    expect(await prisma.transientEntry.count({ where: { key: `read:google-reviews:${B}` } })).toBe(1);
    const res = await reply(new Request("http://x", { method: "PUT", body: JSON.stringify({ comment: "Thanks" }) }), { params: Promise.resolve({ workspaceId: "w", brandId: "b", reviewId: "r-one" }) });
    expect(await res.json()).toEqual({ reply: { comment: "Thanks", updatedAt: "2026-12-22T10:00:00Z", state: "PENDING", policyViolation: null } });
    expect(await prisma.transientEntry.count({ where: { key: `read:google-reviews:${B}` } })).toBe(0);
  });
});
