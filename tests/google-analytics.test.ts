// Shapes recorded 2026-12-11, Analytics Data API v1beta / Admin API v1beta (numbers changed)
import { afterEach, describe, expect, it, vi } from "vitest";
import { listProperties, readSiteAnalytics, readSiteStart } from "@/server/data/google-analytics";
import { withoutSales } from "@/server/services/site-analytics";

const TOKEN = "ya29-secret";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const row = (dims: string[], ...m: (string | number)[]) => ({ dimensionValues: dims.map((value) => ({ value })), metricValues: m.map((v) => ({ value: String(v) })) });
const metadata = { currencyCode: "EUR", timeZone: "Europe/Paris" };
const first = { reports: [
  { rows: [row([], 900, 700, 1200, 0.64486, 4, "199.99999999999997")], metadata },
  { metadata },
  { rows: [row(["20261202"], 700, 3, "150.5", 400), row(["20261201"], 500, 1, "49.5", 300)], metadata },
  { rows: [row(["Unassigned"], 800, 1, 50), row(["Organic Search"], 400, 3, 150)], metadata },
] };
const second = { reports: [
  { rows: [row(["/"], 600, 2, 100), row([""], 20, 0, 0)], metadata },
  { rows: [row(["France"], 1100, 4, 200)], metadata },
  { rows: [row(["mobile"], 1000, 2, 90)], metadata },
  { rows: [row(["add_to_cart"], 40), row(["begin_checkout"], 45), row(["view_item"], 500)], metadata },
] };
const range = { from: "2026-12-01", to: "2026-12-03" };
const stub = (...answers: Response[]) => {
  const f = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => answers.shift()!);
  vi.stubGlobal("fetch", f);
  return f;
};
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("readSiteAnalytics", () => {
  it("maps two batches: a period without data is 0, days without a row are 0, a step nobody did is 0", async () => {
    const f = stub(json(200, first), json(200, second));
    const r = await readSiteAnalytics(TOKEN, "properties/1", range, new Date("2026-12-04T08:00:00Z"));
    expect(r).toMatchObject({ currency: "EUR", timeZone: "Europe/Paris", previousRange: { from: "2026-11-28", to: "2026-11-30" } });
    expect(r.totals).toEqual({ users: 900, newUsers: 700, sessions: 1200, engagementRate: 0.64486, purchases: 4, revenue: 200 });
    expect(r.previous).toEqual({ users: 0, newUsers: 0, sessions: 0, engagementRate: null, purchases: 0, revenue: 0 });
    expect(r.days).toEqual([
      { day: "2026-12-01", sessions: 500, engaged: 300, purchases: 1, revenue: 49.5 },
      { day: "2026-12-02", sessions: 700, engaged: 400, purchases: 3, revenue: 150.5 },
      { day: "2026-12-03", sessions: 0, engaged: 0, purchases: 0, revenue: 0 },
    ]);
    expect(r.channels.map((c) => c.name)).toEqual(["Unassigned", "Organic Search"]);
    expect(r.pages[1].name).toBe("(not set)");
    expect(r.steps).toEqual([{ step: "view_item", users: 500 }, { step: "add_to_cart", users: 40 }, { step: "begin_checkout", users: 45 }, { step: "purchase", users: 0 }]);
    expect(f).toHaveBeenCalledTimes(2);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://analyticsdata.googleapis.com/v1beta/properties/1:batchRunReports");
    expect((init!.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    for (const c of f.mock.calls) expect(JSON.parse(String(c[1]!.body)).requests.length).toBeLessThanOrEqual(5);
  });

  it("asks for as many days as the range has, and never for days before Google Analytics began", async () => {
    const f = stub(json(200, first), json(200, second), json(200, first), json(200, second));
    const requests = (call: number) => JSON.parse(String(f.mock.calls[call][1]!.body)).requests;
    expect((await readSiteAnalytics(TOKEN, "properties/1", { from: "2025-03-27", to: "2026-12-20" })).days).toHaveLength(634);
    expect(requests(0)[2]).toMatchObject({ dimensions: [{ name: "date" }], limit: "634" });
    expect(requests(0)[1].dateRanges).toEqual([{ startDate: "2023-07-02", endDate: "2025-03-26" }]);
    await readSiteAnalytics(TOKEN, "properties/1", { from: "2018-01-01", to: "2026-12-20" });
    expect(requests(2)[1].dateRanges).toEqual([{ startDate: "2015-08-14", endDate: "2017-12-31" }]);
  });

  it.each([
    ["the property", undefined, "google-analytics-access"], ["the permission", "ACCESS_TOKEN_SCOPE_INSUFFICIENT", "google-scope-missing"], ["our project", "SERVICE_DISABLED", "ours"],
  ])("a 403 says whether it is %s", async (_what, reason, problem) => {
    const refused = () => json(403, { error: { code: 403, message: "secret text", status: "PERMISSION_DENIED", ...(reason && { details: [{ reason }] }) } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    stub(refused(), refused());
    await expect(readSiteAnalytics(TOKEN, "properties/1", range)).rejects.toMatchObject({ reason: "permission", problem });
    stub(refused());
    // The list of properties is no one property's: its plain refusal names no cause.
    await expect(listProperties(TOKEN)).rejects.toMatchObject({ problem: reason ? problem : undefined });
  });

  it.each([[401, "reconnect"], [403, "permission"], [429, "rate_limited"], [500, "failed"]])("%i is %s, without Google's text", async (status, reason) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    stub(json(status, { error: { message: `secret detail ${TOKEN}` } }), json(status, { error: { message: "secret detail" } }));
    await expect(readSiteAnalytics(TOKEN, "properties/1", range)).rejects.toMatchObject({ reason, message: `Google Analytics ${reason}` });
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret");
  });

  it("a short batch is an error, never a half report", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    stub(json(200, { reports: first.reports.slice(0, 2) }), json(200, second));
    await expect(readSiteAnalytics(TOKEN, "properties/1", range)).rejects.toMatchObject({ reason: "failed" });
  });

  it("refuses anything but a property id before calling Google", async () => {
    const f = stub();
    await expect(readSiteAnalytics(TOKEN, "properties/1/../2", range)).rejects.toThrow("not a Google Analytics property id");
    expect(f).not.toHaveBeenCalled();
  });

  it("without the sales permission no purchase or revenue is left anywhere", async () => {
    stub(json(200, first), json(200, second));
    const r = withoutSales(await readSiteAnalytics(TOKEN, "properties/1", range));
    expect(r.steps).toBeNull();
    const all = [r.totals, r.previous, ...r.days, ...r.channels, ...r.pages, ...r.countries, ...r.devices];
    expect(all.every((x) => x.purchases === null && x.revenue === null)).toBe(true);
    expect(r.totals.sessions).toBe(1200);
  });
});

it("readSiteStart asks for the property's oldest day with a visit; none yet is null", async () => {
  const f = stub(json(200, { rows: [row(["20250327"], 12)], metadata }), json(200, { metadata }));
  expect(await readSiteStart(TOKEN, "properties/1")).toEqual({ firstDay: "2025-03-27", timeZone: "Europe/Paris" });
  expect(f.mock.calls[0][0]).toBe("https://analyticsdata.googleapis.com/v1beta/properties/1:runReport");
  expect(JSON.parse(String(f.mock.calls[0][1]!.body))).toMatchObject({ dateRanges: [{ startDate: "2015-08-14", endDate: "today" }], limit: "1", orderBys: [{ dimension: { dimensionName: "date" } }] });
  expect((await readSiteStart(TOKEN, "properties/1")).firstDay).toBeNull();
});

it("listProperties follows the page token and names the account", async () => {
  const f = stub(
    json(200, { accountSummaries: [{ displayName: "Shop", propertySummaries: [{ property: "properties/1", displayName: "Site" }] }, { displayName: "Empty" }], nextPageToken: "p2" }),
    json(200, { accountSummaries: [{ displayName: "Other", propertySummaries: [{ property: "properties/2" }] }] }),
  );
  expect(await listProperties(TOKEN)).toEqual([{ id: "properties/1", name: "Site", account: "Shop" }, { id: "properties/2", name: "properties/2", account: "Other" }]);
  expect(f.mock.calls[1][0]).toContain("pageToken=p2");
});

describe("automated visits and Meta's ads", () => {
  const requestsOf = (f: ReturnType<typeof stub>) => f.mock.calls.flatMap((c) => JSON.parse(String(c[1]!.body)).requests);
  const SCREEN = '"fieldName":"screenResolution","stringFilter":{"matchType":"EXACT","value":"1600x1600"}';

  it("leaves automated visits out of every report and says how many", async () => {
    const f = stub(json(200, first), json(200, { reports: [...second.reports, { rows: [row([], 231559)], metadata }] }));
    expect((await readSiteAnalytics(TOKEN, "properties/1", range)).leftOut).toBe(231559);
    const all = requestsOf(f).map((r) => JSON.stringify(r.dimensionFilter));
    expect(all).toHaveLength(9);
    expect(all.filter((x) => x.includes('"notExpression"') && x.includes(SCREEN))).toHaveLength(8);
    expect(all[8]).toBe(`{"filter":{${SCREEN}}}`);
  });

  it("none left out is 0; without Google's count it isn't known", async () => {
    stub(json(200, first), json(200, { reports: [...second.reports, { metadata }] }), json(200, first), json(200, second));
    expect((await readSiteAnalytics(TOKEN, "properties/1", range)).leftOut).toBe(0);
    expect((await readSiteAnalytics(TOKEN, "properties/1", range)).leftOut).toBeNull();
  });

  it("moves visits whose link names a Meta campaign to Meta ads, only out of the groups that hide them", async () => {
    const channels = { rows: [row(["Unassigned"], 800, 3, 150.1), row(["Organic Search"], 400, 3, 150), row(["Paid Social"], 50, 1, 20)], metadata };
    const meta = { rows: [row(["Unassigned"], 700, 2, 100.05), row(["Paid Social"], 50, 1, 20), row(["Organic Search"], 5, 1, 9)], metadata };
    const f = stub(json(200, { reports: [...first.reports.slice(0, 3), channels, meta] }), json(200, second));
    const r = await readSiteAnalytics(TOKEN, "properties/1", range, new Date(), ["BOF | 6 Oct"]);
    expect(r.channels).toEqual([
      { name: "Meta ads", sessions: 750, purchases: 3, revenue: 120.05 },
      { name: "Organic Search", sessions: 400, purchases: 3, revenue: 150 },
      { name: "Unassigned", sessions: 100, purchases: 1, revenue: 50.05 },
    ]);
    const asked = requestsOf(f)[4];
    expect(JSON.stringify(asked.dimensionFilter)).toContain('"fieldName":"sessionCampaignName","inListFilter":{"values":["BOF | 6 Oct"]}');
    expect(JSON.parse(String(f.mock.calls[0][1]!.body)).requests).toHaveLength(5);
  });
});
