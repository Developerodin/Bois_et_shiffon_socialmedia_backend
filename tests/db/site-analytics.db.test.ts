import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ perms: new Set<string>(), brandId: "sa-a", userId: "u1", ws: "" }));
vi.mock("@/server/api/brand-route", async () => {
  const { AccessDeniedError } = await import("@/server/auth/errors");
  return {
    authorizeBrandRoute: vi.fn(async (_r: Request, _p: unknown, key: string) => {
      if (!auth.perms.has(key)) throw new AccessDeniedError(`Missing permission ${key}`);
      return { userId: auth.userId, workspaceId: auth.ws, brandId: auth.brandId, perms: auth.perms, clientReviewer: false };
    }),
  };
});

import type { IntegrationConnection } from "@prisma/client";
import { encryptCredentials } from "@/server/crypto/credentials";
import { ANALYTICS_SCOPE } from "@/server/data/google-analytics";
import { addDays, zoneToday } from "@/server/data/sources";
import { prisma } from "@/server/db/prisma";
import { googleLandings } from "@/server/services/site-analytics";
import { GET, PUT } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/google/analytics/route";
import { GET as properties } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/google/analytics/properties/route";

/** Choosing a Google Analytics property and reading its report through the routes, Google a stub. */
const params = Promise.resolve({ workspaceId: "w", brandId: "b" });
let conn: IntegrationConnection;
let other: IntegrationConnection;
let reports: number;
/** The small report of the property's first day: how often it was asked, its answer (null: Google fails) and zone. */
let starts: number;
let start: { firstDay: string; timeZone: string } | null;
/** The zone the report itself names. */
let zone: string;
const read = (range = "from=2026-12-01&to=2026-12-02") => GET(new Request(`http://x/google/analytics?${range}`), { params });
const put = (connectionId: string, propertyId: string) => PUT(new Request("http://x/google/analytics", { method: "PUT", body: JSON.stringify({ connectionId, propertyId }) }), { params });

beforeAll(async () => {
  auth.ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-site-analytics" } })).id;
  const add = async (id: string) => {
    await prisma.brand.create({ data: { id, workspaceId: auth.ws, slug: id, displayName: id } });
    return prisma.integrationConnection.create({ data: {
      workspaceId: auth.ws, brandId: id, provider: "GOOGLE", externalAccountId: `sub-${id}`, displayName: "x@shop.test", scopes: [ANALYTICS_SCOPE], connectedByUserId: "u1",
      encryptedCredentials: encryptCredentials({ accessToken: "ya29.test", refreshToken: "rt" }), credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 365 * 86_400_000),
    } });
  };
  conn = await add("sa-a");
  other = await add("sa-b");
});
beforeEach(async () => {
  Object.assign(auth, { perms: new Set(["analytics.read", "crm.read", "integrations.manage"]), brandId: "sa-a" });
  await prisma.transientEntry.deleteMany();
  await prisma.rateLimitBucket.deleteMany();
  await prisma.integrationConnection.updateMany({ data: { status: "ACTIVE" } });
  reports = 0;
  starts = 0;
  zone = "Europe/Paris";
  start = { firstDay: "20250327", timeZone: "Europe/Paris" };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes("accountSummaries")) return Response.json({ accountSummaries: [{ displayName: "Shop", propertySummaries: [{ property: "properties/1", displayName: "Site" }] }] });
    if (url.endsWith(":runReport")) {
      starts++;
      return start ? Response.json({ rows: [{ dimensionValues: [{ value: start.firstDay }], metricValues: [{ value: "3" }] }], metadata: { timeZone: start.timeZone } }) : new Response("{}", { status: 500 });
    }
    reports++;
    const metricValues = [10, 8, 12, 0.5, 2, 99.5].map((v) => ({ value: String(v) }));
    return Response.json({ reports: Array.from({ length: JSON.parse(String(init!.body)).requests.length }, () => ({ rows: [{ dimensionValues: [{ value: "/1/orders/abc123" }], metricValues }], metadata: { currencyCode: "EUR", timeZone: zone } })) });
  }));
});
afterEach(() => vi.unstubAllGlobals());

it("nothing is read until a property is chosen; then the report comes once and is kept", async () => {
  expect(await (await read()).json()).toEqual({ property: null, report: null });
  expect(reports).toBe(0);
  const list = await (await properties(new Request(`http://x/p?connectionId=${conn.id}`), { params })).json();
  expect(list).toEqual({ properties: [{ id: "properties/1", name: "Site", account: "Shop" }], chosen: null, chosenName: null });
  expect((await put(conn.id, "properties/1")).status).toBe(200);
  const body = await (await read()).json();
  expect(body).toMatchObject({ property: { name: "Site" }, report: { totals: { sessions: 12, revenue: 99.5 } } });
  await read();
  expect(reports).toBe(2); // the two batches of one read
  expect(JSON.stringify(body)).not.toContain("ya29");
});

it("sales figures go only to people with crm.read, also from the kept report", async () => {
  await put(conn.id, "properties/1");
  await read();
  expect((await (await read()).json()).report.pages[0].name).toBe("/1/orders/abc123");
  auth.perms = new Set(["analytics.read"]);
  const { property, report } = await (await read()).json();
  expect(property).toEqual({ name: null }); // the name is for people who manage connections
  expect(report.pages[0].name).toBe("/1/orders/…");
  expect(report).toMatchObject({ totals: { sessions: 12, purchases: null, revenue: null }, steps: null });
  expect(JSON.stringify(report)).not.toContain("99.5");
});

it("a property outside the login, another brand's login and a missing permission are refused", async () => {
  expect((await put(conn.id, "properties/2")).status).toBe(400);
  expect((await put(conn.id, "properties/1/../2")).status).toBe(422);
  expect((await put(other.id, "properties/1")).status).toBe(404);
  auth.perms.delete("integrations.manage");
  expect((await put(conn.id, "properties/1")).status).toBe(403);
  auth.perms.clear();
  expect((await read()).status).toBe(403);
});

it("another brand doesn't see the choice, and a disconnected login asks to reconnect", async () => {
  await put(conn.id, "properties/1");
  auth.brandId = "sa-b";
  expect((await (await read()).json()).property).toBeNull();
  auth.brandId = "sa-a";
  await prisma.integrationConnection.update({ where: { id: conn.id }, data: { status: "REVOKED" } });
  const gone = await read();
  expect(gone.status).toBe(409);
  expect((await gone.json()).detail).toContain("Reconnect");
});

it("the same property can be taken over by another login, and who chose is recorded", async () => {
  await put(conn.id, "properties/1");
  const second = await prisma.integrationConnection.create({ data: { ...conn, id: undefined, externalAccountId: "sub-second" } as never });
  const chosen = async (id: string) => {
    const d = await (await properties(new Request(`http://x/p?connectionId=${id}`), { params })).json();
    return [d.chosen, d.chosenName];
  };
  // The brand's choice, whichever login it is read through, while that login works.
  expect([await chosen(conn.id), await chosen(second.id)]).toEqual([["properties/1", "Site"], ["properties/1", "Site"]]);
  for (const status of ["ERROR", "REVOKED"] as const) {
    await prisma.integrationConnection.update({ where: { id: conn.id }, data: { status } });
    expect(await chosen(second.id)).toEqual([null, null]);
  }
  expect((await put(second.id, "properties/1")).status).toBe(200);
  expect((await read()).status).toBe(200);
  expect(await prisma.auditEvent.count({ where: { brandId: "sa-a", action: "analytics.property.chosen", entityId: second.id } })).toBe(1);
  await prisma.integrationConnection.delete({ where: { id: second.id } });
});

it("says the property's first day, asked once for every range; the page keeps its figures when that read fails", async () => {
  await put(conn.id, "properties/1");
  expect((await (await read()).json()).report).toMatchObject({ firstDay: "2025-03-27", totals: { sessions: 12 } });
  await read("from=2026-11-01&to=2026-11-30");
  expect([starts, reports]).toEqual([1, 4]);
  await prisma.transientEntry.deleteMany({ where: { key: { startsWith: "read:" } } });
  vi.spyOn(console, "error").mockImplementation(() => {});
  start = null;
  for (let i = 0; i < 2; i++) expect((await (await read()).json()).report).toMatchObject({ firstDay: null, range: { to: "2026-12-02" }, totals: { sessions: 12 } });
  expect(starts).toBe(2); // the failure is kept 15 minutes, so it isn't asked again on every view
});

it("a property west of the brand: its unfinished day is left out, and the period before is as long", async () => {
  start = { firstDay: "20250327", timeZone: "Pacific/Pago_Pago" };
  const today = zoneToday("Pacific/Pago_Pago");
  await put(conn.id, "properties/1");
  expect((await (await read(`from=${addDays(today, -6)}&to=${today}`)).json()).report).toMatchObject({
    range: { from: addDays(today, -6), to: addDays(today, -1) }, previousRange: { from: addDays(today, -12), to: addDays(today, -7) },
  });
  // The revenue of Google's landing pages ends on the same day.
  expect((await googleLandings({ workspaceId: auth.ws, brandId: auth.brandId, userId: "u1" }, { from: addDays(today, -6), to: today }))!.range).toEqual({ from: addDays(today, -6), to: addDays(today, -1) });
  // Only the unfinished day asked for: there is nothing else to show.
  expect((await (await read(`from=${today}&to=${today}`)).json()).report.range).toEqual({ from: today, to: today });
});

it("a bad range is 422", async () => {
  expect((await read("from=2026-12-03&to=2026-12-01")).status).toBe(422);
});

it("asks with this brand's Meta campaign names, and counts the shop's web orders on the property's days", async () => {
  await put(conn.id, "properties/1");
  const scope = { workspaceId: auth.ws, brandId: "sa-a" };
  const ad = { ...scope, accountId: "act_1", day: new Date("2026-12-01"), currency: "EUR", spend: 1, impressions: 1, clicks: 1, purchases: 0, purchaseValue: 0 };
  await prisma.adDay.createMany({ data: [
    { ...ad, platform: "META", campaignId: "1", campaignName: "BOF | 6 Oct" }, { ...ad, platform: "GOOGLE", campaignId: "2", campaignName: "Google one" },
    { ...ad, brandId: "sa-b", platform: "META", campaignId: "3", campaignName: "Other brand" },
  ] });
  expect((await (await read()).json()).report.webOrders).toBeNull(); // no shop: not a 0
  const sent = JSON.stringify(vi.mocked(fetch).mock.calls.map((c) => c[1]?.body));
  expect(sent).toContain("BOF | 6 Oct");
  expect(sent).not.toMatch(/Google one|Other brand/);

  await prisma.dataSource.create({ data: { ...scope, kind: "SHOPIFY_ORDERS", connectionId: conn.id, externalId: "shop", status: "ACTIVE", settings: { ordersFrom: "2026-11-01T00:00:00Z", ordersTo: "2026-12-20T00:00:00Z" } } as never });
  const order = (n: number, processedAt: string, over = {}) => ({
    ...scope, connectionId: conn.id, shopifyId: `gid://shopify/Order/${n}`, name: `#${n}`, processedAt: new Date(processedAt), test: false, currency: "EUR", netSales: 10, discounts: 0,
    shipping: 0, taxes: 0, taxesIncluded: false, total: 10, refunded: 0, sourceName: "web", shopifyUpdatedAt: new Date(processedAt), ...over,
  });
  await prisma.shopOrder.createMany({ data: [
    order(1, "2026-11-30T23:30:00Z"), // 1 December in Paris
    order(2, "2026-12-02T22:30:00Z"), order(7, "2026-11-30T23:45:00Z"),
    order(3, "2026-12-02T23:30:00Z"), // 3 December in Paris
    order(4, "2026-12-01T12:00:00Z", { sourceName: "Veepee" }),
    order(5, "2026-12-01T12:00:00Z", { test: true }),
    order(6, "2026-12-01T12:00:00Z", { cancelledAt: new Date("2026-12-01T13:00:00Z") }),
  ] });
  // Paris days hold orders 1, 2 and 7; UTC days would hold 2 and 3.
  expect((await (await read()).json()).report.webOrders).toBe(3);

  // Read only up to a time inside the last day, in the property's zone: the count would be too low, so there is none.
  const readTo = (ordersTo: string) => prisma.dataSource.updateMany({ where: scope, data: { settings: { ordersFrom: "2026-11-01T00:00:00Z", ordersTo } } });
  await readTo("2026-12-02T12:00:00Z");
  expect((await (await read()).json()).report.webOrders).toBeNull();
  await prisma.transientEntry.deleteMany({ where: { key: { startsWith: "read:" } } });
  start = { firstDay: "20250327", timeZone: "America/Los_Angeles" };
  zone = "America/Los_Angeles";
  await readTo("2026-12-03T01:00:00Z"); // the 3rd for the brand, still the 2nd for the property
  expect((await (await read()).json()).report.webOrders).toBeNull();
  await readTo("2026-12-20T00:00:00Z");
  auth.perms = new Set(["analytics.read"]);
  expect((await (await read()).json()).report.webOrders).toBeNull();
});
