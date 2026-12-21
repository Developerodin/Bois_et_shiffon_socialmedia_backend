import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ perms: new Set(["ads.read"]), brandId: "ab-a", ws: "" }));
vi.mock("@/server/api/brand-route", async () => {
  const { AccessDeniedError } = await import("@/server/auth/errors");
  return {
    authorizeBrandRoute: vi.fn(async (_r: Request, _p: unknown, key: string) => {
      if (!auth.perms.has(key)) throw new AccessDeniedError(`Missing permission ${key}`);
      return { userId: "u1", workspaceId: auth.ws, brandId: auth.brandId, perms: auth.perms, clientReviewer: false };
    }),
  };
});

import { encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/breakdown/route";

/** ads/breakdown through its route, Meta a stub: only the chosen account is read, once per range. */
const params = Promise.resolve({ workspaceId: "w", brandId: "b" });
const read = () => GET(new Request("http://x/ads/breakdown?from=2026-12-01&to=2026-12-02"), { params });
let asked: string[];
let refuse = false;

beforeAll(async () => {
  auth.ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ads-breakdown" } })).id;
  for (const id of ["ab-a", "ab-b"]) await prisma.brand.create({ data: { id, workspaceId: auth.ws, slug: id, displayName: id } });
  const conn = await prisma.integrationConnection.create({ data: {
    workspaceId: auth.ws, brandId: "ab-a", provider: "META_ADS", externalAccountId: "act_111", displayName: "Shop", scopes: ["ads_read"], connectedByUserId: "u1",
    encryptedCredentials: encryptCredentials({ accessToken: "EAAB.test" }), credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 365 * 86_400_000),
  } });
  const source = { workspaceId: auth.ws, brandId: "ab-a", kind: "META_ADS" as const, connectionId: conn.id, syncedThrough: new Date("2026-12-31"), settings: { currency: "INR", backfill: { start: "2026-06-01", end: "2026-12-31", days: 30 } } };
  await prisma.dataSource.create({ data: { ...source, externalId: "act_111", label: "Shop" } });
  await prisma.dataSource.create({ data: { ...source, externalId: "act_222", label: "Old", status: "OFF" } });
});
beforeEach(async () => {
  Object.assign(auth, { perms: new Set(["ads.read"]), brandId: "ab-a" });
  await prisma.transientEntry.deleteMany();
  await prisma.rateLimitBucket.deleteMany();
  await prisma.adDay.deleteMany();
  await prisma.currencyRate.deleteMany();
  asked = [];
  refuse = false;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    asked.push(url);
    if (refuse) return Response.json({ error: { code: 200, message: "private text" } }, { status: 403 });
    return Response.json({ data: [{ spend: "5", impressions: "10", reach: "8", frequency: "1.25", account_currency: "INR" }] });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("reads the chosen account, never one switched off, and keeps the answer", async () => {
  const body = await (await read()).json();
  expect(body).toMatchObject({ breakdown: { currency: "INR", reach: 8 } });
  await read();
  expect(asked).toHaveLength(4);
  expect(asked.every((u) => u.includes("/act_111/"))).toBe(true);
});

it("a brand without an account asks Meta nothing; ads.read is needed", async () => {
  auth.brandId = "ab-b";
  expect(await (await read()).json()).toEqual({ breakdown: null });
  expect(asked).toEqual([]);
  auth.perms.clear();
  expect((await read()).status).toBe(403);
});

it("a refusal is our own words and isn't kept", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  refuse = true;
  const res = await read();
  expect(res.status).toBe(409);
  expect(await res.text()).not.toContain("private");
  refuse = false;
  expect((await read()).status).toBe(200);
});

it("stops at the last synced day, as the daily figures do, and asks nothing before the first one", async () => {
  const through = (syncedThrough: Date | null) => prisma.dataSource.updateMany({ where: { externalId: "act_111" }, data: { syncedThrough } });
  await through(new Date("2026-12-01"));
  const { breakdown } = await (await read()).json();
  expect(JSON.parse(new URL(asked[0]).searchParams.get("time_range")!)).toEqual({ since: "2026-12-01", until: "2026-12-01" });
  expect(breakdown.range).toEqual({ from: "2026-12-01", to: "2026-12-02" }); // the one asked for
  asked = [];
  for (const none of [null, new Date("2026-11-30")]) {
    await through(none);
    expect(await (await read()).json()).toEqual({ breakdown: null });
  }
  expect(asked).toEqual([]);
  await through(new Date("2026-12-31"));
});

it("starts where the account's stored days start, as the tiles do, and asks nothing for days before them", async () => {
  const starts = (start: string) => prisma.dataSource.updateMany({ where: { externalId: "act_111" }, data: { settings: { currency: "INR", history: { through: start } } } });
  const before = await prisma.dataSource.findFirstOrThrow({ where: { externalId: "act_111" } });
  await starts("2026-12-02");
  const { breakdown } = await (await read()).json();
  expect(breakdown.held).toEqual({ from: "2026-12-02", to: "2026-12-02" });
  expect(JSON.parse(new URL(asked[0]).searchParams.get("time_range")!)).toEqual({ since: "2026-12-02", until: "2026-12-02" });
  asked = [];
  await starts("2026-12-03");
  expect(await (await read()).json()).toEqual({ breakdown: null });
  expect(asked).toEqual([]);
  await prisma.dataSource.update({ where: { id: before.id }, data: { settings: before.settings ?? {} } });
});

it("two readers at once share one read of Meta", async () => {
  await Promise.all([read(), read()]);
  expect(asked).toHaveLength(4);
});

// ---- in euros at the period's average rate (plan R2 Task 6, owner Q8) -----------------------------------------------

const rate = (perEur: string, effectiveFrom: string) =>
  prisma.currencyRate.upsert({ where: { currency_effectiveFrom: { currency: "INR", effectiveFrom: new Date(`${effectiveFrom}T00:00:00Z`) } }, create: { currency: "INR", perEur, effectiveFrom: new Date(`${effectiveFrom}T00:00:00Z`) }, update: { perEur } });
async function adDay(day: string, spend: string, extra: { accountId?: string; brandId?: string; platform?: "META" | "GOOGLE" } = {}) {
  const { accountId = "act_111", brandId = "ab-a", platform = "META" } = extra;
  await prisma.adDay.create({ data: {
    workspaceId: auth.ws, brandId, platform, accountId, campaignId: `c-${accountId}`, campaignName: "C", day: new Date(`${day}T00:00:00Z`),
    currency: "INR", spend, impressions: 1, clicks: 1, purchases: 0, purchaseValue: "0",
  } });
}

it("a rate change inside the range: the slices at Σ euros ÷ Σ spend over the account's stored Meta days of the held range only", async () => {
  await rate("100", "2026-12-01");
  await rate("50", "2026-12-02");
  await adDay("2026-12-01", "1000.00"); // €10
  await adDay("2026-12-02", "1000.00"); // €20: factor 30 / 2000 = 0.015
  await adDay("2026-12-02", "9000.00", { accountId: "act_222" }); // the switched-off account
  await adDay("2026-12-02", "9000.00", { platform: "GOOGLE", accountId: "act_111" });
  await adDay("2026-12-02", "9000.00", { brandId: "ab-b" });
  await adDay("2026-12-03", "9000.00"); // past the range asked for
  const { breakdown } = await (await read()).json();
  expect(breakdown).toMatchObject({ currency: "EUR", converted: "range_average", held: { from: "2026-12-01", to: "2026-12-02" }, range: { from: "2026-12-01", to: "2026-12-02" } });
  // Meta's stub answers spend 5 (INR) on every slice: 5 × 0.015 = 0.075.
  expect(breakdown.placements[0].spend).toBe("0.08");
  expect(breakdown.reach).toBe(8); // counts are not money
});

it("one rate over every day is simply that rate; an unrated day without spend doesn't count", async () => {
  await rate("50", "2026-12-02");
  await adDay("2026-12-01", "0.00"); // before the first effective day, nothing spent
  await adDay("2026-12-02", "1000.00"); // factor 20 / 1000 = 0.02
  const { breakdown } = await (await read()).json();
  expect([breakdown.converted, breakdown.placements[0].spend]).toEqual(["range_average", "0.10"]);
});

it("a held day with spend but no rate: nothing converted, the account's own currency (the owner's no-rate rule)", async () => {
  await rate("50", "2026-12-02");
  await adDay("2026-12-01", "5000.00"); // before the first effective day
  await adDay("2026-12-02", "1000.00");
  const { breakdown } = await (await read()).json();
  expect(breakdown).toMatchObject({ currency: "INR", converted: null });
  expect(breakdown.placements[0].spend).toBe("5"); // Meta's stub amount, as it is
});

it("no rated spend: no factor, the amounts are marked not converted", async () => {
  const { breakdown } = await (await read()).json();
  expect(breakdown).toMatchObject({ currency: "INR", converted: null, held: { from: "2026-12-01", to: "2026-12-02" } });
});

it("the factor is applied after the cache: the key is unchanged and a new rate shows without asking Meta again", async () => {
  await rate("100", "2026-12-01");
  await adDay("2026-12-01", "1000.00");
  expect((await (await read()).json()).breakdown.placements[0].spend).toBe("0.05");
  expect((await prisma.transientEntry.findMany({ select: { key: true } })).map((e) => e.key)).toContain("read:ads-breakdown:ab-a:act_111:2026-12-01:2026-12-02");
  await rate("50", "2026-12-01"); // the admin corrects that day's rate
  expect((await (await read()).json()).breakdown.placements[0].spend).toBe("0.10");
  expect(asked).toHaveLength(4);
});
