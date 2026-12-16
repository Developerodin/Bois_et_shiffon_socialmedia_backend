import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ perms: new Set(["ads.read"]), brandId: "tg-a", ws: "", userId: "u1" }));
vi.mock("@/server/api/brand-route", async () => {
  const { AccessDeniedError } = await import("@/server/auth/errors");
  return {
    authorizeBrandRoute: vi.fn(async (_r: Request, _p: unknown, key: string) => {
      if (!auth.perms.has(key)) throw new AccessDeniedError(`Missing permission ${key}`);
      return { userId: auth.userId, workspaceId: auth.ws, brandId: auth.brandId, perms: auth.perms, clientReviewer: false };
    }),
  };
});

import { encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { readKey } from "@/server/db/read-cache";
import { RETRY_WAITS_MS } from "@/server/data/google-ads";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/targeting/route";
import type { AdsTargetingDto } from "@/shared";

/** ads/targeting through its route, Meta and Google stubbed: ownership first, stored values only, one read per account, charges and limits. */
const fixture = (name: string) => JSON.parse(readFileSync(`tests/fixtures/${name}`, "utf8"));
const ERRORS = fixture("google-ads/errors.json") as Record<string, { status: number; body: unknown }>;
const GOOGLE = "1234567890";
const MANAGER = "9876543210";
const params = Promise.resolve({ workspaceId: "w", brandId: "b" });
const get = (q: string) => GET(new Request(`http://x/ads/targeting?${q}`), { params });
const meta = (campaignId = "c1", accountId = "act_111") => get(`platform=META&accountId=${accountId}&campaignId=${campaignId}`);
const google = (campaignId = "111") => get(`platform=GOOGLE&accountId=${GOOGLE}&campaignId=${campaignId}`);
const json = async (res: Response) => (await res.json()) as AdsTargetingDto;

let asked: string[];
let metaAnswer: () => Response;
let googleAnswer: (from: string) => Response | Promise<Response>;
/**
 * How many Google reads run side by side: none is answered before all are asked. A read that fails ends the test while
 * the others still run, and those would then ask the real Google with the test's token and mark the next test's login.
 */
let together = 1;
const askedAtLeast = (n: number) => vi.waitFor(() => expect(asked.length).toBeGreaterThanOrEqual(n), { interval: 1, timeout: 10_000 });
const GOOGLE_FIXTURES: Record<string, string> = {
  campaign_criterion: "campaign-criteria.json", ad_group_criterion: "ad-group-criteria.json", geo_target_constant: "geo-targets.json",
  asset_group_signal: "asset-group-signals.json", audience: "audiences.json",
};
const adset = (campaign_id: string, name: string, targeting: Record<string, unknown> = {}) => ({ id: name, name, campaign_id, effective_status: "ACTIVE", targeting: { geo_locations: { countries: ["FR"] }, age_min: 25, age_max: 44, ...targeting } });
const googleCharged = async () => (await prisma.rateLimitBucket.findMany({ where: { key: { startsWith: "google-ads:" } } })).reduce((n, r) => n + r.count, 0);
let conns: Record<string, string>;

beforeAll(async () => {
  auth.ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ads-targeting" } })).id;
  const other = (await prisma.workspace.create({ data: { name: "W2", slug: "w-ads-targeting-2" } })).id;
  for (const id of ["tg-a", "tg-b"]) await prisma.brand.create({ data: { id, workspaceId: auth.ws, slug: id, displayName: id } });
  await prisma.brand.create({ data: { id: "tg-c", workspaceId: other, slug: "tg-c", displayName: "tg-c" } });
  const conn = (workspaceId: string, brandId: string, provider: "META_ADS" | "GOOGLE_ADS") => prisma.integrationConnection.create({ data: {
    workspaceId, brandId, provider, externalAccountId: `${brandId}-${provider}`, displayName: "Shop", scopes: [], connectedByUserId: "u1",
    encryptedCredentials: encryptCredentials({ accessToken: provider === "META_ADS" ? "EAAB.test" : "ya29.test", refreshToken: "rt" }), credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 365 * 86_400_000),
  } });
  conns = {};
  for (const [ws, b] of [[auth.ws, "tg-a"], [auth.ws, "tg-b"], [other, "tg-c"]] as const) {
    conns[`${b}:META`] = (await conn(ws, b, "META_ADS")).id;
    conns[`${b}:GOOGLE`] = (await conn(ws, b, "GOOGLE_ADS")).id;
  }
  const source = (workspaceId: string, brandId: string, kind: "META_ADS" | "GOOGLE_ADS", externalId: string, extra: object = {}) =>
    prisma.dataSource.create({ data: { workspaceId, brandId, kind, connectionId: conns[`${brandId}:${kind === "META_ADS" ? "META" : "GOOGLE"}`], externalId, label: externalId, ...extra } });
  await source(auth.ws, "tg-a", "META_ADS", "act_111");
  await source(auth.ws, "tg-a", "META_ADS", "act_222", { status: "OFF" });
  await source(auth.ws, "tg-a", "GOOGLE_ADS", GOOGLE, { settings: { loginCustomerId: MANAGER, reportsIn: "Europe/Paris" } });
  await source(auth.ws, "tg-b", "META_ADS", "act_111", { status: "OFF" });
  await source(auth.ws, "tg-b", "META_ADS", "act_222");
  await source(other, "tg-c", "META_ADS", "act_111");
  const campaign = (workspaceId: string, brandId: string, platform: "META" | "GOOGLE", accountId: string, campaignId: string, o: { status?: "ACTIVE" | "PAUSED" | "REMOVED"; objective?: string } = {}) =>
    prisma.adCampaign.create({ data: { workspaceId, brandId, platform, accountId, campaignId, name: campaignId, status: o.status ?? "ACTIVE", platformStatus: "x", objective: o.objective ?? null, readAt: new Date() } });
  await campaign(auth.ws, "tg-a", "META", "act_111", "c1");
  await campaign(auth.ws, "tg-a", "META", "act_111", "c2");
  await campaign(auth.ws, "tg-a", "META", "act_111", "c3");
  await campaign(auth.ws, "tg-a", "META", "act_111", "gone", { status: "REMOVED" });
  await campaign(auth.ws, "tg-a", "META", "act_222", "c9");
  await campaign(auth.ws, "tg-a", "GOOGLE", GOOGLE, "111", { objective: "SEARCH" });
  await campaign(auth.ws, "tg-a", "GOOGLE", GOOGLE, "333", { objective: "PERFORMANCE_MAX", status: "PAUSED" });
  await campaign(auth.ws, "tg-a", "GOOGLE", GOOGLE, "555", { objective: "PERFORMANCE_MAX" });
  await campaign(auth.ws, "tg-a", "GOOGLE", GOOGLE, "666", { objective: "PERFORMANCE_MAX", status: "REMOVED" });
  await campaign(auth.ws, "tg-b", "META", "act_111", "c1");
  await campaign(auth.ws, "tg-b", "META", "act_222", "c9");
  await campaign(other, "tg-c", "META", "act_111", "c1");
});

beforeEach(async () => {
  Object.assign(auth, { perms: new Set(["ads.read"]), brandId: "tg-a", userId: "u1" });
  RETRY_WAITS_MS.splice(0, 2, 0, 0);
  vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
  vi.stubEnv("GOOGLE_ADS_API_BASE", "");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await prisma.transientEntry.deleteMany();
  await prisma.rateLimitBucket.deleteMany();
  await prisma.integrationConnection.updateMany({ data: { status: "ACTIVE", encryptedCredentials: encryptCredentials({ accessToken: "ya29.test", refreshToken: "rt" }) } });
  asked = [];
  together = 1;
  metaAnswer = () => Response.json({ data: [adset("c1", "Spring FR"), adset("c2", "Summer", { genders: [1] }), adset("c4", "Not ours")] });
  googleAnswer = (from) => Response.json(GOOGLE_FIXTURES[from] ? fixture(`google-ads/${GOOGLE_FIXTURES[from]}`) : [{ results: [] }]);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const nth = asked.push(url);
    if (url.includes("graph.facebook.com")) return metaAnswer();
    await askedAtLeast(Math.ceil(nth / together) * together);
    const query = JSON.parse(String(init?.body ?? "{}")).query ?? "";
    return googleAnswer(/FROM (\w+)/.exec(query)?.[1] ?? "");
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("ads/targeting: who may ask, and what is asked", () => {
  it("needs ads.read; bad or missing ids are a 400", async () => {
    auth.perms.clear();
    expect((await meta()).status).toBe(403);
    auth.perms.add("ads.read");
    for (const q of ["", "platform=META&accountId=act_111", "platform=TIKTOK&accountId=act_111&campaignId=c1", "platform=META&accountId=act%20111&campaignId=c1"]) expect((await get(q)).status, q).toBe(400);
    expect(asked).toEqual([]);
  });

  it("another brand's campaign, in this workspace or another, is a 404 with no platform call", async () => {
    auth.brandId = "tg-b";
    expect((await meta("c2")).status).toBe(404);
    auth.brandId = "tg-c";
    expect((await meta("c2")).status).toBe(404);
    expect(asked).toEqual([]);
  });

  it("the wrong account is a 404 with no call", async () => {
    expect((await meta("c1", "act_999")).status).toBe(404);
    expect(asked).toEqual([]);
  });

  it("another brand having the account on doesn't connect it for this one", async () => {
    expect(await json(await meta("c9", "act_222"))).toEqual({ targeting: null, reason: "not_connected" });
    expect(asked).toEqual([]);
  });

  it("a removed campaign is not read; with Google switched off a Google campaign is a 404", async () => {
    expect(await json(await meta("gone"))).toEqual({ targeting: null, reason: "removed" });
    vi.stubEnv("GOOGLE_ADS_ENABLED", "false");
    expect((await google()).status).toBe(404);
    expect(asked).toEqual([]);
  });

  it("returns only the asked campaign's groups, keyed and read by the stored values; no-store", async () => {
    const res = await meta("c1");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = await json(res);
    expect(body.targeting!.groups.map((g) => g.names)).toEqual([["Spring FR"]]);
    expect(body.targeting).toMatchObject({ more: 0, setByGoogle: false });
    expect(JSON.stringify(body)).not.toContain("Not ours");
    expect(asked).toHaveLength(1);
    expect(new URL(asked[0]).pathname).toMatch(/\/act_111\/adsets$/);
    expect(await prisma.transientEntry.findUnique({ where: { key: readKey.adsTargeting("tg-a", "META", "act_111") } })).not.toBeNull();
  });

  it("a Meta campaign with no ad sets says so", async () => {
    expect(await json(await meta("c3"))).toEqual({ targeting: null, reason: "no_ad_sets" });
  });
});

describe("ads/targeting: one read per account", () => {
  it("two campaigns on one account share one read; another brand on the same account makes its own", async () => {
    await meta("c1");
    expect((await json(await meta("c2"))).targeting!.groups[0].genders).toEqual(["men"]);
    expect(asked).toHaveLength(1);
    await prisma.dataSource.updateMany({ where: { brandId: "tg-b", externalId: "act_111" }, data: { status: "ACTIVE" } });
    auth.brandId = "tg-b";
    await meta("c1");
    expect(asked).toHaveLength(2);
    await prisma.dataSource.updateMany({ where: { brandId: "tg-b", externalId: "act_111" }, data: { status: "OFF" } });
  });

  it("a failure isn't kept: the next open reads again", async () => {
    metaAnswer = () => Response.json({ error: { code: 100, message: "private" } }, { status: 400 });
    const res = await meta("c1");
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("private");
    metaAnswer = () => Response.json({ data: [adset("c1", "A")] });
    expect((await meta("c1")).status).toBe(200);
    expect(asked).toHaveLength(2);
  });

  it("too large writes a marker: the next open makes no call and gets too_large", async () => {
    metaAnswer = () => Response.json({ error: { code: 1, message: "Please reduce the amount of data you're asking for" } }, { status: 500 });
    expect(await json(await meta("c1"))).toEqual({ targeting: null, reason: "too_large" });
    await prisma.transientEntry.deleteMany({ where: { key: readKey.adsTargeting("tg-a", "META", "act_111") } });
    expect(await json(await meta("c2"))).toEqual({ targeting: null, reason: "too_large" });
    expect(asked).toHaveLength(1);
    const marker = await prisma.transientEntry.findUniqueOrThrow({ where: { key: readKey.adsTargetingTooLarge("tg-a", "META", "act_111") } });
    expect(marker.expiresAt.getTime()).toBeGreaterThan(Date.now() + 5.9 * 3_600_000);
  });

  it("Meta running out of time before any page is a 502, with no marker and nothing cached", async () => {
    const now = Date.now();
    metaAnswer = () => {
      vi.spyOn(Date, "now").mockReturnValue(now + 26_000); // the first page hangs past the 25 s deadline
      throw new Error("aborted");
    };
    const res = await meta("c1");
    expect(res.status).toBe(502);
    vi.mocked(Date.now).mockRestore();
    expect(await prisma.transientEntry.count({ where: { key: { startsWith: "read:ads-targeting" } } })).toBe(0);
    metaAnswer = () => Response.json({ data: [adset("c1", "A")] });
    expect((await json(await meta("c1"))).targeting).not.toBeNull();
  });

  it("Meta running out of time after a full page is too large (6 h marker)", async () => {
    const now = Date.now();
    metaAnswer = () => {
      vi.spyOn(Date, "now").mockReturnValue(now + 26_000); // page 1 arrives at the deadline; page 2 can't be asked
      return Response.json({ data: [adset("c1", "A")], paging: { cursors: { after: "CUR" }, next: "x" } });
    };
    expect(await json(await meta("c1"))).toEqual({ targeting: null, reason: "too_large" });
    vi.mocked(Date.now).mockRestore();
    expect(asked).toHaveLength(1);
    expect(await prisma.transientEntry.findUnique({ where: { key: readKey.adsTargetingTooLarge("tg-a", "META", "act_111") } })).not.toBeNull();
  });

  it("an answer over 1 MB is too large", async () => {
    const city = (i: number, j: number) => ({ key: String(i * 100 + j), name: `${"Ville très longue ".repeat(4)}${i}-${j}`.slice(0, 80), country: "FR" });
    const rows = Array.from({ length: 1_200 }, (_, i) => adset(`k${i % 120}`, `Set ${i}`, { geo_locations: { cities: Array.from({ length: 10 }, (_, j) => city(i, j)) } }));
    metaAnswer = () => Response.json({ data: rows });
    expect(await json(await meta("c1"))).toEqual({ targeting: null, reason: "too_large" });
    expect(await prisma.transientEntry.findUnique({ where: { key: readKey.adsTargetingTooLarge("tg-a", "META", "act_111") } })).not.toBeNull();
  });

  it("per person and per brand limits answer 429 in targeting words", async () => {
    await prisma.rateLimitBucket.create({ data: { key: "ads-targeting:tg-a:u1", count: 10, windowStart: new Date() } });
    const person = await meta("c1");
    expect(person.status).toBe(429);
    expect((await person.json()).detail).toBe("Meta is being asked too often. Wait a minute and try again.");
    await prisma.rateLimitBucket.deleteMany();
    await prisma.rateLimitBucket.create({ data: { key: "ads-targeting:tg-a", count: 60, windowStart: new Date() } });
    const brand = await meta("c1");
    expect(brand.status).toBe(429);
    expect((await brand.json()).detail).toBe("Meta has been asked too often for targeting. Try again in an hour.");
    expect(asked).toEqual([]);
  });
});

describe("ads/targeting: Google", () => {
  it("reads the account with its manager, charges the calls made, and answers the asked campaign", async () => {
    const body = await json(await google("111"));
    expect(body.targeting!.groups.map((g) => [g.names, g.otherAdGroups])).toEqual([[[], true], [["Trail shoes"], false]]);
    expect(body.targeting!.setByGoogle).toBe(false);
    // PMax on the account (333 paused counts): 3 + names 1 + audiences 1.
    expect(await googleCharged()).toBe(5 * 3);
    expect(await prisma.rateLimitBucket.findUnique({ where: { key: "google-ads:targeting-day:tg-a" } })).toMatchObject({ count: 5 });
    expect(asked.every((u) => u.includes(`/customers/${GOOGLE}/googleAds:searchStream`))).toBe(true);
    // The geo names are cached for every brand.
    expect(await prisma.transientEntry.findUnique({ where: { key: readKey.googleGeo("2250") } })).toMatchObject({ value: { name: "France", country: "FR", type: "Country" } });
    const pmax = await json(await google("333"));
    expect(pmax.targeting!.setByGoogle).toBe(true);
    expect(pmax.targeting!.groups[1].signals).toMatchObject({ audienceNames: ["Past buyers"], segments: 3 });
    expect(asked).toHaveLength(5);
  });

  it("a bare Performance Max campaign still says Google picks, with one open group", async () => {
    const body = await json(await google("555"));
    expect(body.targeting).toMatchObject({ setByGoogle: true, more: 0 });
    expect(body.targeting!.groups).toEqual([expect.objectContaining({ names: [], places: { list: [], more: 0, other: 0 }, ages: null, genders: null, otherAdGroups: false })]);
  });

  it("a revoked connection, or one that needs reconnecting, is a 409 with nothing charged", async () => {
    await prisma.integrationConnection.update({ where: { id: conns["tg-a:GOOGLE"] }, data: { status: "REVOKED" } });
    expect((await google()).status).toBe(409);
    await prisma.integrationConnection.update({ where: { id: conns["tg-a:GOOGLE"] }, data: { status: "ERROR" } });
    expect((await google()).status).toBe(409);
    expect(await googleCharged()).toBe(0);
    expect(asked).toEqual([]);
  });

  it("a refused round 1 is a 429 with the counter's words, and no call", async () => {
    await prisma.rateLimitBucket.create({ data: { key: "google-ads:targeting-day:tg-a", count: 59, windowStart: new Date() } });
    const res = await google();
    expect(res.status).toBe(429);
    expect((await res.json()).detail).toBe("Google Ads has been asked too often for this business today. Try again tomorrow.");
    expect(asked).toEqual([]);
  });

  it.each([
    ["permission", 409, "This Google login can't read the ad account any more."],
    ["not_enabled", 409, "This ad account is disabled in Google Ads."],
    ["not_approved", 503, null],
    ["quota", 503, "Google is busy. Try again in a few minutes."],
    ["internal", 502, "Google didn't answer. Try again in a minute."],
  ])("Google's %s is %i with fixed text and no account or manager id", async (kind, status, detail) => {
    together = 3;
    googleAnswer = () => Response.json(ERRORS[kind].body, { status: ERRORS[kind].status });
    const res = await google();
    expect(res.status).toBe(status);
    const text = await res.text();
    if (detail) expect(JSON.parse(text).detail).toBe(detail);
    expect(text).not.toContain(GOOGLE);
    expect(text).not.toContain(MANAGER);
    expect(text).not.toContain("provider text");
  });

  it("a removed Google campaign isn't read", async () => {
    expect(await json(await google("666"))).toEqual({ targeting: null, reason: "removed" });
    expect(asked).toEqual([]);
  });

  it("the account's PMax count leaves removed ones out: only a REMOVED PMax means no signals query and 2 charged", async () => {
    await prisma.adCampaign.updateMany({ where: { brandId: "tg-a", platform: "GOOGLE", campaignId: { in: ["333", "555"] } }, data: { status: "REMOVED" } });
    try {
      expect((await google("111")).status).toBe(200);
      const queries = (vi.mocked(fetch).mock.calls as [string, RequestInit?][]).map(([, init]) => String(init?.body ?? ""));
      expect(queries.some((q) => q.includes("FROM asset_group_signal"))).toBe(false);
      expect(queries.some((q) => q.includes("FROM campaign_criterion"))).toBe(true);
      expect(await googleCharged()).toBe((2 + 1) * 3); // round 1: 2, round 2: geo names; each on 3 counters
    } finally {
      await prisma.adCampaign.updateMany({ where: { brandId: "tg-a", platform: "GOOGLE", campaignId: "333" }, data: { status: "PAUSED" } });
      await prisma.adCampaign.updateMany({ where: { brandId: "tg-a", platform: "GOOGLE", campaignId: "555" }, data: { status: "ACTIVE" } });
    }
  });

  it("Google running out of time in round 1 is a 502, with no marker", async () => {
    const ctl = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(ctl.signal);
    together = 3;
    googleAnswer = () => {
      ctl.abort();
      throw new Error("aborted");
    };
    const res = await google("111");
    expect(res.status).toBe(502);
    expect(await prisma.transientEntry.count({ where: { key: { startsWith: "read:ads-targeting" } } })).toBe(0);
  });

  it("Google running out of time after round 1 returned rows is too large (6 h marker)", async () => {
    const ctl = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(ctl.signal);
    googleAnswer = async (from) => {
      if (from === "geo_target_constant") {
        await askedAtLeast(5); // the audiences too
        ctl.abort();
        throw new Error("aborted");
      }
      return Response.json(GOOGLE_FIXTURES[from] ? fixture(`google-ads/${GOOGLE_FIXTURES[from]}`) : [{ results: [] }]);
    };
    expect(await json(await google("111"))).toEqual({ targeting: null, reason: "too_large" });
    expect(await prisma.transientEntry.findUnique({ where: { key: readKey.adsTargetingTooLarge("tg-a", "GOOGLE", GOOGLE) } })).not.toBeNull();
  });
});
