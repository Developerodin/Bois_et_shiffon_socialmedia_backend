import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db/prisma";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { BRAND_LIMITS, chargeGoogleAds, GOOGLE_ADS_OPS_PER_DAY, PRODUCTS_MAX, SYNC_RESERVE, WORKSPACE_LIMITS, type GoogleAdsUse } from "@/server/integrations/google-ads-budget";

/** The shared Google Ads daily count against Postgres: what a refused charge does, the two limits, the window, and charges at once. */
const KEY = "google-ads:ops-day";
const count = async () => (await prisma.rateLimitBucket.findUnique({ where: { key: KEY } }))?.count ?? 0;
const PICKER_MAX = GOOGLE_ADS_OPS_PER_DAY - SYNC_RESERVE;
/** A brand in workspace "w" (or another). */
const of = (brandId: string, workspaceId = "w") => ({ workspaceId, brandId });
const workspace = async (use: GoogleAdsUse, id: string) => (await prisma.rateLimitBucket.findUnique({ where: { key: `google-ads:${use}-workspace-day:${id}` } }))?.count ?? 0;
/** Charges the shared count alone (no brand). */
const charge = async (use: GoogleAdsUse, calls: number) => (await chargeGoogleAds(use, calls, null)).ok;
const brand = async (use: GoogleAdsUse, id: string) => (await prisma.rateLimitBucket.findUnique({ where: { key: `google-ads:${use}-day:${id}` } }))?.count ?? 0;

beforeEach(async () => {
  await prisma.rateLimitBucket.deleteMany({});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("hitRateLimit, whole", () => {
  it("a hit that fits is added; one that doesn't is refused and adds nothing; the default still counts a refused hit", async () => {
    expect(await hitRateLimit("k", 10, 60_000, 4, undefined, true)).toEqual({ allowed: true, count: 4 });
    expect(await hitRateLimit("k", 10, 60_000, 6, undefined, true)).toEqual({ allowed: true, count: 10 });
    expect((await hitRateLimit("k", 10, 60_000, 1, undefined, true)).allowed).toBe(false);
    expect((await prisma.rateLimitBucket.findUnique({ where: { key: "k" } }))!.count).toBe(10);
    expect(await hitRateLimit("k", 10, 60_000, 1)).toEqual({ allowed: false, count: 11 });
  });

  it("a hit larger than the limit is refused and adds nothing, on a new key and on an ended window", async () => {
    expect((await hitRateLimit("big", 10, 60_000, 11, undefined, true)).allowed).toBe(false);
    expect(await prisma.rateLimitBucket.findUnique({ where: { key: "big" } })).toBeNull();
    await prisma.rateLimitBucket.create({ data: { key: "big", count: 4, windowStart: new Date(Date.now() - 120_000) } });
    expect((await hitRateLimit("big", 10, 60_000, 11, undefined, true)).allowed).toBe(false);
    expect((await prisma.rateLimitBucket.findUniqueOrThrow({ where: { key: "big" } })).count).toBe(4);
  });
});

describe("chargeGoogleAds, the shared count", () => {
  it("the picker stops at the allowance less the syncs' share; a refused picker charge leaves the count; syncs still pass", async () => {
    expect(await charge("picker", PICKER_MAX - 31)).toBe(true);
    expect(await charge("picker", 31)).toBe(true);
    expect(await charge("picker", 1)).toBe(false);
    expect(await charge("picker", 31)).toBe(false);
    expect(await count()).toBe(PICKER_MAX);
    expect(await charge("sync", SYNC_RESERVE - 3)).toBe(true);
    expect(await charge("sync", 3)).toBe(true);
    expect(await count()).toBe(GOOGLE_ADS_OPS_PER_DAY);
    expect(await charge("sync", 1)).toBe(false);
    expect(await count()).toBe(GOOGLE_ADS_OPS_PER_DAY);
  });

  it("syncs that used the picker's share leave the picker nothing", async () => {
    expect(await charge("sync", PICKER_MAX)).toBe(true);
    expect(await charge("picker", 1)).toBe(false);
    expect(await charge("sync", 4)).toBe(true);
  });

  it("the count starts again 24 hours after the window's first charge", async () => {
    expect(await charge("sync", GOOGLE_ADS_OPS_PER_DAY)).toBe(true);
    expect(await charge("sync", 3)).toBe(false);
    await prisma.$executeRaw`UPDATE "RateLimitBucket" SET "windowStart" = now() - interval '23 hours 59 minutes' WHERE key = ${KEY}`;
    expect(await charge("sync", 3)).toBe(false);
    await prisma.$executeRaw`UPDATE "RateLimitBucket" SET "windowStart" = now() - interval '24 hours 1 second' WHERE key = ${KEY}`;
    expect(await charge("picker", 31)).toBe(true);
    expect(await count()).toBe(31);
  });

  it("charges made at the same time all count, and never pass the limit together", async () => {
    const done = await Promise.all(Array.from({ length: 40 }, () => charge("sync", 3)));
    expect(done.every(Boolean)).toBe(true);
    expect(await count()).toBe(120);
    await prisma.rateLimitBucket.update({ where: { key: KEY }, data: { count: GOOGLE_ADS_OPS_PER_DAY - 30 } });
    const edge = await Promise.all(Array.from({ length: 40 }, () => charge("sync", 3)));
    expect(edge.filter(Boolean)).toHaveLength(10);
    expect(await count()).toBe(GOOGLE_ADS_OPS_PER_DAY);
  });
});

describe("chargeGoogleAds, one brand's cap", () => {
  it("a brand at its sync cap is refused and neither count moves; another brand and a reconnect still pass", async () => {
    expect(BRAND_LIMITS.sync).toBe(200);
    expect((await chargeGoogleAds("sync", 198, of("a"))).ok).toBe(true);
    expect(await chargeGoogleAds("sync", 3, of("a"))).toEqual({ ok: false, message: "Google Ads has been asked too often for this business today. Try again tomorrow." });
    expect([await brand("sync", "a"), await count()]).toEqual([198, 198]);
    expect((await chargeGoogleAds("sync", 2, of("a"))).ok).toBe(true);
    expect((await chargeGoogleAds("sync", 3, of("b"))).ok).toBe(true);
    expect(await charge("sync", 1)).toBe(true);
    expect([await brand("sync", "a"), await brand("sync", "b"), await count()]).toEqual([200, 3, 204]);
  });

  it("the sync and the picker caps are counted apart", async () => {
    expect((await chargeGoogleAds("sync", 200, of("a"))).ok).toBe(true);
    expect((await chargeGoogleAds("picker", 300, of("a"))).ok).toBe(true);
    expect((await chargeGoogleAds("picker", 1, of("a"))).ok).toBe(false);
    expect([await brand("sync", "a"), await brand("picker", "a"), await count()]).toEqual([200, 300, 500]);
  });

  it("refused by the shared count: the brand isn't charged either", async () => {
    await charge("sync", PICKER_MAX);
    expect(await chargeGoogleAds("picker", 31, of("a"))).toEqual({ ok: false, message: "Google Ads has been asked too often today. Try again tomorrow." });
    expect([await brand("picker", "a"), await count()]).toEqual([0, PICKER_MAX]);
    expect(await charge("sync", 1)).toBe(true); // a reconnect, with the picker's share used up
  });

  it("nine accounts' first days fit (a 6-window backfill, the daily window, the campaigns); the tenth is cut short", async () => {
    const firstDay = async () => {
      for (const calls of [3, 3, 3, 3, 3, 3, 3, 1]) if (!(await chargeGoogleAds("sync", calls, of("a"))).ok) return false;
      return true;
    };
    for (let i = 0; i < 9; i++) expect(await firstDay(), `account ${i + 1}`).toBe(true);
    expect(await firstDay()).toBe(false);
    expect(await brand("sync", "a")).toBeLessThanOrEqual(BRAND_LIMITS.sync);
  });

  it("charges at the same time never pass the brand's cap together", async () => {
    const done = await Promise.all(Array.from({ length: 80 }, () => chargeGoogleAds("sync", 3, of("a"))));
    expect(done.filter((r) => r.ok)).toHaveLength(66);
    expect([await brand("sync", "a"), await count()]).toEqual([198, 198]);
  });
});

describe("chargeGoogleAds, one workspace's cap across its brands", () => {
  it("another brand in a capped workspace is refused and no count moves; a brand elsewhere and a reconnect still pass", async () => {
    expect(WORKSPACE_LIMITS).toMatchObject({ sync: 600, picker: 600 });
    for (const id of ["a", "b", "c"]) expect((await chargeGoogleAds("sync", 199, of(id))).ok).toBe(true);
    const before = [await brand("sync", "d"), await workspace("sync", "w"), await count()];
    expect(before).toEqual([0, 597, 597]);
    expect(await chargeGoogleAds("sync", 4, of("d"))).toEqual({ ok: false, message: "Google Ads has been asked too often for this workspace today. Try again tomorrow." });
    expect([await brand("sync", "d"), await workspace("sync", "w"), await count()]).toEqual(before);
    expect((await chargeGoogleAds("sync", 3, of("d"))).ok).toBe(true);
    expect((await chargeGoogleAds("sync", 1, of("d"))).ok).toBe(false);
    expect((await chargeGoogleAds("sync", 4, of("e", "other"))).ok).toBe(true);
    expect(await charge("sync", 1)).toBe(true);
    expect([await workspace("sync", "w"), await workspace("sync", "other"), await count()]).toEqual([600, 4, 605]);
  });

  it("its sync and picker calls are counted apart", async () => {
    for (const id of ["a", "b"]) expect((await chargeGoogleAds("picker", 300, of(id))).ok).toBe(true);
    expect((await chargeGoogleAds("picker", 1, of("c"))).ok).toBe(false);
    expect((await chargeGoogleAds("sync", 3, of("c"))).ok).toBe(true);
    expect([await workspace("picker", "w"), await workspace("sync", "w"), await count()]).toEqual([600, 3, 603]);
  });

  it("refused by the brand or by the shared count: the workspace isn't charged", async () => {
    await chargeGoogleAds("sync", 200, of("a"));
    expect((await chargeGoogleAds("sync", 3, of("a"))).ok).toBe(false);
    expect(await workspace("sync", "w")).toBe(200);
    await charge("sync", PICKER_MAX - 200);
    expect((await chargeGoogleAds("picker", 1, of("b"))).ok).toBe(false);
    expect([await brand("picker", "b"), await workspace("picker", "w"), await count()]).toEqual([0, 0, PICKER_MAX]);
  });

  it("charges at the same time on several brands, workspaces and uses: no deadlock, no limit passed, the counts agree", async () => {
    const scopes = [of("a"), of("b"), of("c"), of("d"), of("e", "v"), null];
    const done = await Promise.all(Array.from({ length: 60 }, (_, i) => chargeGoogleAds(i % 2 ? "sync" : "picker", 25, scopes[i % scopes.length]!)));
    const ok = done.filter((r) => r.ok).length;
    expect(await count()).toBe(ok * 25);
    expect(await workspace("sync", "w")).toBeLessThanOrEqual(WORKSPACE_LIMITS.sync);
    expect(await workspace("sync", "w")).toBe((await brand("sync", "b")) + (await brand("sync", "d")));
    expect(await workspace("picker", "w")).toBe((await brand("picker", "a")) + (await brand("picker", "c")));
  });
});

describe("chargeGoogleAds, the targeting view", () => {
  it("is refused once the shared count passes 1,000, while the picker and the sync still pass", async () => {
    expect(await charge("targeting", 998)).toBe(true);
    expect(await charge("targeting", 2)).toBe(true);
    expect(await charge("targeting", 1)).toBe(false);
    expect(await count()).toBe(1_000);
    expect(await charge("picker", 31)).toBe(true);
    expect(await charge("sync", 3)).toBe(true);
    expect(await count()).toBe(1_034);
  });

  it("a refused charge adds nothing; a charge of 3 at 998 is refused whole", async () => {
    await charge("sync", 998);
    expect(await chargeGoogleAds("targeting", 3, of("a"))).toEqual({ ok: false, message: "Google Ads has been asked too often today. Try again tomorrow." });
    expect([await brand("targeting", "a"), await workspace("targeting", "w"), await count()]).toEqual([0, 0, 998]);
    expect((await chargeGoogleAds("targeting", 2, of("a"))).ok).toBe(true);
    expect(await count()).toBe(1_000);
  });

  it("has its own caps, 60 a brand and 150 a workspace, apart from the picker's", async () => {
    expect([BRAND_LIMITS.targeting, WORKSPACE_LIMITS.targeting]).toEqual([60, 150]);
    expect((await chargeGoogleAds("targeting", 60, of("a"))).ok).toBe(true);
    expect(await chargeGoogleAds("targeting", 1, of("a"))).toEqual({ ok: false, message: "Google Ads has been asked too often for this business today. Try again tomorrow." });
    expect((await chargeGoogleAds("picker", 31, of("a"))).ok).toBe(true);
    expect((await chargeGoogleAds("targeting", 60, of("b"))).ok).toBe(true);
    expect((await chargeGoogleAds("targeting", 30, of("c"))).ok).toBe(true);
    expect(await chargeGoogleAds("targeting", 1, of("d"))).toEqual({ ok: false, message: "Google Ads has been asked too often for this workspace today. Try again tomorrow." });
    expect((await chargeGoogleAds("picker", 31, of("d"))).ok).toBe(true);
    expect([await brand("targeting", "a"), await brand("picker", "a"), await workspace("targeting", "w"), await workspace("picker", "w")]).toEqual([60, 31, 150, 62]);
  });

  it("two charges at once both count", async () => {
    const done = await Promise.all([chargeGoogleAds("targeting", 2, of("a")), chargeGoogleAds("targeting", 3, of("a"))]);
    expect(done.every((r) => r.ok)).toBe(true);
    expect([await brand("targeting", "a"), await count()]).toEqual([5, 5]);
  });
});

describe("chargeGoogleAds, the nightly product reads (N4b)", () => {
  it("are refused once the shared count passes 700, while the sync and the picker still pass", async () => {
    expect(PRODUCTS_MAX).toBe(700);
    expect(await charge("products", 696)).toBe(true);
    expect(await charge("products", 4)).toBe(true);
    expect(await charge("products", 1)).toBe(false);
    expect(await count()).toBe(700);
    expect(await charge("sync", 3)).toBe(true);
    expect(await charge("picker", 31)).toBe(true);
    expect(await count()).toBe(734);
  });

  it("share the one count with targeting: products leave targeting its room, and once the count is at 1,000 a targeting charge of 1 is refused", async () => {
    expect(await charge("products", 700)).toBe(true);
    expect(await charge("targeting", 300)).toBe(true); // the daytime room products leave
    expect(await count()).toBe(1_000);
    expect(await charge("targeting", 1)).toBe(false);
    expect(await charge("products", 1)).toBe(false);
  });

  it("a charge of 4 at PRODUCTS_MAX - 2 is refused whole and adds nothing to any count", async () => {
    await charge("sync", PRODUCTS_MAX - 2);
    expect(await chargeGoogleAds("products", 4, of("a"))).toEqual({ ok: false, message: "Google Ads has been asked too often today. Try again tomorrow." });
    expect([await brand("products", "a"), await workspace("products", "w"), await count()]).toEqual([0, 0, PRODUCTS_MAX - 2]);
    expect((await chargeGoogleAds("products", 2, of("a"))).ok).toBe(true);
  });

  it("the 16th account of one workspace (4 calls each) is refused; a brand takes 3 accounts", async () => {
    expect([BRAND_LIMITS.products, WORKSPACE_LIMITS.products]).toEqual([12, 60]);
    for (let i = 0; i < 3; i++) expect((await chargeGoogleAds("products", 4, of("a"))).ok).toBe(true);
    expect(await chargeGoogleAds("products", 4, of("a"))).toEqual({ ok: false, message: "Google Ads has been asked too often for this business today. Try again tomorrow." });
    for (let i = 1; i <= 12; i++) expect((await chargeGoogleAds("products", 4, of(`p${i}`))).ok, `account ${i + 3}`).toBe(true);
    expect(await chargeGoogleAds("products", 4, of("p13"))).toEqual({ ok: false, message: "Google Ads has been asked too often for this workspace today. Try again tomorrow." });
    expect([await workspace("products", "w"), await count()]).toEqual([60, 60]);
    expect((await chargeGoogleAds("products", 4, of("q", "other"))).ok).toBe(true);
  });

  it("its brand and workspace caps are apart from targeting's", async () => {
    expect((await chargeGoogleAds("products", 12, of("a"))).ok).toBe(true);
    expect((await chargeGoogleAds("targeting", 60, of("a"))).ok).toBe(true);
    expect((await chargeGoogleAds("products", 1, of("a"))).ok).toBe(false);
    expect([await brand("products", "a"), await brand("targeting", "a"), await workspace("products", "w"), await workspace("targeting", "w")]).toEqual([12, 60, 12, 60]);
  });
});
