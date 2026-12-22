import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/server/db/prisma";
import { encryptCredentials } from "@/server/crypto/credentials";
import { RETRY_WAITS_MS } from "@/server/data/google-call";
import { businessMorningCheck } from "@/server/data/google-business-check";
import { memoryAccess, readProbeConnection, runProbe } from "@/server/data/google-business-probe";
import { BUSINESS_DAYS_SOURCE } from "@/server/data/google-business-source";

/** The probe reads only in a read-only transaction and writes nothing, even when Google refuses the token; the morning check's counts. */
const B = "gp-a";
let ws: string;
const DAY = 86_400_000;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-google-business-probe" } })).id;
  await prisma.brand.create({ data: { id: B, workspaceId: ws, slug: B, displayName: "A" } });
  await prisma.integrationConnection.create({
    data: { workspaceId: ws, brandId: B, provider: "GOOGLE_BUSINESS", externalAccountId: "accounts/1/locations/2", displayName: "Shop", scopes: [],
      encryptedCredentials: encryptCredentials({ accessToken: "ya29.old", refreshToken: "rt" }), credentialKeyVersion: 1, connectedByUserId: "u1", tokenExpiresAt: new Date(Date.now() - DAY) },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("probe", () => {
  it("a transaction that doesn't say read-only stops before any other statement", async () => {
    const findFirst = vi.fn();
    const tx = { $executeRaw: vi.fn(), $queryRaw: vi.fn(async () => [{ transaction_read_only: "off" }]), integrationConnection: { findFirst } };
    const db = { $transaction: async (f: (t: typeof tx) => unknown) => f(tx) } as unknown as Parameters<typeof readProbeConnection>[0];
    await expect(readProbeConnection(db, B)).rejects.toThrow(/read-only/);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("on Postgres: reads the connection read-only; two 401s renew in memory and write nothing", async () => {
    const conn = await readProbeConnection(prisma, B);
    expect(conn?.brandId).toBe(B);
    RETRY_WAITS_MS.splice(0, RETRY_WAITS_MS.length, 0, 0);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("GOOGLE_CLIENT_ID", "id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "secret");
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: unknown, init: RequestInit) => {
      seen.push((init.headers as Record<string, string>).authorization);
      return new Response("{}", { status: 401 });
    }));
    const refresh = vi.fn(async () => ({ credentials: { accessToken: "ya29.new", refreshToken: "rt" }, tokenExpiresAt: null }));
    const before = await prisma.integrationConnection.findFirstOrThrow({ where: { brandId: B } });
    const audits = await prisma.auditEvent.count();
    const lines: string[] = [];
    await runProbe(memoryAccess(conn!, refresh), conn!.externalAccountId, "2026-12-22", (l) => lines.push(l));
    expect(seen.slice(0, 2)).toEqual(["Bearer ya29.old", "Bearer ya29.new"]);
    expect(lines[0]).toMatch(/^reviews page 1: failed unauthenticated_after_renew/);
    expect(JSON.stringify(lines)).not.toContain("ya29");
    const after = await prisma.integrationConnection.findFirstOrThrow({ where: { brandId: B } });
    expect([after.updatedAt, after.encryptedCredentials, after.status]).toEqual([before.updatedAt, before.encryptedCredentials, before.status]);
    expect(await prisma.auditEvent.count()).toBe(audits);
    vi.unstubAllEnvs();
  });
});

describe("morning check", () => {
  it("counts what is kept past the line, and lists each source's state", async () => {
    const old = new Date(Date.now() - 29 * DAY);
    await prisma.googleReview.create({ data: { workspaceId: ws, brandId: B, locationId: "accounts/1/locations/2", reviewId: "r", rating: 1, createTime: old, updateTime: old } });
    await prisma.analyticsDay.create({ data: { workspaceId: ws, brandId: B, source: BUSINESS_DAYS_SOURCE, accountId: "accounts/1/locations/2", day: new Date(`${old.toISOString().slice(0, 10)}T00:00:00Z`), readAt: old, data: {} } });
    await prisma.dataSource.create({ data: { workspaceId: ws, brandId: B, kind: "GOOGLE_BUSINESS", externalId: "accounts/1/locations/2", settings: { copySyncedAt: "2026-12-22T00:00:00.000Z" }, lastResult: { okAt: "2026-12-22T00:00:00.000Z", reason: null } } });
    const r = await businessMorningCheck();
    expect(r.keptTooLong).toEqual({ reviews: 1, days: 1, alerts: 0, audits: 0 });
    expect(r.sources).toEqual([expect.objectContaining({ brandId: B, status: "ACTIVE", okAt: "2026-12-22T00:00:00.000Z", copySyncedAt: "2026-12-22T00:00:00.000Z" })]);
  });
});
