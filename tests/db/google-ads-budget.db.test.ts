import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db/prisma";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { chargeGoogleAds, GOOGLE_ADS_OPS_PER_DAY, SYNC_RESERVE } from "@/server/integrations/google-ads-budget";

/** The shared Google Ads daily count against Postgres: what a refused charge does, the two limits, the window, and charges at once. */
const KEY = "google-ads:ops-day";
const count = async () => (await prisma.rateLimitBucket.findUnique({ where: { key: KEY } }))?.count ?? 0;
const PICKER_MAX = GOOGLE_ADS_OPS_PER_DAY - SYNC_RESERVE;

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

describe("chargeGoogleAds", () => {
  it("the picker stops at the allowance less the syncs' share; a refused picker charge leaves the count; syncs still pass", async () => {
    expect(await chargeGoogleAds("picker", PICKER_MAX - 31)).toBe(true);
    expect(await chargeGoogleAds("picker", 31)).toBe(true);
    expect(await chargeGoogleAds("picker", 1)).toBe(false);
    expect(await chargeGoogleAds("picker", 31)).toBe(false);
    expect(await count()).toBe(PICKER_MAX);
    expect(await chargeGoogleAds("sync", SYNC_RESERVE - 3)).toBe(true);
    expect(await chargeGoogleAds("sync", 3)).toBe(true);
    expect(await count()).toBe(GOOGLE_ADS_OPS_PER_DAY);
    expect(await chargeGoogleAds("sync", 1)).toBe(false);
    expect(await count()).toBe(GOOGLE_ADS_OPS_PER_DAY);
  });

  it("syncs that used the picker's share leave the picker nothing", async () => {
    expect(await chargeGoogleAds("sync", PICKER_MAX)).toBe(true);
    expect(await chargeGoogleAds("picker", 1)).toBe(false);
    expect(await chargeGoogleAds("sync", 4)).toBe(true);
  });

  it("the count starts again 24 hours after the window's first charge", async () => {
    expect(await chargeGoogleAds("sync", GOOGLE_ADS_OPS_PER_DAY)).toBe(true);
    expect(await chargeGoogleAds("sync", 3)).toBe(false);
    await prisma.$executeRaw`UPDATE "RateLimitBucket" SET "windowStart" = now() - interval '23 hours 59 minutes' WHERE key = ${KEY}`;
    expect(await chargeGoogleAds("sync", 3)).toBe(false);
    await prisma.$executeRaw`UPDATE "RateLimitBucket" SET "windowStart" = now() - interval '24 hours 1 second' WHERE key = ${KEY}`;
    expect(await chargeGoogleAds("picker", 31)).toBe(true);
    expect(await count()).toBe(31);
  });

  it("charges made at the same time all count, and never pass the limit together", async () => {
    const done = await Promise.all(Array.from({ length: 40 }, () => chargeGoogleAds("sync", 3)));
    expect(done.every(Boolean)).toBe(true);
    expect(await count()).toBe(120);
    await prisma.rateLimitBucket.update({ where: { key: KEY }, data: { count: GOOGLE_ADS_OPS_PER_DAY - 30 } });
    const edge = await Promise.all(Array.from({ length: 40 }, () => chargeGoogleAds("sync", 3)));
    expect(edge.filter(Boolean)).toHaveLength(10);
    expect(await count()).toBe(GOOGLE_ADS_OPS_PER_DAY);
  });
});
