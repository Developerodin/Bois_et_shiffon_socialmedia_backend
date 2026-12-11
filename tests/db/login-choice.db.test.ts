import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: async () => {} }));
vi.mock("@/auth", () => ({ auth: async () => (session.userId ? { user: { id: session.userId } } : null) }));

import { GET as callback } from "@/app/api/v1/integrations/[provider]/callback/route";
import { POST as complete } from "@/app/api/v1/integrations/[provider]/complete/route";
import { GET as connections } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/route";
import { DELETE, GET, POST } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/login/route";
import { hashToken } from "@/server/auth/tokens";
import { decryptCredentials, encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { putTransient } from "@/server/db/transient";
import type { OAuthProvider } from "@/server/integrations/providers";
import { createConnectState, saveConnections } from "@/server/services/connections";
import { CLEAR_LOGIN_JOB, clearLogin } from "@/server/services/login-choice";
import { addMember, settingsWorkspace } from "./settings-helpers";

/**
 * Choosing the accounts of a login (Meta Ads for the common rules, then each other provider), against Postgres and
 * through the real routes and permissions: only the providers (fetch) and the signed-in user are stubbed. The logins'
 * tokens are checked to be in no answer and no redirect.
 */
const TOKEN = "EAABpersonaltoken0123456789abcdef";
const OLD = "EAABoldtoken0123456789abcdef";
const SYSTEM = "EAABsystemtoken0123456789abcdef";
let w: Awaited<ReturnType<typeof settingsWorkspace>>;
let other = ""; // another person who manages connections in the same workspace
let brand2 = "";
const DAY = 86_400_000;

type Account = { id: string; name: string; currency: string; timezone_name: string; account_status: number; business?: { id: string; name: string } };
const account = (id: string, name = `Ads ${id}`): Account => ({ id, name, currency: "EUR", timezone_name: "Europe/Paris", account_status: 1 });
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

/** Meta answering a login that sees `accounts`. `gate`: the first token exchange waits for it. */
function meta(accounts: Account[], gate?: Promise<void>) {
  const f = vi.fn(async (url: string) => {
    const path = new URL(url).pathname.replace("/v23.0", "");
    if (path === "/oauth/access_token") {
      await gate;
      return json({ access_token: TOKEN, expires_in: 60 * 86_400 });
    }
    if (path === "/me/permissions") return json({ data: [{ permission: "ads_read", status: "granted" }] });
    if (path === "/me/adaccounts") return json({ data: accounts });
    throw new Error(`unexpected ${path}`);
  });
  vi.stubGlobal("fetch", f);
  return f;
}

const answers: string[] = [];
const read = async (res: Response) => {
  const text = await res.text();
  answers.push(text, res.headers.get("location") ?? "");
  return { status: res.status, body: text ? JSON.parse(text) : null };
};
const start = (over: { userId?: string; client?: "web" | "mobile"; provider?: OAuthProvider } = {}) =>
  createConnectState({ workspaceId: w.ws, brandId: w.brandId, userId: over.userId ?? w.owner.id, provider: over.provider ?? "META_ADS", client: over.client });
const arrive = async (state: string, slug = "meta_ads") => {
  const res = await callback(new Request(`http://x/api/v1/integrations/${slug}/callback?state=${state}&code=c`), { params: Promise.resolve({ provider: slug }) });
  answers.push(res.headers.get("location")!);
  return new URL(res.headers.get("location")!).searchParams;
};
const params = (brandId = w.brandId) => ({ params: Promise.resolve({ workspaceId: w.ws, brandId }) });
const url = (state: string) => `http://x/login?state=${state}`;
const list = async (state: string, brandId?: string) => read(await GET(new Request(url(state)), params(brandId)));
const cancel = async (state: string, brandId?: string) => read(await DELETE(new Request(url(state), { method: "DELETE" }), params(brandId)));
type Off = { id: string; updatedAt: string };
const save = async (state: string, accountIds: string[], disconnect: Off[] = [], brandId?: string, analytics?: string) =>
  read(await POST(new Request("http://x/login", { method: "POST", body: JSON.stringify({ state, accountIds, disconnect, analytics }) }), params(brandId)));
/** A login that has come back from Meta and waits for its choice. */
const pending = async (accounts: Account[], over: { userId?: string } = {}) => {
  meta(accounts);
  const state = await start(over);
  expect((await arrive(state)).get("connectLogin")).toBe(state);
  return state;
};
const row = (state: string) => prisma.oAuthStateTransaction.findUniqueOrThrow({ where: { stateHash: hashToken(state) } });
const connect = (ids: string[], token = OLD, expires: Date | null = new Date(Date.now() + 30 * DAY), userId = w.owner.id) =>
  saveConnections({
    workspaceId: w.ws, brandId: w.brandId, provider: "META_ADS", userId,
    accounts: ids.map((id) => ({ externalAccountId: id, displayName: `Ads ${id}`, credentials: { accessToken: token }, tokenExpiresAt: expires, scopes: ["ads_read"] })),
  });
/** Every Meta Ads account of the brand: id → its token, or null once disconnected. */
const state = async () =>
  Object.fromEntries(
    (await prisma.integrationConnection.findMany({ where: { brandId: w.brandId }, orderBy: { externalAccountId: "asc" } }))
      .map((c) => [c.externalAccountId, c.status === "REVOKED" ? null : decryptCredentials<{ accessToken: string }>(c.encryptedCredentials!).accessToken]),
  );
/** What the page sends for accounts it showed as connected and the person unticked. */
const unticked = (body: { accounts: { id: string; connection: { updatedAt: string } | null }[] }, ids: string[]): Off[] =>
  body.accounts.filter((a) => ids.includes(a.id)).map((a) => ({ id: a.id, updatedAt: a.connection!.updatedAt }));
const ids = (n: number) => Array.from({ length: n }, (_, i) => `act_${i + 1}`);

beforeAll(async () => {
  vi.stubEnv("META_APP_ID", "app");
  vi.stubEnv("META_APP_SECRET", "shh");
  vi.stubEnv("GOOGLE_CLIENT_ID", "g");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "shh");
  w = await settingsWorkspace("w-meta-login");
  other = (await addMember(w.ws, w.roles, "other@x.test", "admin")).user.id;
  brand2 = (await prisma.brand.create({ data: { workspaceId: w.ws, slug: "second", displayName: "Second" } })).id;
});
beforeEach(async () => {
  session.userId = w.owner.id;
  answers.length = 0;
  for (const t of [prisma.integrationConnection, prisma.oAuthStateTransaction, prisma.auditEvent, prisma.contentItem, prisma.dataSource, prisma.rateLimitBucket, prisma.job]) await (t as typeof prisma.job).deleteMany({});
});
afterEach(() => {
  for (const a of answers) for (const t of [TOKEN, OLD, SYSTEM, "PAGETOKEN", "REFRESHTOKEN"]) expect(a).not.toContain(t);
  vi.unstubAllGlobals();
});

describe("after the login", () => {
  it("connects nothing, keeps the login encrypted and opens the chooser; names stay out of the URL", async () => {
    const s = await pending([account("act_1", "Secret Client"), account("act_2")]);
    expect(await state()).toEqual({});
    const r = await row(s);
    expect(r.codeVerifier).toMatch(/^v1:/);
    expect(r.codeVerifier).not.toContain(TOKEN);
    const left = r.expiresAt.getTime() - Date.now();
    expect(left).toBeGreaterThan(9 * 60_000);
    expect(left).toBeLessThanOrEqual(10 * 60_000);
    expect(answers.join()).not.toContain("Secret");
  });

  it("lists name, id, currency and what is connected, without using the login up", async () => {
    await connect(["act_2"]);
    const s = await pending([account("act_1", "Shop"), { ...account("act_2", "Shop"), business: { id: "9", name: "Bois SAS" } }]);
    for (let i = 0; i < 2; i++) {
      const { status, body } = await list(s);
      expect(status).toBe(200);
      expect(body).toEqual({
        max: 50,
        analytics: null,
        keep: null,
        others: [],
        accounts: [
          { id: "act_1", name: "Shop", detail: "EUR", group: null, note: null, selected: false, connection: null },
          { id: "act_2", name: "Shop", detail: "EUR", group: "Bois SAS", note: null, selected: true, connection: { updatedAt: expect.any(String), scheduled: 0 } },
        ],
      });
    }
  });

  it("an account Meta keeps running with a payment due is listed and says so", async () => {
    const s = await pending([account("act_1"), { ...account("act_2"), account_status: 9 }, { ...account("act_3"), account_status: 3 }]);
    expect((await list(s)).body.accounts.map((a: { id: string; note: string | null }) => [a.id, a.note])).toEqual([["act_1", null], ["act_2", "Payment due in Meta"]]);
  });

  it("a repeated callback lands on the same chooser, also long after the first", async () => {
    const s = await pending([account("act_1"), account("act_2")]);
    await prisma.oAuthStateTransaction.update({ where: { stateHash: hashToken(s) }, data: { consumedAt: new Date(Date.now() - 5 * 60_000) } });
    const f = meta([]);
    expect((await arrive(s)).get("connectLogin")).toBe(s);
    expect(f).not.toHaveBeenCalled();
    expect((await list(s)).body.accounts).toHaveLength(2);
  });

  it("a repeat while the first callback is still exchanging waits for it; the code is exchanged once", async () => {
    let open!: () => void;
    const f = meta([account("act_1"), account("act_2")], new Promise<void>((r) => (open = r)));
    const s = await start();
    const first = arrive(s);
    await vi.waitFor(() => expect(f).toHaveBeenCalled());
    const second = arrive(s);
    await new Promise((r) => setTimeout(r, 200));
    open();
    expect((await first).get("connectLogin")).toBe(s);
    expect((await second).get("connectLogin")).toBe(s);
    expect(f.mock.calls.filter(([u]) => u.includes("/me/adaccounts"))).toHaveLength(1);
  });

  it("someone else's callback with this state is refused", async () => {
    const s = await pending([account("act_1"), account("act_2")]);
    session.userId = other;
    const q = await arrive(s);
    expect(q.get("connectLogin")).toBeNull();
    expect(q.get("connectError")).toContain("expired or was already used");
  });

  it("the phone app's complete route still saves every account at once, and refuses more than 50", async () => {
    const finish = async (s: string) => read(await complete(new Request("http://x", { method: "POST", body: JSON.stringify({ state: s, code: "c" }) }), { params: Promise.resolve({ provider: "meta_ads" }) }));
    meta(ids(3).map((i) => account(i)));
    expect((await finish(await start({ client: "mobile" }))).body.connected).toHaveLength(3);
    meta(ids(51).map((i) => account(i)));
    const refused = await finish(await start({ client: "mobile" }));
    expect(refused).toMatchObject({ status: 502, body: { detail: expect.stringContaining("can see 51 ad accounts") } });
    expect(Object.keys(await state())).toHaveLength(3);
  });
});

describe("saving the choice", () => {
  it("connects only the ticked accounts, with the login's token and expiry, and writes the audit event", async () => {
    const s = await pending(ids(16).map((i) => account(i)));
    expect(await save(s, ["act_3", "act_7"])).toEqual({ status: 200, body: { connected: 2, kept: 0, disconnected: 0, cancelledPosts: 0 } });
    expect(await state()).toEqual({ act_3: TOKEN, act_7: TOKEN });
    const [c] = await prisma.integrationConnection.findMany({ where: { brandId: w.brandId } });
    expect(Math.round((c.tokenExpiresAt!.getTime() - Date.now()) / DAY)).toBe(60);
    expect(c).toMatchObject({ connectedByUserId: w.owner.id, scopes: ["ads_read"] });
    const audit = await prisma.auditEvent.findMany({ where: { workspaceId: w.ws } });
    expect(audit.map((a) => a.action)).toEqual(["integration.connected"]);
    expect(JSON.stringify(audit)).not.toContain(TOKEN);
    expect((await row(s)).codeVerifier).toBeNull();
  });

  it("reconnect: the unticked ones are disconnected, accounts this login can't see are untouched", async () => {
    await connect(["act_1", "act_2", "act_3", "act_unseen"]);
    const s = await pending(["act_1", "act_2", "act_3", "act_4"].map((i) => account(i)));
    const { body } = await list(s);
    expect((await save(s, ["act_1", "act_4"], unticked(body, ["act_2", "act_3"]))).body).toEqual({ connected: 2, kept: 0, disconnected: 2, cancelledPosts: 0 });
    expect(await state()).toEqual({ act_1: TOKEN, act_2: null, act_3: null, act_4: TOKEN, act_unseen: OLD });
    expect(await prisma.integrationConnection.count({ where: { status: "REVOKED", encryptedCredentials: { not: null } } })).toBe(0);
    expect(await prisma.auditEvent.count({ where: { action: "integration.disconnected", actorUserId: w.owner.id } })).toBe(2);
  });

  it("an account someone else connected after the list was read stays connected", async () => {
    const s = await pending([account("act_1"), account("act_2")]);
    await list(s);
    await connect(["act_2"], OLD, undefined, other);
    expect((await save(s, ["act_1"])).status).toBe(200);
    expect(await state()).toEqual({ act_1: TOKEN, act_2: OLD });
  });

  it("one someone else reconnected after the list was read: nothing is saved, and the list can be read again", async () => {
    await connect(["act_1", "act_2"]);
    const s = await pending([account("act_1"), account("act_2")]);
    const { body } = await list(s);
    await new Promise((r) => setTimeout(r, 5));
    await connect(["act_2"], SYSTEM, null, other);
    const refused = await save(s, ["act_1"], unticked(body, ["act_2"]));
    expect(refused).toMatchObject({ status: 409, body: { detail: expect.stringContaining("changed") } });
    expect(await state()).toEqual({ act_1: OLD, act_2: SYSTEM });
    // Still there: the person looks again and saves.
    const again = await list(s);
    expect((await save(s, ["act_1"], unticked(again.body, ["act_2"]))).status).toBe(200);
    expect(await state()).toEqual({ act_1: TOKEN, act_2: null });
  });

  it("one someone else already disconnected is left as it is", async () => {
    await connect(["act_1", "act_2"]);
    const s = await pending([account("act_1"), account("act_2")]);
    const { body } = await list(s);
    await prisma.integrationConnection.updateMany({ where: { externalAccountId: "act_2" }, data: { status: "REVOKED", encryptedCredentials: null } });
    expect((await save(s, ["act_1"], unticked(body, ["act_2"]))).body).toEqual({ connected: 1, kept: 0, disconnected: 0, cancelledPosts: 0 });
  });

  it("an account on a working system user token keeps it when ticked", async () => {
    await connect(["act_1"], SYSTEM, null);
    const s = await pending([account("act_1"), account("act_2")]);
    expect((await save(s, ["act_1", "act_2"])).body).toEqual({ connected: 1, kept: 1, disconnected: 0, cancelledPosts: 0 });
    expect(await state()).toEqual({ act_1: SYSTEM, act_2: TOKEN });
  });

  it("ids not in the list are refused, to connect and to disconnect, and the login stays usable", async () => {
    await connect(["act_unseen"]);
    const s = await pending([account("act_1"), account("act_2")]);
    const now = new Date().toISOString();
    expect((await save(s, ["act_1", "act_999"])).status).toBe(422);
    expect((await save(s, ["act_1"], [{ id: "act_unseen", updatedAt: now }])).status).toBe(422);
    expect((await save(s, ["act_1"], [{ id: "act_1", updatedAt: now }])).status).toBe(422);
    expect((await save(s, ["act_1"], [{ id: "act_2", updatedAt: now }, { id: "act_2", updatedAt: now }])).status).toBe(422);
    expect((await save(s, [])).status).toBe(422);
    expect(await state()).toEqual({ act_unseen: OLD });
    expect((await save(s, ["act_1"])).status).toBe(200);
  });

  it("a login that sees more than 50 works; more than 50 chosen is refused", async () => {
    const s = await pending(ids(60).map((i) => account(i)));
    expect((await list(s)).body.accounts).toHaveLength(60);
    expect(await save(s, ids(51))).toMatchObject({ status: 422, body: { detail: expect.stringContaining("50") } });
    expect((await save(s, ids(50))).body.connected).toBe(50);
  });

  it("a double submit saves once", async () => {
    const s = await pending([account("act_1"), account("act_2")]);
    const both = await Promise.all([save(s, ["act_1"]), save(s, ["act_2"])]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 410]);
    expect(Object.keys(await state())).toHaveLength(1);
    expect(await prisma.auditEvent.count({ where: { action: "integration.connected" } })).toBe(1);
  });

  it("a save that fails changes nothing and can be pressed again; its error is logged without the token", async () => {
    await connect(["act_1", "act_2"]);
    const s = await pending([account("act_1"), account("act_2")]);
    const { body } = await list(s);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await prisma.$executeRaw`CREATE FUNCTION refuse_audit() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'down'; END $$ LANGUAGE plpgsql`;
    await prisma.$executeRaw`CREATE TRIGGER refuse_audit BEFORE INSERT ON "AuditEvent" FOR EACH ROW WHEN (NEW.action = 'integration.connected') EXECUTE FUNCTION refuse_audit()`;
    try {
      expect((await save(s, ["act_1"], unticked(body, ["act_2"]))).status).toBe(500);
    } finally {
      await prisma.$executeRaw`DROP FUNCTION refuse_audit() CASCADE`;
    }
    expect(await state()).toEqual({ act_1: OLD, act_2: OLD });
    expect(logged).toHaveBeenCalled();
    expect(JSON.stringify(logged.mock.calls)).not.toContain(TOKEN);
    logged.mockRestore();
    expect((await save(s, ["act_1"], unticked(body, ["act_2"]))).status).toBe(200);
    expect(await state()).toEqual({ act_1: TOKEN, act_2: null });
  });
});

describe("which account Analytics shows", () => {
  const sources = async () => (await prisma.dataSource.findMany({ where: { brandId: w.brandId, kind: "META_ADS" }, orderBy: { externalId: "asc" } })).map((s) => [s.externalId, s.status]);

  it("is the one marked among the ticked, and the list says it next time; another one later switches it", async () => {
    const all = [account("act_1"), account("act_2"), account("act_3")];
    const s = await pending(all);
    expect((await save(s, ["act_1", "act_2"], [], undefined, "act_2")).body).toEqual({ connected: 2, kept: 0, disconnected: 0, cancelledPosts: 0, analytics: true });
    expect(await sources()).toEqual([["act_2", "ACTIVE"]]);
    const again = await pending(all);
    expect((await list(again)).body.analytics).toBe("act_2");
    await save(again, ["act_1", "act_2"], [], undefined, "act_1");
    expect(await sources()).toEqual([["act_1", "ACTIVE"], ["act_2", "OFF"]]);
  });

  it("the same one again keeps its history and queues nothing more", async () => {
    await save(await pending([account("act_1"), account("act_2")]), ["act_1", "act_2"], [], undefined, "act_1");
    await prisma.dataSource.updateMany({ data: { syncedThrough: new Date("2026-12-01") } });
    const jobs = await prisma.job.count({ where: { type: "data.sync" } });
    expect(jobs).toBe(1);
    expect((await save(await pending([account("act_1"), account("act_2")]), ["act_1", "act_2"], [], undefined, "act_1")).body.analytics).toBe(true);
    expect((await prisma.dataSource.findFirstOrThrow()).syncedThrough).toEqual(new Date("2026-12-01"));
    expect(await prisma.job.count({ where: { type: "data.sync" } })).toBe(jobs);
  });

  it("not sent (an older page): nothing is set; one that isn't ticked is refused and nothing is saved", async () => {
    const s = await pending([account("act_1"), account("act_2")]);
    expect((await save(s, ["act_1"], [], undefined, "act_2")).status).toBe(422);
    expect(await state()).toEqual({});
    expect((await save(s, ["act_1"])).body).toEqual({ connected: 1, kept: 0, disconnected: 0, cancelledPosts: 0 });
    expect(await sources()).toEqual([]);
  });

  it("Meta doesn't answer after the save: the accounts stay connected and the answer says Analytics isn't set", async () => {
    const s = await pending([account("act_1"), account("act_2")]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    expect(await save(s, ["act_1", "act_2"], [], undefined, "act_1")).toMatchObject({ status: 200, body: { connected: 2, analytics: false } });
    expect(await state()).toEqual({ act_1: TOKEN, act_2: TOKEN });
    expect(await sources()).toEqual([]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
    warn.mockRestore();
  });

  it("a login with one account and no other connected sets it at once; if that fails, Connections asks which one", async () => {
    meta([account("act_1")]);
    expect((await arrive(await start())).get("pick")).toBeNull();
    expect(await sources()).toEqual([["act_1", "ACTIVE"]]);
    await prisma.dataSource.deleteMany({});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = meta([account("act_1")]);
    const real = f.getMockImplementation()!;
    let reads = 0;
    f.mockImplementation(async (url: string) => (url.includes("/me/adaccounts") && ++reads > 1 ? new Response("{}", { status: 500 }) : real(url)));
    const q = await arrive(await start());
    expect([q.get("connected"), q.get("pick")]).toEqual(["Meta Ads", "META_ADS"]);
    warn.mockRestore();
  });

  it("an account this login can't see is offered to keep while it is connected, not once it is disconnected; not sent, it stays", async () => {
    await save(await pending([account("act_1"), account("act_2")]), ["act_1"], [], undefined, "act_1");
    const other = [account("act_5"), account("act_6")];
    const s = await pending(other);
    expect((await list(s)).body).toMatchObject({ analytics: "act_1", keep: { id: "act_1", name: "Ads act_1" } });
    await prisma.dataSource.updateMany({ data: { syncedThrough: new Date("2026-12-01") } });
    expect((await save(s, ["act_5"])).body).toEqual({ connected: 1, kept: 0, disconnected: 0, cancelledPosts: 0 });
    expect(await sources()).toEqual([["act_1", "ACTIVE"]]);
    expect((await prisma.dataSource.findFirstOrThrow()).syncedThrough).toEqual(new Date("2026-12-01"));
    await prisma.integrationConnection.updateMany({ where: { externalAccountId: "act_1" }, data: { status: "ERROR" } }); // expired: still connected
    expect((await list(await pending(other))).body.keep).toMatchObject({ id: "act_1" });
    await prisma.integrationConnection.updateMany({ where: { externalAccountId: "act_1" }, data: { status: "REVOKED" } });
    expect((await list(await pending(other))).body).toMatchObject({ analytics: "act_1", keep: null });
    // In the login's own list there is nothing to keep apart.
    expect((await list(await pending([account("act_1"), account("act_5")]))).body).toMatchObject({ analytics: "act_1", keep: null });
  });

  it("a login with one account never replaces another one Analytics shows: Connections asks", async () => {
    await save(await pending([account("act_1"), account("act_2")]), ["act_1"], [], undefined, "act_1");
    await prisma.integrationConnection.updateMany({ data: { status: "REVOKED", encryptedCredentials: null } });
    meta([account("act_9")]);
    expect((await arrive(await start())).get("pick")).toBe("META_ADS");
    expect(await sources()).toEqual([["act_1", "ACTIVE"]]);
    // The same account connected again: nothing to ask.
    await prisma.integrationConnection.updateMany({ data: { status: "REVOKED", encryptedCredentials: null } });
    meta([account("act_1")]);
    expect((await arrive(await start())).get("pick")).toBeNull();
    expect(await sources()).toEqual([["act_1", "ACTIVE"]]);
  });

  it("who chose or switched it is recorded once, with the account before; the one already shown isn't asked about or recorded again", async () => {
    const all = [account("act_1"), account("act_2")];
    const records = async () => (await prisma.auditEvent.findMany({ where: { action: "analytics.ad_account.chosen" }, orderBy: { createdAt: "asc" } })).map((a) => [a.actorUserId, a.entityType, a.metadata]);
    const one = { kind: "META_ADS", accountId: "act_1", name: "Ads act_1", previous: null };
    await save(await pending(all), ["act_1", "act_2"], [], undefined, "act_1");
    expect(await records()).toEqual([[w.owner.id, "IntegrationConnection", one]]);
    const same = await pending(all);
    const f = meta([]);
    expect((await save(same, ["act_1", "act_2"], [], undefined, "act_1")).body.analytics).toBe(true);
    expect(f).not.toHaveBeenCalled();
    expect(await records()).toHaveLength(1);
    await save(await pending(all), ["act_1", "act_2"], [], undefined, "act_2");
    expect((await records())[1][2]).toEqual({ kind: "META_ADS", accountId: "act_2", name: "Ads act_2", previous: { accountId: "act_1", name: "Ads act_1" } });
  });

  it("the Connections list marks the account", async () => {
    await save(await pending([account("act_1"), account("act_2")]), ["act_1", "act_2"], [], undefined, "act_2");
    const { body } = await read(await connections(new Request("http://x/connections"), params()));
    expect(body.connections.map((c: { accountId: string; inAnalytics?: true }) => [c.accountId, c.inAnalytics])).toEqual(expect.arrayContaining([["act_1", undefined], ["act_2", true]]));
  });
});

describe("who may use the login, and for how long", () => {
  const refusedEverywhere = async (s: string, status: number, brandId?: string) => {
    expect((await list(s, brandId)).status).toBe(status);
    expect((await save(s, ["act_1"], [], brandId)).status).toBe(status);
  };

  it("another person, even one who manages connections, can't read, save or cancel it", async () => {
    const s = await pending([account("act_1"), account("act_2")]);
    session.userId = other;
    await refusedEverywhere(s, 410);
    await cancel(s);
    session.userId = w.owner.id;
    expect((await save(s, ["act_1"])).status).toBe(200);
  });

  it("another brand is refused", async () => {
    const s = await pending([account("act_1"), account("act_2")]);
    await refusedEverywhere(s, 410, brand2);
    await cancel(s, brand2);
    expect((await list(s)).status).toBe(200);
  });

  it("signed out → 401; an unknown login → 410", async () => {
    const s = await pending([account("act_1"), account("act_2")]);
    await refusedEverywhere("nope", 410);
    session.userId = "";
    await refusedEverywhere(s, 401);
  });

  it("expired and used logins are refused with what to do next", async () => {
    const s = await pending([account("act_1"), account("act_2")]);
    await prisma.oAuthStateTransaction.update({ where: { stateHash: hashToken(s) }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await refusedEverywhere(s, 410);
    expect((await list(s)).body.detail).toContain("Connect again");
    const used = await pending([account("act_1"), account("act_2")]);
    await save(used, ["act_1"]);
    await refusedEverywhere(used, 410);
    // Its callback again (the back button): what it connected, or that it was used.
    expect((await arrive(used)).get("connected")).toBe("Meta Ads");
    const cancelled = await pending([account("act_5"), account("act_6")]);
    await cancel(cancelled);
    await prisma.integrationConnection.deleteMany({});
    expect((await arrive(cancelled)).get("connectError")).toContain("already used");
  });

  it("a login before its callback (a PKCE verifier on the row) is never read as one", async () => {
    const s = await start();
    await prisma.oAuthStateTransaction.update({ where: { stateHash: hashToken(s) }, data: { codeVerifier: encryptCredentials("verifier") } });
    await refusedEverywhere(s, 410);
  });

  it("permission removed after the login → 403 and nothing is saved", async () => {
    const person = await addMember(w.ws, w.roles, `mid${Date.now()}@x.test`, "admin");
    session.userId = person.user.id;
    const s = await pending([account("act_1"), account("act_2")], { userId: person.user.id });
    await prisma.workspaceMember.update({ where: { workspaceId_userId: { workspaceId: w.ws, userId: person.user.id } }, data: { roleId: w.roles.viewer } });
    await refusedEverywhere(s, 403);
    expect(await state()).toEqual({});
  });

  it("cancel changes no connection and drops the token", async () => {
    await connect(["act_1"]);
    const s = await pending([account("act_1"), account("act_2")]);
    expect((await cancel(s)).status).toBe(204);
    expect((await row(s)).codeVerifier).toBeNull();
    expect(await state()).toEqual({ act_1: OLD });
    await refusedEverywhere(s, 410);
    expect((await cancel(s)).status).toBe(204);
  });

  it("an abandoned login's token is cleared by its job once it expired, not before", async () => {
    const s = await pending([account("act_1"), account("act_2")]);
    const job = await prisma.job.findFirstOrThrow({ where: { type: CLEAR_LOGIN_JOB } });
    expect(job.runAt.getTime()).toBeGreaterThan((await row(s)).expiresAt.getTime());
    expect(JSON.stringify(job.payload)).not.toContain(s);
    await clearLogin(job.payload);
    expect((await list(s)).status).toBe(200);
    await prisma.oAuthStateTransaction.update({ where: { stateHash: hashToken(s) }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await clearLogin(job.payload);
    expect((await row(s)).codeVerifier).toBeNull();
  });
});

describe("one account and nothing else connected: nothing to choose", () => {
  it("is connected at once, its name out of the URL, and its token isn't kept on the login", async () => {
    meta([account("act_1", "Secret Client")]);
    const s = await start();
    const q = await arrive(s);
    expect([q.get("connected"), q.get("connectLogin")]).toEqual(["Meta Ads", null]);
    expect(answers.join()).not.toContain("Secret");
    expect(await state()).toEqual({ act_1: TOKEN });
    expect((await row(s)).codeVerifier).toBeNull();
    expect((await list(s)).status).toBe(410);
    // The same callback again says the same.
    expect((await arrive(s)).get("connected")).toBe("Meta Ads");
    expect(await prisma.integrationConnection.count()).toBe(1);
  });

  it("the same account again refreshes its login; a system user token is still kept", async () => {
    await connect(["act_1"]);
    meta([account("act_1")]);
    expect((await arrive(await start())).get("connected")).toBe("Meta Ads");
    expect(await state()).toEqual({ act_1: TOKEN });
    await connect(["act_1"], SYSTEM, null);
    await arrive(await start());
    expect(await state()).toEqual({ act_1: SYSTEM });
  });

  it("opens the list when another account is connected, and once that one is disconnected it doesn't", async () => {
    await connect(["act_2"]);
    const s = await pending([account("act_1")]);
    expect((await list(s)).body).toMatchObject({ others: ["Ads act_2"], accounts: [{ id: "act_1", selected: false }] });
    await prisma.integrationConnection.updateMany({ data: { status: "REVOKED", encryptedCredentials: null } });
    meta([account("act_1")]);
    expect((await arrive(await start())).get("connected")).toBe("Meta Ads");
  });
});

describe("the other providers", () => {
  /** Google's and Facebook's answers by host and path. */
  const answer = (routes: Record<string, unknown>) =>
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const u = new URL(url);
      const key = u.host + u.pathname;
      if (!(key in routes)) throw new Error(`unexpected ${key}`);
      return json(routes[key]);
    }));
  const google = (scope: string) => ({ "oauth2.googleapis.com/token": { access_token: TOKEN, refresh_token: "REFRESHTOKEN", expires_in: 3600, scope } });
  const pages = (n: number) =>
    answer({
      "graph.facebook.com/v23.0/oauth/access_token": { access_token: TOKEN },
      "graph.facebook.com/v23.0/me/accounts": { data: Array.from({ length: n }, (_, i) => ({ id: `p${i + 1}`, name: "Shop", access_token: `PAGETOKEN${i + 1}` })) },
    });
  const channels = (n: number) =>
    answer({
      ...google("https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly"),
      "www.googleapis.com/youtube/v3/channels": { items: Array.from({ length: n }, (_, i) => ({ id: `UC${i + 1}`, snippet: { title: "Shop" } })) },
    });
  const place = (i: number, storefrontAddress?: object) => ({ name: `locations/${i}`, title: "Shop", storefrontAddress });
  const PARIS = { addressLines: ["1 rue A"], postalCode: "75001", locality: "Paris" };
  const places = (locations: object[]) =>
    answer({
      ...google("https://www.googleapis.com/auth/business.manage"),
      "mybusinessaccountmanagement.googleapis.com/v1/accounts": { accounts: [{ name: "accounts/1" }] },
      "mybusinessbusinessinformation.googleapis.com/v1/accounts/1/locations": { locations },
    });
  const come = async (provider: OAuthProvider) => {
    const s = await start({ provider });
    return { s, q: await arrive(s, provider.toLowerCase()) };
  };
  const waits = async (provider: OAuthProvider) => {
    const rows = () => prisma.integrationConnection.findMany({ where: { provider }, orderBy: { id: "asc" } });
    const before = await rows();
    const { s, q } = await come(provider);
    expect([q.get("connectLogin"), q.get("provider")]).toEqual([s, provider]);
    expect(await rows()).toEqual(before); // nothing connected or changed before the choice
    return s;
  };
  const credentials = async (id: string) => decryptCredentials<{ accessToken: string; refreshToken?: string }>((await prisma.integrationConnection.findFirstOrThrow({ where: { externalAccountId: id } })).encryptedCredentials!);
  const had = (provider: OAuthProvider, accounts: string[]) =>
    saveConnections({ workspaceId: w.ws, brandId: w.brandId, provider, userId: w.owner.id, accounts: accounts.map((id) => ({ externalAccountId: id, displayName: `Old ${id}`, credentials: { accessToken: OLD }, tokenExpiresAt: null, scopes: [] })) });
  /** A post scheduled to the connection of `account`. */
  const schedule = async (account: string, provider: OAuthProvider) => {
    const conn = await prisma.integrationConnection.findFirstOrThrow({ where: { externalAccountId: account } });
    const item = await prisma.contentItem.create({ data: { workspaceId: w.ws, brandId: w.brandId, channel: "FACEBOOK_POST", title: "Post", status: "SCHEDULED" } });
    await prisma.publicationAttempt.create({ data: { workspaceId: w.ws, brandId: w.brandId, contentItemId: item.id, contentVersionId: "v", packageHash: "h", connectionId: conn.id, provider, target: {}, runAt: new Date(Date.now() + DAY), createdByUserId: w.owner.id } });
    return item.id;
  };

  it("Facebook Pages: only the ticked Pages, each with its own token; the list says what a disconnect cancels", async () => {
    await had("META", ["p1", "p2"]);
    const post = await schedule("p2", "META");
    pages(3);
    const s = await waits("META");
    const { body } = await list(s);
    expect(body.max).toBe(50);
    expect([Object.hasOwn(body, "analytics"), Object.hasOwn(body, "keep")]).toEqual([false, false]);
    expect(body.accounts.map((a: { id: string; selected: boolean; connection: { scheduled: number } | null }) => [a.id, a.selected, a.connection?.scheduled])).toEqual([["p1", true, 0], ["p2", true, 1], ["p3", false, undefined]]);
    expect((await save(s, ["p1", "p3"], unticked(body, ["p2"]))).body).toEqual({ connected: 2, kept: 0, disconnected: 1, cancelledPosts: 1 });
    expect([(await credentials("p1")).accessToken, (await credentials("p3")).accessToken]).toEqual(["PAGETOKEN1", "PAGETOKEN3"]);
    expect((await prisma.integrationConnection.findFirstOrThrow({ where: { externalAccountId: "p3" } })).tokenExpiresAt).toBeNull();
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: post } })).status).toBe("APPROVED");
  });

  it("YouTube: only the ticked channels, with the refresh token and expiry", async () => {
    channels(3);
    const s = await waits("YOUTUBE");
    expect((await save(s, ["UC1", "UC3"])).body).toMatchObject({ connected: 2 });
    expect(await state()).toEqual({ UC1: TOKEN, UC3: TOKEN });
    expect((await credentials("UC3")).refreshToken).toBe("REFRESHTOKEN");
    const { tokenExpiresAt } = await prisma.integrationConnection.findFirstOrThrow({ where: { externalAccountId: "UC3" } });
    expect(tokenExpiresAt!.getTime() - Date.now()).toBeGreaterThan(50 * 60_000);
  });

  it("Google Business: one location, told apart by address; the other connected one is disconnected", async () => {
    const [one, two] = ["accounts/1/locations/1", "accounts/1/locations/2"];
    await had("GOOGLE_BUSINESS", [one]);
    places([place(1, PARIS), place(2)]);
    const s = await waits("GOOGLE_BUSINESS");
    const { body } = await list(s);
    expect(body).toMatchObject({ max: 1, others: [], accounts: [{ id: one, name: "Shop", detail: "1 rue A, 75001 Paris", selected: true }, { id: two, detail: null, selected: false }] });
    expect(await save(s, [one, two])).toMatchObject({ status: 422, body: { detail: "At most 1 can be connected." } });
    expect((await save(s, [two], unticked(body, [one]))).body).toMatchObject({ connected: 1, disconnected: 1 });
    expect(await state()).toEqual({ [one]: null, [two]: TOKEN });
  });

  it("Google Business: of several connected before, the one in use opens picked", async () => {
    const at = (i: number) => `accounts/1/locations/${i}`;
    await had("GOOGLE_BUSINESS", [at(1)]);
    await new Promise((r) => setTimeout(r, 5));
    await had("GOOGLE_BUSINESS", [at(2), at(9)]);
    places([place(2), place(1)]);
    const s = await waits("GOOGLE_BUSINESS");
    const { body } = await list(s);
    expect(body.accounts.map((a: { id: string; selected: boolean }) => [a.id, a.selected])).toEqual([[at(2), false], [at(1), true]]);
    expect(body.others).toEqual([`Old ${at(9)}`]);
  });

  it("Google Business: two lists open at once still leave one location connected", async () => {
    const [one, two] = ["accounts/1/locations/1", "accounts/1/locations/2"];
    places([place(1), place(2)]);
    const [first, second] = [await waits("GOOGLE_BUSINESS"), await waits("GOOGLE_BUSINESS")];
    expect((await save(first, [one])).status).toBe(200);
    expect((await save(second, [two])).status).toBe(409);
    expect(await state()).toEqual({ [one]: TOKEN });
    const { body } = await list(second);
    expect((await save(second, [two], unticked(body, [one]))).status).toBe(200);
    expect(await state()).toEqual({ [one]: null, [two]: TOKEN });
  });

  it.each([["META", () => pages(1), "p1", "PAGETOKEN1"], ["YOUTUBE", () => channels(1), "UC1", TOKEN], ["GOOGLE_BUSINESS", () => places([place(1, PARIS)]), "accounts/1/locations/1", TOKEN]] as const)("%s with one account connects it at once", async (provider, stub, id, token) => {
    stub();
    const { q } = await come(provider);
    expect([q.get("connected"), q.get("connectLogin")]).toEqual(["Shop", null]);
    expect(await state()).toEqual({ [id]: token });
  });

  it.each([["META", () => pages(2), ["p1", "p2"]], ["GOOGLE_BUSINESS", () => places([place(1), place(2)]), ["accounts/1/locations/1", "accounts/1/locations/2"]]] as const)("%s from the phone app still connects everything", async (provider, stub, all) => {
    stub();
    const s = await start({ provider, client: "mobile" });
    const res = await read(await complete(new Request("http://x", { method: "POST", body: JSON.stringify({ state: s, code: "c" }) }), { params: Promise.resolve({ provider: provider.toLowerCase() }) }));
    expect(res.status).toBe(200);
    expect(Object.keys(await state())).toEqual(all);
  });
});

describe("Google Ads and Search Console: what is still to pick", () => {
  it.each([["GOOGLE_ADS", "google_ads", "GOOGLE_ADS", "Google Ads"], ["GOOGLE", "google", "SEARCH_CONSOLE", "Google Analytics & Search Console"]] as const)("%s says so only while the brand has none", async (provider, slug, kind, connected) => {
    vi.stubEnv("GOOGLE_ADS_ENABLED", "true");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("oauth2.googleapis.com")) return json({ access_token: TOKEN, refresh_token: "REFRESHTOKEN", expires_in: 3600, scope: "https://www.googleapis.com/auth/adwords https://www.googleapis.com/auth/webmasters.readonly" });
      if (url.includes("userinfo")) return json({ sub: "1", email: "ads@shop.test" });
      if (url.includes("listAccessibleCustomers")) return json({ resourceNames: ["customers/1234567890"] });
      throw new Error(`unexpected ${new URL(url).host}`);
    }));
    const q = await arrive(await start({ provider }), slug);
    expect([q.get("connected"), q.get("pick"), q.get("connectLogin")]).toEqual([connected, provider, null]);
    expect(answers.join()).not.toContain("ads@shop.test"); // the login's email stays out of the URL
    const conn = await prisma.integrationConnection.findFirstOrThrow({ where: { provider } });
    const source = await prisma.dataSource.create({ data: { workspaceId: w.ws, brandId: w.brandId, kind, connectionId: conn.id, externalId: "x", label: "X", settings: {} } });
    // Google also has a website to choose: one of the two missing still asks.
    if (provider === "GOOGLE") {
      expect((await arrive(await start({ provider }), slug)).get("pick")).toBe(provider);
      await putTransient(`site-analytics:property:${w.brandId}`, { connectionId: conn.id, propertyId: "properties/1", name: "Site" }, DAY);
    }
    expect((await arrive(await start({ provider }), slug)).get("pick")).toBeNull();
    // Its login is disconnected: nothing reads it any more.
    const gone = await prisma.integrationConnection.create({ data: { workspaceId: w.ws, brandId: w.brandId, provider, externalAccountId: "old", displayName: "old@shop.test", status: "REVOKED", scopes: [], credentialKeyVersion: 1, connectedByUserId: w.owner.id } });
    await prisma.dataSource.update({ where: { id: source.id }, data: { connectionId: gone.id } });
    expect((await arrive(await start({ provider }), slug)).get("pick")).toBe(provider);
    // Or it expired: to be chosen again through this one.
    await prisma.integrationConnection.update({ where: { id: gone.id }, data: { status: "ERROR" } });
    expect((await arrive(await start({ provider }), slug)).get("pick")).toBe(provider);
    await prisma.dataSource.update({ where: { id: source.id }, data: { connectionId: conn.id, status: "OFF" } });
    expect((await arrive(await start({ provider }), slug)).get("pick")).toBe(provider);
  });
});
