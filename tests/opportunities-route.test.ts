import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ hit: vi.fn(), list: vi.fn(), legacy: vi.fn(), authorize: vi.fn() }));

vi.mock("@/server/db/prisma", () => ({ prisma: {} }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: m.authorize }));
vi.mock("@/server/auth/rate-limit", async (orig) => ({ ...(await orig<object>()), hitRateLimit: m.hit }));
vi.mock("@/server/content/opportunity-list", async (orig) => ({ ...(await orig<object>()), listIdeas: m.list, legacyIdeas: m.legacy }));

import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/route";

/** The paged GET counts the read while the list is read; the limit's answer still comes first. */
const get = (qs: string) => GET(new Request(`http://x/api?${qs}`), { params: Promise.resolve({ workspaceId: "w1", brandId: "b1" }) });
const settle = () => new Promise((r) => setTimeout(r));
const page = { opportunities: [], nextCursor: null };
const unhandled = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  process.on("unhandledRejection", unhandled);
  m.authorize.mockResolvedValue({ workspaceId: "w1", brandId: "b1", userId: "u1", perms: new Set(["brand.read"]) });
  m.hit.mockResolvedValue({ allowed: true, count: 1 });
  m.list.mockResolvedValue(page);
});
afterEach(async () => {
  await settle();
  process.off("unhandledRejection", unhandled);
  expect(unhandled).not.toHaveBeenCalled();
});

describe("GET opportunities, paged", () => {
  it("starts the list before the count answers", async () => {
    let answer!: (v: unknown) => void;
    m.hit.mockImplementation(() => new Promise((done) => (answer = done)));
    const res = get("limit=5");
    await settle();
    expect(m.hit).toHaveBeenCalledTimes(1);
    expect(m.list).toHaveBeenCalledTimes(1);
    answer({ allowed: true, count: 1 });
    expect(await (await res).json()).toEqual(page);
  });

  it("429 when not allowed, also when the list read failed", async () => {
    m.hit.mockResolvedValue({ allowed: false, count: 301 });
    expect((await get("limit=5")).status).toBe(429);
    m.list.mockRejectedValue(new Error("db"));
    expect((await get("limit=5")).status).toBe(429);
  });

  it("a bad query is counted and reads no list: 400, or 429 past the limit", async () => {
    expect((await get("limit=0")).status).toBe(400);
    expect(m.hit).toHaveBeenCalledTimes(1);
    m.hit.mockResolvedValue({ allowed: false, count: 301 });
    expect((await get("limit=0")).status).toBe(429);
    expect(m.hit).toHaveBeenCalledTimes(2);
    expect(m.list).not.toHaveBeenCalled();
  });

  it("500 when the list, the count or both fail, with no rejection left over", async () => {
    m.list.mockRejectedValue(new Error("db"));
    expect((await get("limit=5")).status).toBe(500);
    m.hit.mockRejectedValue(new Error("db"));
    expect((await get("limit=5")).status).toBe(500);
    m.list.mockResolvedValue(page);
    expect((await get("limit=5")).status).toBe(500);
  });

  it("the list without paging parameters isn't counted", async () => {
    m.legacy.mockResolvedValue({ opportunities: [] });
    expect((await get("")).status).toBe(200);
    expect(m.hit).not.toHaveBeenCalled();
  });
});
