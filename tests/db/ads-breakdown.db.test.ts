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
    workspaceId: auth.ws, brandId: "ab-a", provider: "META_ADS", externalAccountId: "111", displayName: "Shop", scopes: ["ads_read"], connectedByUserId: "u1",
    encryptedCredentials: encryptCredentials({ accessToken: "EAAB.test" }), credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 365 * 86_400_000),
  } });
  const source = { workspaceId: auth.ws, brandId: "ab-a", kind: "META_ADS" as const, connectionId: conn.id, settings: { currency: "INR" } };
  await prisma.dataSource.create({ data: { ...source, externalId: "111", label: "Shop" } });
  await prisma.dataSource.create({ data: { ...source, externalId: "222", label: "Old", status: "OFF" } });
});
beforeEach(async () => {
  Object.assign(auth, { perms: new Set(["ads.read"]), brandId: "ab-a" });
  await prisma.transientEntry.deleteMany();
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
  expect(body).toMatchObject({ account: { label: "Shop" }, breakdown: { currency: "INR", reach: 8 } });
  await read();
  expect(asked).toHaveLength(4);
  expect(asked.every((u) => u.includes("/act_111/"))).toBe(true);
});

it("a brand without an account asks Meta nothing; ads.read is needed", async () => {
  auth.brandId = "ab-b";
  expect(await (await read()).json()).toEqual({ account: null, breakdown: null });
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
