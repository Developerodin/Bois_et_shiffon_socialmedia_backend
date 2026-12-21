import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ perms: new Set(["ads.read"]), brandId: "rc-a", ws: "", userId: "u1" }));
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
import { GET as reach } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/reach/route";
import { GET as breakdown } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/ads/breakdown/route";

/** Task 12: GET ads/reach through its route, Meta a stub; the per-account bucket it shares with the breakdown. */
const params = Promise.resolve({ workspaceId: "w", brandId: "b" });
const read = (q = "from=2026-12-01&to=2026-12-02") => reach(new Request(`http://x/ads/reach?${q}`), { params });
const readBreakdown = (q = "from=2026-12-01&to=2026-12-02") => breakdown(new Request(`http://x/ads/breakdown?${q}`), { params });
let asked: string[];
let answer: (url: URL) => Response;
const conns: Record<string, string> = {};

async function connection(brandId: string, status: "ACTIVE" | "REVOKED" = "ACTIVE") {
  const c = await prisma.integrationConnection.create({ data: {
    workspaceId: auth.ws, brandId, provider: "META_ADS", externalAccountId: `act_${brandId}`, displayName: "Shop", scopes: ["ads_read"], connectedByUserId: "u1", status,
    encryptedCredentials: encryptCredentials({ accessToken: "EAAB.test" }), credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 365 * 86_400_000),
  } });
  conns[brandId] = c.id;
  return c;
}
async function source(brandId: string, externalId = "act_111", syncedThrough: string | null = "2026-12-31") {
  return prisma.dataSource.create({ data: {
    workspaceId: auth.ws, brandId, kind: "META_ADS", connectionId: conns[brandId], externalId, label: "Shop", settings: { currency: "INR", backfill: { start: "2026-06-01", end: "2026-12-31", days: 30 } },
    syncedThrough: syncedThrough ? new Date(`${syncedThrough}T00:00:00Z`) : null,
  } });
}
const reachAnswer = (url: URL) => {
  const level = url.searchParams.get("level");
  if (level === "campaign") return Response.json({ data: [{ campaign_id: "111", reach: "5000", frequency: "1.84" }, { campaign_id: "112" }] });
  if (level === "adset") return Response.json({ data: [{ campaign_id: "111", adset_id: "222", reach: "3000", frequency: "2.1" }] });
  return Response.json({ data: [{ spend: "5", impressions: "10", reach: "8000", frequency: "1.25", account_currency: "INR" }] }); // the breakdown's
};

beforeAll(async () => {
  auth.ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-ads-reach" } })).id;
  for (const id of ["rc-a", "rc-b", "rc-c", "rc-d"]) await prisma.brand.create({ data: { id, workspaceId: auth.ws, slug: id, displayName: id } });
  await connection("rc-a");
  await connection("rc-b");
  await connection("rc-c", "REVOKED");
});
beforeEach(async () => {
  Object.assign(auth, { perms: new Set(["ads.read"]), brandId: "rc-a", userId: "u1" });
  await prisma.transientEntry.deleteMany();
  await prisma.rateLimitBucket.deleteMany();
  await prisma.dataSource.deleteMany();
  asked = [];
  answer = reachAnswer;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    asked.push(url);
    return answer(new URL(url));
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("GET ads/reach", () => {
  it("reads campaign, ad set and account reach of the chosen account in 3 calls, keeps the answer 15 minutes, no-store", async () => {
    await source("rc-a");
    await source("rc-a", "act_999", "2026-12-31").then((s) => prisma.dataSource.update({ where: { id: s.id }, data: { status: "OFF" } }));
    const res = await read();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = await res.json();
    expect(body.reach).toMatchObject({
      range: { from: "2026-12-01", to: "2026-12-02" },
      account: { reach: 8000, frequency: 1.25 }, // read with the rest: no breakdown read for this range, nothing cached
      campaigns: { "111": { reach: 5000, frequency: 1.84 }, "112": { reach: null, frequency: null } },
      adSets: { "222": { reach: 3000, frequency: 2.1 } },
    });
    expect(asked).toHaveLength(3);
    expect(asked.every((u) => u.includes("/act_111/insights"))).toBe(true);
    expect(await prisma.transientEntry.count({ where: { key: { startsWith: "read:ads-breakdown" } } })).toBe(0);
    await read();
    expect(asked).toHaveLength(3); // a hit makes no call
    // The cache holds ids and numbers only.
    const cached = await prisma.transientEntry.findMany({});
    expect(JSON.stringify(cached.map((c) => c.value))).not.toMatch(/Shop|name/i);
  });

  it("covers the stored days only, as the tiles do", async () => {
    const s = await source("rc-a");
    await prisma.dataSource.update({ where: { id: s.id }, data: { settings: { currency: "INR", history: { through: "2026-12-02" } } } });
    expect((await (await read()).json()).reach.range).toEqual({ from: "2026-12-02", to: "2026-12-02" });
  });

  it("the account's reach is its own account-level read, never the campaigns added up: none sent gives null", async () => {
    await source("rc-a");
    answer = (url) => (url.searchParams.get("level") === "account" ? Response.json({ data: [] }) : reachAnswer(url));
    const body = await (await read()).json();
    expect(body.reach.account).toBeNull();
    expect(body.reach.campaigns["111"]).toEqual({ reach: 5000, frequency: 1.84 });
  });

  it("needs ads.read; another brand's account is never read; no history gives { reach: null }", async () => {
    await source("rc-b");
    auth.perms.clear();
    expect((await read()).status).toBe(403);
    auth.perms = new Set(["ads.read"]);
    expect(await (await read()).json()).toEqual({ reach: null }); // rc-a has no account
    await source("rc-a", "act_111", null);
    expect(await (await read()).json()).toEqual({ reach: null });
    expect(asked).toEqual([]);
  });

  it("clips the range to syncedThrough, and asks nothing for a range after it", async () => {
    await source("rc-a", "act_111", "2026-12-01");
    const body = await (await read()).json();
    expect(JSON.parse(new URL(asked[0]).searchParams.get("time_range")!)).toEqual({ since: "2026-12-01", until: "2026-12-01" });
    expect(body.reach.range).toEqual({ from: "2026-12-01", to: "2026-12-01" }); // the days held and read, not the days asked
    asked = [];
    expect(await (await read("from=2026-12-05&to=2026-12-06")).json()).toEqual({ reach: null });
    expect(asked).toEqual([]);
  });

  it("a revoked login is 409 with no call", async () => {
    auth.brandId = "rc-c";
    await source("rc-c");
    const res = await read();
    expect(res.status).toBe(409);
    expect(asked).toEqual([]);
  });

  it("failures are our fixed words and aren't kept", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await source("rc-a");
    answer = () => Response.json({ error: { code: 17, message: "private text EAAB.test" } }, { status: 400 });
    const res = await read();
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).toContain("Meta is busy. Try again in a few minutes.");
    expect(text).not.toMatch(/private|EAAB/);
    answer = reachAnswer;
    expect((await read()).status).toBe(200);
  });

  it("bad ranges are 422", async () => {
    for (const q of ["", "from=2026-12-02&to=2026-12-01", "from=2025-01-01&to=2026-12-31"]) expect((await read(q)).status, q).toBe(422);
  });
});

describe("limits", () => {
  it("per person 20 a minute, then 429 naming Meta", async () => {
    await source("rc-a");
    for (let i = 1; i <= 20; i++) expect((await read(`from=2026-11-${String(i).padStart(2, "0")}&to=2026-11-${String(i).padStart(2, "0")}`)).status).toBe(200);
    const res = await read("from=2026-11-21&to=2026-11-21");
    expect(res.status).toBe(429);
    expect(await res.text()).toContain("Meta is being asked too often");
  });

  it("per brand 60 an hour, with the reach words", async () => {
    await source("rc-a");
    await prisma.rateLimitBucket.create({ data: { key: "ads-reach:rc-a", count: 60, windowStart: new Date() } });
    const res = await read();
    expect(res.status).toBe(429);
    expect(await res.text()).toContain("Reach has been asked for too often. Try again in an hour.");
  });

  it("two brands on one ad account share its bucket, counted in calls: breakdown 4 + reach 3 = 7", async () => {
    await source("rc-a");
    await source("rc-b");
    await readBreakdown();
    auth.brandId = "rc-b";
    await read();
    const bucket = await prisma.rateLimitBucket.findUniqueOrThrow({ where: { key: "ads-live:META:act_111" } });
    expect(bucket.count).toBe(7);
    // Full for both brands: refused with the account words, and the refusal adds nothing.
    await prisma.rateLimitBucket.update({ where: { key: "ads-live:META:act_111" }, data: { count: 119 } });
    auth.brandId = "rc-a";
    const res = await read("from=2026-11-01&to=2026-11-02");
    expect(res.status).toBe(429);
    expect(await res.text()).toContain("Meta has been asked about this ad account too often. Try again in an hour.");
    expect((await readBreakdown("from=2026-11-01&to=2026-11-02")).status).toBe(429);
    expect((await prisma.rateLimitBucket.findUniqueOrThrow({ where: { key: "ads-live:META:act_111" } })).count).toBe(119);
  });
});
