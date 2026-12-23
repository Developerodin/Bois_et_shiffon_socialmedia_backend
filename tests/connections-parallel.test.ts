import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ integrationConnection: { findMany: vi.fn() }, brandProfile: { findFirst: vi.fn() } }));
const m = vi.hoisted(() => ({ authorize: vi.fn(), kick: vi.fn(), scopes: vi.fn(), off: vi.fn(), shown: vi.fn(), source: vi.fn(), running: vi.fn() }));

vi.mock("@/server/db/prisma", () => ({ prisma: db }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: m.authorize }));
vi.mock("@/server/jobs/runner", () => ({ kickIfDue: m.kick, kickRunner: vi.fn() }));
vi.mock("@/server/integrations/linkedin-open", () => ({ linkedinConnectScopes: m.scopes }));
vi.mock("@/server/services/x-allowed", async (orig) => ({ ...(await orig<object>()), channelsOff: m.off }));
vi.mock("@/server/integrations/meta-ads", async (orig) => ({ ...(await orig<object>()), shownMetaAdAccount: m.shown }));
vi.mock("@/server/catalog/sync", async (orig) => ({ ...(await orig<object>()), catalogSource: m.source, catalogSyncRunning: m.running }));

import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/route";

/** Which reads GET connections starts together, and which only when their rows are shown. */
const at = new Date("2026-12-01T10:00:00Z");
const row = (id: string, provider: string) => ({ id, provider, displayName: provider, status: "ACTIVE", lastError: null, tokenExpiresAt: null, createdAt: at, updatedAt: at, metadata: null });
const as = (perms: string[]) => m.authorize.mockResolvedValue({ workspaceId: "w1", brandId: "b1", userId: "u1", perms: new Set(perms) });
const get = () => GET(new Request("http://x/api"), { params: Promise.resolve({ workspaceId: "w1", brandId: "b1" }) });
const settle = () => new Promise((r) => setTimeout(r));
const first = [m.kick, db.integrationConnection.findMany, m.scopes, m.off];
const shopReads = [m.source, db.brandProfile.findFirst, m.running];

beforeEach(() => {
  vi.resetAllMocks();
  as(["brand.read", "integrations.manage"]);
  m.kick.mockResolvedValue(undefined);
  db.integrationConnection.findMany.mockResolvedValue([row("c1", "META_ADS"), row("c2", "SHOPIFY")]);
  m.scopes.mockResolvedValue(null);
  m.off.mockResolvedValue(() => false);
  m.shown.mockResolvedValue({ connectionId: "c1" });
  m.source.mockResolvedValue({ source: "SHOPIFY", shop: row("c2", "SHOPIFY") });
  db.brandProfile.findFirst.mockResolvedValue(null);
  m.running.mockResolvedValue(true);
});

describe("GET connections, reads together", () => {
  it("starts the four first reads before any of them answers", async () => {
    const answers: (() => void)[] = [];
    const later = (value: unknown) => () => new Promise((done) => answers.push(() => done(value)));
    m.kick.mockImplementation(later(undefined));
    db.integrationConnection.findMany.mockImplementation(later([]));
    m.scopes.mockImplementation(later(null));
    m.off.mockImplementation(later(() => false));
    const res = get();
    await settle();
    for (const f of first) expect(f).toHaveBeenCalled();
    answers.forEach((a) => a());
    expect((await res).status).toBe(200);
  });

  it("then the Meta and Shopify reads together, with the same answer as one by one", async () => {
    let answer!: (v: unknown) => void;
    m.shown.mockImplementation(() => new Promise((done) => (answer = done)));
    const res = get();
    await settle();
    for (const f of [m.shown, ...shopReads]) expect(f).toHaveBeenCalledTimes(1);
    answer({ connectionId: "c1" });
    const { connections } = await (await res).json();
    expect(connections[0]).toMatchObject({ id: "c1", inAnalytics: true });
    expect(connections[1]).toMatchObject({ id: "c2", syncRunning: true });
  });

  it("each conditional read only when its row is shown", async () => {
    db.integrationConnection.findMany.mockResolvedValue([row("c3", "INSTAGRAM")]);
    await get();
    for (const f of [m.shown, ...shopReads]) expect(f).not.toHaveBeenCalled();
    db.integrationConnection.findMany.mockResolvedValue([row("c1", "META_ADS")]);
    await get();
    expect(m.shown).toHaveBeenCalledTimes(1);
    for (const f of shopReads) expect(f).not.toHaveBeenCalled();
    db.integrationConnection.findMany.mockResolvedValue([row("c2", "SHOPIFY")]);
    await get();
    expect(m.shown).toHaveBeenCalledTimes(1);
    for (const f of shopReads) expect(f).toHaveBeenCalledTimes(1);
  });

  it("rows hidden from someone who can't manage connections start none of them", async () => {
    as(["brand.read", "inbox.read"]);
    expect((await (await get()).json()).connections).toEqual([]);
    for (const f of [m.shown, ...shopReads]) expect(f).not.toHaveBeenCalled();
  });

  it("without the permission nothing is read: 403", async () => {
    as(["brand.read"]);
    expect((await get()).status).toBe(403);
    for (const f of first) expect(f).not.toHaveBeenCalled();
  });

  it("a failed queue check changes nothing", async () => {
    m.kick.mockRejectedValue(new Error("db"));
    expect((await get()).status).toBe(200);
  });
});
