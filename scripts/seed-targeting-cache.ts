/**
 * Campaign targeting data for a throwaway browser-check stack (plan 2026-12-14-ads-targeting, Task 8). Never on a real
 * database: it refuses to run unless DATABASE_URL (and DATABASE_URL_UNPOOLED) name a database on localhost:55432.
 *
 * On the Bois & Chiffons brand it writes a Meta and a Google Ads connection (dummy tokens), their sources, campaigns and
 * a few days of spend, then the Meta account's targeting cache: the real fetchMetaTargeting run on
 * tests/fixtures/meta-ads/adsets-targeting.json with fetch stubbed, stored as cachedRead stores it ({ v }) for 15
 * minutes, so re-run it right before the screenshots. Google is read live from the local stand-in
 * (scripts/mock-google-ads.mjs, customer 1234567890) with GOOGLE_ADS_ENABLED=true.
 *
 *   npx tsx --conditions=react-server --env-file=.env scripts/seed-targeting-cache.ts
 */
import { Prisma, PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { encryptCredentials } from "@/server/crypto/credentials";
import { fetchMetaTargeting } from "@/server/data/meta-ads";
import { readKey } from "@/server/db/read-cache";
import { putTransient } from "@/server/db/transient";

const local = (url: string | undefined) => {
  try {
    const u = new URL(url ?? "");
    return u.hostname === "localhost" && u.port === "55432" ? u.pathname : null;
  } catch {
    return null;
  }
};
const db = local(process.env.DATABASE_URL);
if (!db || local(process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL) !== db) throw new Error("seed-targeting-cache runs only on a database on localhost:55432.");

const prisma = new PrismaClient();
const META = "act_1001";
const GOOGLE = "1234567890";
const D = (d: string) => new Date(`${d}T00:00:00Z`);
const day = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const TODAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris" }).format(new Date());
const YESTERDAY = day(TODAY, -1);
const START = day(TODAY, -40);

// [id, name, status, objective, daily spend (0: no days)]
const CAMPAIGNS = {
  META: [
    ["120200000000000001", "Spring – women FR/BE", "ACTIVE", "OUTCOME_SALES", 30],
    ["120200000000000002", "Lyon shop – local", "ACTIVE", "OUTCOME_AWARENESS", 12],
    ["120200000000000003", "New campaign – no ad sets yet", "ACTIVE", "OUTCOME_SALES", 4],
    ["120200000000000009", "Autumn – removed", "REMOVED", "OUTCOME_SALES", 8],
  ],
  GOOGLE: [
    ["111", "Search Brand", "ACTIVE", "SEARCH", 25],
    ["222", "Shopping All", "ACTIVE", "SHOPPING", 18],
    ["333", "Performance Max – Winter", "PAUSED", "PERFORMANCE_MAX", 22],
    ["999", "Old search – removed", "REMOVED", "SEARCH", 6],
  ],
} as const;

async function main() {
  const brand = await prisma.brand.findFirstOrThrow({ where: { slug: "bois-chiffons" } });
  const owner = await prisma.workspaceMember.findFirstOrThrow({ where: { workspaceId: brand.workspaceId } });
  const scope = { workspaceId: brand.workspaceId, brandId: brand.id };
  await prisma.adCampaign.deleteMany({ where: { brandId: brand.id } });
  await prisma.adDay.deleteMany({ where: { brandId: brand.id } });
  await prisma.dataSource.deleteMany({ where: { brandId: brand.id, kind: { in: ["META_ADS", "GOOGLE_ADS"] } } });
  await prisma.integrationConnection.deleteMany({ where: { brandId: brand.id, provider: { in: ["META_ADS", "GOOGLE_ADS"] } } });
  await prisma.transientEntry.deleteMany({ where: { key: { startsWith: "read:ads-targeting" } } });

  const conn = (provider: "META_ADS" | "GOOGLE_ADS", token: string) => prisma.integrationConnection.create({ data: {
    ...scope, provider, externalAccountId: `seed-${provider}`, displayName: provider === "META_ADS" ? "Meta – Bois & Chiffons" : "ads@boisetchiffons.test", scopes: [],
    encryptedCredentials: encryptCredentials({ accessToken: token, refreshToken: "seed-refresh" }), credentialKeyVersion: Number(process.env.CREDENTIALS_KEY_VERSION ?? 1),
    tokenExpiresAt: new Date(Date.now() + 365 * 86_400_000), status: "ACTIVE", connectedByUserId: owner.userId,
  } });
  const meta = await conn("META_ADS", "EAAB.seed");
  const google = await conn("GOOGLE_ADS", "ya29.seed");
  const settings = { currency: "EUR", reportsIn: "Europe/Paris", backfill: { start: START, end: YESTERDAY, days: 40 }, campaignsTriedAt: `${YESTERDAY}T04:05:00.000Z` };
  const lastResult = { at: `${YESTERDAY}T04:00:00Z`, okAt: `${YESTERDAY}T04:00:00Z`, reason: null, count: 1 };
  await prisma.dataSource.create({ data: { ...scope, kind: "META_ADS", externalId: META, label: "Bois & Chiffons – EU", connectionId: meta.id, status: "ACTIVE", syncedThrough: D(YESTERDAY), settings, lastResult } });
  await prisma.dataSource.create({ data: { ...scope, kind: "GOOGLE_ADS", externalId: GOOGLE, label: "Bois & Chiffons – Google", connectionId: google.id, status: "ACTIVE", syncedThrough: D(YESTERDAY), settings, lastResult } });

  const days: Prisma.AdDayCreateManyInput[] = [];
  for (const platform of ["META", "GOOGLE"] as const) {
    const accountId = platform === "META" ? META : GOOGLE;
    for (const [campaignId, name, status, objective, spend] of CAMPAIGNS[platform]) {
      await prisma.adCampaign.create({ data: { ...scope, platform, accountId, campaignId, name, status, platformStatus: status, objective, readAt: new Date(`${YESTERDAY}T04:05:00Z`), budget: new Prisma.Decimal(spend), budgetPeriod: "DAILY" } });
      for (let d = day(TODAY, -30); d <= YESTERDAY; d = day(d, 1)) {
        days.push({ ...scope, platform, accountId, campaignId, campaignName: name, day: D(d), currency: "EUR", spend: new Prisma.Decimal(spend), impressions: spend * 120, clicks: spend * 2, purchases: new Prisma.Decimal(1), purchaseValue: new Prisma.Decimal(spend * 3) });
      }
    }
  }
  await prisma.adDay.createMany({ data: days });

  // The Meta account's targeting, as the real reader reduces it, from the fixture (no call leaves this process).
  const fixture = readFileSync("tests/fixtures/meta-ads/adsets-targeting.json", "utf8");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(fixture, { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
  const byCampaign = await fetchMetaTargeting("EAAB.seed", META, Date.now() + 25_000);
  globalThis.fetch = realFetch;
  await putTransient(readKey.adsTargeting(brand.id, "META", META), { v: { readAt: new Date().toISOString(), byCampaign } }, 15 * 60_000);
  console.log(`seeded ${days.length} day rows; Meta targeting cached for ${Object.keys(byCampaign).length} campaigns (15 minutes)`);
}

main().finally(() => prisma.$disconnect());
