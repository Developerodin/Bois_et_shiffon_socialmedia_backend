import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/auth", () => ({ auth: async () => (session.userId ? { user: { id: session.userId } } : null) }));

import { GET as callback } from "@/app/api/v1/integrations/[provider]/callback/route";
import { POST as complete } from "@/app/api/v1/integrations/[provider]/complete/route";
import { DELETE, GET, POST } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/integrations/meta-ads/login/route";
import { hashToken } from "@/server/auth/tokens";
import { decryptCredentials, encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { createConnectState, saveConnections } from "@/server/services/connections";
import { CLEAR_LOGIN_JOB, clearLogin } from "@/server/services/meta-ads-login";
import { addMember, settingsWorkspace } from "./settings-helpers";

/**
 * Choosing ad accounts after a Meta Ads login, against Postgres and through the real routes and permissions: only Meta
 * (fetch) and the signed-in user are stubbed. The login's token is checked to be in no answer and no redirect.
 */
const TOKEN = "EAABpersonaltoken0123456789abcdef";
const OLD = "EAABoldtoken0123456789abcdef";
const SYSTEM = "EAABsystemtoken0123456789abcdef";
let w: Awaited<ReturnType<typeof settingsWorkspace>>;
let other = ""; // another person who manages connections in the same workspace
let brand2 = "";
const DAY = 86_400_000;

type Account = { id: string; name: string; currency: string; timezone_name: string; account_status: number };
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
const start = (over: { userId?: string; client?: "web" | "mobile" } = {}) =>
  createConnectState({ workspaceId: w.ws, brandId: w.brandId, userId: over.userId ?? w.owner.id, provider: "META_ADS", client: over.client });
const arrive = async (state: string) => {
  const res = await callback(new Request(`http://x/api/v1/integrations/meta_ads/callback?state=${state}&code=c`), { params: Promise.resolve({ provider: "meta_ads" }) });
  answers.push(res.headers.get("location")!);
  return new URL(res.headers.get("location")!).searchParams;
};
const params = (brandId = w.brandId) => ({ params: Promise.resolve({ workspaceId: w.ws, brandId }) });
const url = (state: string) => `http://x/login?state=${state}`;
const list = async (state: string, brandId?: string) => read(await GET(new Request(url(state)), params(brandId)));
const cancel = async (state: string, brandId?: string) => read(await DELETE(new Request(url(state), { method: "DELETE" }), params(brandId)));
type Off = { id: string; updatedAt: string };
const save = async (state: string, accountIds: string[], disconnect: Off[] = [], brandId?: string) =>
  read(await POST(new Request("http://x/login", { method: "POST", body: JSON.stringify({ state, accountIds, disconnect }) }), params(brandId)));
/** A login that has come back from Meta and waits for its choice. */
const pending = async (accounts: Account[], over: { userId?: string } = {}) => {
  meta(accounts);
  const state = await start(over);
  expect((await arrive(state)).get("metaLogin")).toBe(state);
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
  w = await settingsWorkspace("w-meta-login");
  other = (await addMember(w.ws, w.roles, "other@x.test", "admin")).user.id;
  brand2 = (await prisma.brand.create({ data: { workspaceId: w.ws, slug: "second", displayName: "Second" } })).id;
});
beforeEach(async () => {
  session.userId = w.owner.id;
  answers.length = 0;
  for (const t of [prisma.integrationConnection, prisma.oAuthStateTransaction, prisma.auditEvent, prisma.rateLimitBucket, prisma.job]) await (t as typeof prisma.job).deleteMany({});
});
afterEach(() => {
  for (const a of answers) for (const t of [TOKEN, OLD, SYSTEM]) expect(a).not.toContain(t);
  vi.unstubAllGlobals();
});

describe("after the login", () => {
  it("connects nothing, keeps the login encrypted and opens the chooser; names stay out of the URL", async () => {
    const s = await pending([account("act_1", "Secret Client")]);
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
    const s = await pending([account("act_1", "Shop"), account("act_2", "Shop")]);
    for (let i = 0; i < 2; i++) {
      const { status, body } = await list(s);
      expect(status).toBe(200);
      expect(body).toEqual({
        max: 50,
        accounts: [
          { id: "act_1", name: "Shop", currency: "EUR", note: null, connection: null },
          { id: "act_2", name: "Shop", currency: "EUR", note: null, connection: { updatedAt: expect.any(String) } },
        ],
      });
    }
  });

  it("an account Meta keeps running with a payment due is listed and says so", async () => {
    const s = await pending([account("act_1"), { ...account("act_2"), account_status: 9 }, { ...account("act_3"), account_status: 3 }]);
    expect((await list(s)).body.accounts.map((a: { id: string; note: string | null }) => [a.id, a.note])).toEqual([["act_1", null], ["act_2", "Payment due in Meta"]]);
  });

  it("a repeated callback lands on the same chooser, also long after the first", async () => {
    const s = await pending([account("act_1")]);
    await prisma.oAuthStateTransaction.update({ where: { stateHash: hashToken(s) }, data: { consumedAt: new Date(Date.now() - 5 * 60_000) } });
    const f = meta([]);
    expect((await arrive(s)).get("metaLogin")).toBe(s);
    expect(f).not.toHaveBeenCalled();
    expect((await list(s)).body.accounts).toHaveLength(1);
  });

  it("a repeat while the first callback is still exchanging waits for it; the code is exchanged once", async () => {
    let open!: () => void;
    const f = meta([account("act_1")], new Promise<void>((r) => (open = r)));
    const s = await start();
    const first = arrive(s);
    await vi.waitFor(() => expect(f).toHaveBeenCalled());
    const second = arrive(s);
    await new Promise((r) => setTimeout(r, 200));
    open();
    expect((await first).get("metaLogin")).toBe(s);
    expect((await second).get("metaLogin")).toBe(s);
    expect(f.mock.calls.filter(([u]) => u.includes("/me/adaccounts"))).toHaveLength(1);
  });

  it("someone else's callback with this state is refused", async () => {
    const s = await pending([account("act_1")]);
    session.userId = other;
    const q = await arrive(s);
    expect(q.get("metaLogin")).toBeNull();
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
    expect(await save(s, ["act_3", "act_7"])).toEqual({ status: 200, body: { connected: 2, kept: 0, disconnected: 0 } });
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
    expect((await save(s, ["act_1", "act_4"], unticked(body, ["act_2", "act_3"]))).body).toEqual({ connected: 2, kept: 0, disconnected: 2 });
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
    expect((await save(s, ["act_1"], unticked(body, ["act_2"]))).body).toEqual({ connected: 1, kept: 0, disconnected: 0 });
  });

  it("an account on a working system user token keeps it when ticked", async () => {
    await connect(["act_1"], SYSTEM, null);
    const s = await pending([account("act_1"), account("act_2")]);
    expect((await save(s, ["act_1", "act_2"])).body).toEqual({ connected: 1, kept: 1, disconnected: 0 });
    expect(await state()).toEqual({ act_1: SYSTEM, act_2: TOKEN });
  });

  it("ids not in the list are refused, to connect and to disconnect, and the login stays usable", async () => {
    await connect(["act_unseen"]);
    const s = await pending([account("act_1"), account("act_2")]);
    const now = new Date().toISOString();
    expect((await save(s, ["act_1", "act_999"])).status).toBe(422);
    expect((await save(s, ["act_1"], [{ id: "act_unseen", updatedAt: now }])).status).toBe(422);
    expect((await save(s, ["act_1"], [{ id: "act_1", updatedAt: now }])).status).toBe(422);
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

describe("who may use the login, and for how long", () => {
  const refusedEverywhere = async (s: string, status: number, brandId?: string) => {
    expect((await list(s, brandId)).status).toBe(status);
    expect((await save(s, ["act_1"], [], brandId)).status).toBe(status);
  };

  it("another person, even one who manages connections, can't read, save or cancel it", async () => {
    const s = await pending([account("act_1")]);
    session.userId = other;
    await refusedEverywhere(s, 410);
    await cancel(s);
    session.userId = w.owner.id;
    expect((await save(s, ["act_1"])).status).toBe(200);
  });

  it("another brand is refused", async () => {
    const s = await pending([account("act_1")]);
    await refusedEverywhere(s, 410, brand2);
    await cancel(s, brand2);
    expect((await list(s)).status).toBe(200);
  });

  it("signed out → 401; an unknown login → 410", async () => {
    const s = await pending([account("act_1")]);
    await refusedEverywhere("nope", 410);
    session.userId = "";
    await refusedEverywhere(s, 401);
  });

  it("expired and used logins are refused with what to do next", async () => {
    const s = await pending([account("act_1")]);
    await prisma.oAuthStateTransaction.update({ where: { stateHash: hashToken(s) }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await refusedEverywhere(s, 410);
    expect((await list(s)).body.detail).toContain("Connect again");
    const used = await pending([account("act_1")]);
    await save(used, ["act_1"]);
    await refusedEverywhere(used, 410);
    expect((await arrive(used)).get("connectError")).toContain("already used");
  });

  it("a login before its callback (a PKCE verifier on the row) is never read as one", async () => {
    const s = await start();
    await prisma.oAuthStateTransaction.update({ where: { stateHash: hashToken(s) }, data: { codeVerifier: encryptCredentials("verifier") } });
    await refusedEverywhere(s, 410);
  });

  it("permission removed after the login → 403 and nothing is saved", async () => {
    const person = await addMember(w.ws, w.roles, `mid${Date.now()}@x.test`, "admin");
    session.userId = person.user.id;
    const s = await pending([account("act_1")], { userId: person.user.id });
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
    const s = await pending([account("act_1")]);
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
