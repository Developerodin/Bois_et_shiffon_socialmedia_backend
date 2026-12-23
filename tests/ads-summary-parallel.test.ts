import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ authorize: vi.fn() }));
vi.mock("@/server/db/prisma", async () => ({ prisma: (await import("./stubs/stepped-db")).db.prisma }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: m.authorize }));

import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/summary/route";
import { AccessDeniedError } from "@/server/auth/errors";
import { db } from "./stubs/stepped-db";

/** GET ads/summary: which reads wait for which, and what `ratio=0` leaves out. */
const at = (d: string) => new Date(`${d}T00:00:00Z`);
const D = (v: number) => new Prisma.Decimal(v);
const as = (perms: string[]) => m.authorize.mockResolvedValue({ workspaceId: "w1", brandId: "b1", userId: "u1", perms: new Set(perms) });
const get = (q = "") => GET(new Request(`http://x/api?from=2026-11-09&to=2026-11-15${q}`), { params: Promise.resolve({ workspaceId: "w1", brandId: "b1" }) });
const summary = async (q = "") => {
  const { steps, out } = await db.steps(() => get(q));
  expect(out.status).toBe(200);
  return { steps, body: await out.json() };
};
const source = (currency: string) => ({ kind: "META_ADS", status: "ACTIVE", externalId: "act_1", syncedThrough: at("2026-11-30"), lastResult: null, settings: { currency, history: { from: "2026-01-01" } } });
const spent = (currency: string, day: string) => ({
  platform: "META", currency, day: at(day), _count: { _all: 1, addsToCart: 1, paymentInfo: 1 },
  _sum: { spend: D(100), impressions: 10, clicks: 2, purchases: D(1), purchaseValue: D(300), addsToCart: 1, paymentInfo: 1 },
});
let currency = "INR";

beforeEach(() => {
  as(["ads.read", "crm.read"]);
  currency = "INR";
  db.answers["dataSource.findMany"] = () => [source(currency)];
  db.answers["adDay.groupBy"] = ({ by }: { by: string[] }) =>
    by.includes("accountId") ? [{ platform: "META", accountId: "act_1", _min: { day: at("2026-01-01") } }] : [spent(currency, "2026-11-04"), spent(currency, "2026-11-10")];
  db.answers["sql:AdDay"] = () => [{ campaignsNow: 1, campaignsPrev: 1, activeNow: 0, activePrev: 0 }];
  db.answers["currencyRate.findMany"] = () => [{ currency: "INR", perEur: D(100), effectiveFrom: at("2000-01-01") }, { currency: "GBP", perEur: D(2), effectiveFrom: at("2000-01-01") }];
  db.answers["brandProfile.findFirst"] = () => ({ timeZone: "Europe/Paris" });
  db.answers["sql:ShopOrder"] = () => [{ currency, last_old: null, net_ex_vat: D(800), missing: 0 }];
});
afterEach(() => vi.clearAllMocks());

describe("GET ads/summary, reads together", () => {
  it("ratio=0: the ad accounts, then everything else at once, and no shop order", async () => {
    const { steps, body } = await summary("&ratio=0");
    expect(steps).toEqual([
      ["dataSource.findMany"],
      ["adDay.groupBy", "adDay.groupBy", "currencyRate.findMany", "dataSource.findMany", "sql:AdDay"],
    ]);
    expect(body.report.now).toMatchObject([{ currency: "EUR", spend: "1.00", purchaseValue: "3.00" }]);
  });

  it("ratio=0 leaves out shop revenue per ad spend and nothing else", async () => {
    const all = (await summary()).body;
    const without = (await summary("&ratio=0")).body;
    const { shopRevenueOverSpend, ...rest } = all;
    expect(shopRevenueOverSpend).toMatchObject({ currency: "INR", why: null });
    expect(without).toEqual(rest);
  });

  it("without it, or with another value, the ratio is there as before; the brand's zone is read beside the synced days", async () => {
    for (const q of ["", "&ratio=1", "&ratio="]) {
      const { steps, body } = await summary(q);
      expect(body, q).toHaveProperty("shopRevenueOverSpend");
      expect(steps[1]).toContain("brandProfile.findFirst");
      expect(steps[2]).toEqual(["sql:ShopOrder"]);
    }
  });

  it("without crm.read there is no ratio and no shop order read, whatever is asked", async () => {
    as(["ads.read"]);
    for (const q of ["", "&ratio=1"]) {
      const { steps, body } = await summary(q);
      expect(body, q).not.toHaveProperty("shopRevenueOverSpend");
      expect(steps.flat()).not.toContain("sql:ShopOrder");
    }
  });

  it("an account in euros reads no rate", async () => {
    currency = "EUR";
    const { steps, body } = await summary("&ratio=0");
    expect(steps.flat()).not.toContain("currencyRate.findMany");
    expect(body.report.now).toMatchObject([{ currency: "EUR", spend: "100.00" }]);
  });

  it("days in another currency than the account's still get their own rate", async () => {
    db.answers["adDay.groupBy"] = ({ by }: { by: string[] }) => (by.includes("accountId") ? [] : [spent("GBP", "2026-11-10")]);
    const { steps, body } = await summary("&ratio=0");
    expect(steps[2]).toEqual(["currencyRate.findMany"]);
    expect(body.report.now).toMatchObject([{ currency: "EUR", spend: "50.00" }]);
  });

  it("a refused person reads nothing: 403", async () => {
    m.authorize.mockRejectedValue(new AccessDeniedError("Missing permission ads.read"));
    const { steps, out } = await db.steps(() => get("&ratio=0"));
    expect([out.status, steps]).toEqual([403, []]);
  });
});
