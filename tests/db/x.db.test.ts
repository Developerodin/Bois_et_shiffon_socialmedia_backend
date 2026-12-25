import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: who.userId } }) }));
vi.mock("@/server/jobs/runner", async (orig) => ({ ...(await orig<object>()), kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));
vi.mock("@/server/agents/engine", async (orig) => ({ ...(await orig<object>()), startAgentRun: vi.fn(async () => ({ id: "run" })) }));
const stored = vi.hoisted(() => ({ bytes: new Uint8Array(), size: 1000 }));
vi.mock("@/server/storage/media", async (orig) => ({
  ...(await orig<object>()),
  signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`),
  getMediaBytes: vi.fn(async () => stored.bytes),
  mediaSize: vi.fn(async () => stored.size),
  mediaExists: vi.fn(async () => true),
}));

import { createHash } from "node:crypto";
import sharp from "sharp";
import { GET as callback } from "@/app/api/v1/integrations/[provider]/callback/route";
import { GET as connections } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/route";
import { DELETE as disconnect } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/[connectionId]/route";
import { POST as start } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/start/route";
import { PUT as allowX } from "@/app/api/v1/admin/workspaces/[workspaceId]/x/route";
import { GET as adminWorkspace } from "@/app/api/v1/admin/workspaces/[workspaceId]/route";
import { POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { disconnectedPosts } from "@/server/content/disconnected";
import { decryptCredentials, encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { pruneOldRows } from "@/server/jobs/runner";
import { autoPublish } from "@/server/services/automations";
import { accessToken, X_CONNECTS_PER_DAY, xAccessToken } from "@/server/services/connections";
import { liveFaults } from "@/server/services/our-faults";
import { setPostDate } from "@/server/services/post-date";
import { executePublication, makeMainVersion, onPublishJobLost, packageHash, releaseState, saveDraft, setMadeWithAi, settlePublication } from "@/server/services/publishing";
import { releaseXSpend, reserveXSpend, xSpendView } from "@/server/services/x-spend";

/** An X account against a real database, through the real routes; X and storage are stubbed: nothing is sent. */
const PERMS = ["brand.read", "content.read", "content.create", "content.approve", "publish.execute", "integrations.manage"];
const perms = new Set(PERMS);
const NEEDS_PREMIUM = "This account has no X Premium. Upgrade, or shorten it to 280 or less to post";
let ws: string;
let brand: string;
const owner = { id: "" };
const booker = { id: "" };
const scope = () => ({ workspaceId: ws, brandId: brand });
const params = (more: object = {}) => ({ params: Promise.resolve({ ...scope(), ...more }) as never });
const req = (body?: object) => new Request("http://x/", body ? { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } } : undefined);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const problem = (name: string) => ({ type: `https://api.x.com/2/problems/${name}`, title: "t", detail: "raw" });

/** Set by a test: the answers to a post, a renewal and the account read. */
let tweeted: () => Response | Promise<Response>;
let renewed: () => Response | Promise<Response>;
let me: () => { id: string; username: string; subscription_type?: string };
let uploading: () => Promise<void>;
const x = vi.fn(async (raw: string, init?: RequestInit) => {
  const url = new URL(raw);
  if (url.hostname !== "api.x.com") throw new Error(`unexpected ${url.hostname}`);
  if (url.pathname === "/2/oauth2/token") return new URLSearchParams(String(init!.body)).get("grant_type") === "refresh_token" ? renewed() : json({ access_token: "a-0", refresh_token: "r-0", expires_in: 7200, scope: "tweet.read tweet.write users.read media offline.access" });
  if (url.pathname === "/2/oauth2/revoke") return json({ revoked: true });
  if (url.pathname === "/2/users/me") return json({ data: me() });
  if (url.pathname === "/2/media/upload") return uploading().then(() => json({ data: { id: "11" } }));
  return tweeted();
});
const paths = () => x.mock.calls.map(([u]) => new URL(u).pathname);
const tweets = () => paths().filter((p) => p === "/2/tweets").length;
const renewals = () => x.mock.calls.filter(([, i]) => String(i?.body).includes("grant_type=refresh_token")).length;

beforeAll(async () => {
  vi.stubEnv("CREDENTIALS_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64"));
  stored.bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#aaa" } }).jpeg().toBuffer();
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-x", xAllowed: true } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: brand, timeZone: "UTC", automations: { autoPublish: true } } });
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: PERMS } });
  const user = async (email: string) => {
    const id = (await prisma.user.create({ data: { email, name: email } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: id, roleId: role.id } });
    return id;
  };
  owner.id = await user("owner@x.test");
  booker.id = await user("booker@x.test");
});
beforeEach(async () => {
  who.userId = owner.id;
  for (const [k, v] of Object.entries({ X_ENABLED: "true", X_CLIENT_ID: "id", X_CLIENT_SECRET: "s", X_REDIRECT_URI: "https://app/cb" })) vi.stubEnv(k, v);
  vi.stubGlobal("fetch", x);
  x.mockClear();
  tweeted = () => json({ data: { id: "900" } }, 201);
  renewed = () => json({ access_token: "a-2", refresh_token: "r-2", expires_in: 7200 });
  me = () => ({ id: "5", username: "oak", subscription_type: "None" });
  uploading = async () => {};
  stored.size = 1000;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await prisma.notification.deleteMany();
  await prisma.transientEntry.deleteMany();
  await prisma.rateLimitBucket.deleteMany();
  await prisma.xSpend.deleteMany();
  await prisma.contentItem.deleteMany({ where: { brandId: brand } });
  await prisma.integrationConnection.deleteMany({ where: { brandId: brand } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let n = 100;
const account = (data: object = {}) => prisma.integrationConnection.create({
  data: {
    ...scope(), provider: "X", externalAccountId: String(++n), displayName: "@oak", status: "ACTIVE", scopes: [], connectedByUserId: owner.id, xTier: "None",
    encryptedCredentials: encryptCredentials({ accessToken: "a-1", refreshToken: "r-1" }, 1), credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 3_600_000), ...data,
  },
});
const row = (id: string) => prisma.integrationConnection.findUniqueOrThrow({ where: { id } });
const creds = async (id: string) => decryptCredentials<{ accessToken: string; refreshToken: string }>((await row(id)).encryptedCredentials!);
const soon = (days = 2) => new Date(Date.now() + days * 86_400_000);
async function approved(o: { caption?: string; photos?: string[]; item?: object } = {}) {
  const it = await prisma.contentItem.create({ data: { ...scope(), title: "Oak", channel: "X_POST", status: "APPROVED", ...o.item } });
  const v = await prisma.contentVersion.create({ data: { contentItemId: it.id, version: 1, createdBy: owner.id, body: { hook: "", caption: o.caption ?? "Oak table", hashtags: [], slides: [], script: [], pinTitle: "", altText: "", photoKeys: (o.photos ?? []).map((p) => `${ws}/${brand}/${p}`) } } });
  await prisma.approvalDecision.create({ data: { ...scope(), contentItemId: it.id, contentVersionId: v.id, verdict: "APPROVED", userId: owner.id, packageHash: packageHash(it, v) } });
  return it.id;
}
type Seen = { x?: { madeWithAi: unknown }; warnings?: { code: string; message: string }[] };
const post = async (id: string, body: object) => {
  const res = await act(req(body), params({ contentId: id }));
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Seen };
};
const publish = (id: string, connectionId: string, runAt?: Date) => post(id, { action: "publish", version: 1, connectionId, ...(runAt && { runAt: runAt.toISOString() }) });
const attempt = (id: string) => prisma.publicationAttempt.findFirstOrThrow({ where: { contentItemId: id }, orderBy: { createdAt: "desc" } });
const status = async (id: string) => (await prisma.contentItem.findUniqueOrThrow({ where: { id } })).status;
const state = (id: string, p: ReadonlySet<string> = perms, more: object = {}) => releaseState({ ...scope(), ...more }, id, p, owner.id);
const run = async (id: string) => executePublication({ attemptId: (await attempt(id)).id });
const spent = async () => (await prisma.xSpend.aggregate({ _sum: { amount: true } }))._sum.amount ?? 0;
const month = () => new Date().toISOString().slice(0, 7);
const used = (amount: number, m = month()) => prisma.xSpend.create({ data: { ...scope(), attemptId: `old-${++n}`, month: m, amount } });

describe("connecting", () => {
  const go = async () => new URL(((await (await start(req({ provider: "X" }), params())).json()) as { url: string }).url).searchParams;
  const arrive = async (from: URLSearchParams) => new URL((await callback(new Request(`http://x/api/v1/integrations/x/callback?state=${from.get("state")}&code=c`), { params: Promise.resolve({ provider: "x" }) })).headers.get("location")!).searchParams;

  it("the code is redeemed with the verifier its challenge was made from, and the subscription is shown", async () => {
    const asked = await go();
    await arrive(asked);
    const verifier = new URLSearchParams(String(x.mock.calls[0]![1]!.body)).get("code_verifier")!;
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(asked.get("code_challenge"));
    const body = (await (await connections(req(), params())).json()) as { connections: object[]; providers: { provider: string }[] };
    expect(body.connections).toEqual([expect.objectContaining({ provider: "X", displayName: "@oak", status: "ACTIVE", xTier: "None", premium: false })]);
    expect(JSON.stringify(body)).not.toMatch(/a-0|r-0/);
    expect(body.providers.find((p) => p.provider === "X")).toEqual({ provider: "X", label: "X", configured: true, kind: "oauth" });
  });

  it("one account per business: another is refused, the same one again reconnects and reads the subscription", async () => {
    await arrive(await go());
    me = () => ({ id: "6", username: "elm" });
    expect((await arrive(await go())).get("connectProblem")).toBe("connect-x-one-account");
    me = () => ({ id: "5", username: "oak", subscription_type: "Premium" });
    await arrive(await go());
    expect((await prisma.integrationConnection.findMany({ where: scope() })).map((c) => [c.externalAccountId, c.xTier])).toEqual([["5", "Premium"]]);
  });

  it("two different accounts at once: one is connected", async () => {
    const [a, b] = [await go(), await go()];
    let i = 70;
    me = () => ({ id: String(i++), username: "u" });
    await Promise.all([arrive(a), arrive(b)]);
    expect(await prisma.integrationConnection.count({ where: { ...scope(), status: "ACTIVE" } })).toBe(1);
  });

  it("stops after 20 logins a day, before X is asked", async () => {
    for (let i = 0; i < X_CONNECTS_PER_DAY; i++) {
      await arrive(await go());
      await prisma.rateLimitBucket.deleteMany({ where: { NOT: { key: { contains: "x:connect-day" } } } });
    }
    x.mockClear();
    expect((await arrive(await go())).get("connectProblem")).toBe("connect-x-daily-limit");
    expect(x).not.toHaveBeenCalled();
  });

  it("not from the phone app, and not while switched off", async () => {
    const phone = await start(req({ provider: "X", client: "mobile" }), params());
    expect([phone.status, await phone.text()]).toEqual([409, expect.stringContaining("on the website")]);
    vi.stubEnv("X_ENABLED", "");
    expect((await start(req({ provider: "X" }), params())).status).toBe(409);
  });

  it("disconnecting drops the login here, then ends it at X; X being down changes nothing", async () => {
    const c = await account();
    x.mockRejectedValueOnce(new Error("down"));
    expect((await disconnect(req(), params({ connectionId: c.id }))).status).toBe(200);
    expect(paths()).toEqual(["/2/oauth2/revoke", "/2/oauth2/revoke"]);
    expect(await row(c.id)).toMatchObject({ status: "REVOKED", encryptedCredentials: null });
  });
});

describe("renewing the access", () => {
  const ending = () => account({ tokenExpiresAt: new Date(Date.now() + 5 * 60_000) });

  it("several at once renew once, and all get the new access", async () => {
    const c = await ending();
    expect(await Promise.all([accessToken(c), accessToken(c), accessToken(c)])).toEqual(["a-2", "a-2", "a-2"]);
    expect(renewals()).toBe(1);
    expect(await creds(c.id)).toEqual({ accessToken: "a-2", refreshToken: "r-2" });
  });

  it("disconnected during a renewal: the new login ends at X too", async () => {
    const c = await ending();
    renewed = async () => {
      await prisma.integrationConnection.update({ where: { id: c.id }, data: { status: "REVOKED", encryptedCredentials: null } });
      return json({ access_token: "a-2", refresh_token: "r-2" });
    };
    await expect(accessToken(c)).rejects.toThrow("isn't connected");
    const ended = x.mock.calls.filter(([u]) => u.endsWith("/revoke")).map(([, i]) => new URLSearchParams(String(i!.body)).get("token"));
    expect(ended.sort()).toEqual(["a-2", "r-2"]);
  });

  it("with more than 10 minutes left nothing is asked", async () => {
    expect(await accessToken(await account())).toBe("a-1");
    expect(x).not.toHaveBeenCalled();
  });

  it("no new refresh token: the old one is kept", async () => {
    const c = await ending();
    renewed = () => json({ access_token: "a-2", expires_in: 7200 });
    await accessToken(c);
    expect(await creds(c.id)).toEqual({ accessToken: "a-2", refreshToken: "r-1" });
  });

  it.each([
    ["the renewal worked", () => json({ access_token: "a-2", refresh_token: "r-2" })],
    ["the renewal was refused", () => json({ error: "invalid_grant" }, 400)],
  ])("a reconnect saved during a renewal wins: %s", async (_n, answer) => {
    const c = await ending();
    renewed = async () => {
      await prisma.integrationConnection.update({ where: { id: c.id }, data: { encryptedCredentials: encryptCredentials({ accessToken: "new", refreshToken: "new-r" }, 1), tokenExpiresAt: soon() } });
      return answer();
    };
    expect(await accessToken(c)).toBe("new");
    expect((await row(c.id)).status).toBe("ACTIVE");
    expect(await creds(c.id)).toEqual({ accessToken: "new", refreshToken: "new-r" });
  });

  it("X down: the live access is used, an ended one fails without marking the account; refused: reconnect", async () => {
    const c = await ending();
    renewed = () => json({}, 503);
    expect(await accessToken(c)).toBe("a-1");
    const ended = await account({ tokenExpiresAt: new Date(Date.now() - 1000) });
    await expect(accessToken(ended)).rejects.toThrow("couldn't be renewed just now");
    expect([(await row(c.id)).status, (await row(ended.id)).status]).toEqual(["ACTIVE", "ACTIVE"]);
    renewed = () => json({ error: "invalid_grant" }, 400);
    await expect(accessToken(c)).rejects.toThrow("access expired");
    expect((await row(c.id)).status).toBe("ERROR");
  });

  it("an access X refused is never handed back, and one stored meanwhile is used without a renewal", async () => {
    const c = await account();
    expect(await xAccessToken(c, { refused: "older" })).toBe("a-1");
    expect(renewals()).toBe(0);
    expect(await xAccessToken(c, { refused: "a-1" })).toBe("a-2");
    renewed = () => json({}, 503);
    await expect(xAccessToken(c, { refused: "a-2" })).rejects.toThrow("couldn't be renewed just now");
  });
});

describe("by hand or through the account", () => {
  it("no account: by hand, over 280 is fine; an account without Premium: not booked; with Premium: published", async () => {
    const id = await approved({ caption: "a".repeat(281) });
    let s = await state(id);
    expect([s.requirements.provider, s.readiness.blockers.map((b) => b.code), s.readiness.blockers[0]!.message]).toEqual([null, ["manual"], expect.stringContaining("Connect X in Connections")]);
    expect(s.x).toEqual({ premium: null, needsPremium: false, madeWithAi: null, spend: null, paused: false });
    vi.stubEnv("X_ENABLED", "");
    expect((await state(id)).readiness.blockers[0]!.message).not.toContain("Connect X");
    vi.stubEnv("X_ENABLED", "true");
    const c = await account();
    s = await state(id);
    expect([s.requirements.provider, s.accounts, s.readiness]).toEqual(["X", [{ id: c.id, displayName: "@oak" }], { ready: false, blockers: [{ code: "needsPremium", message: NEEDS_PREMIUM, action: "shorten" }] }]);
    expect(await publish(id, c.id)).toMatchObject({ status: 409, text: expect.stringContaining(NEEDS_PREMIUM) });
    expect((await publish(id, c.id, soon())).status).toBe(409);
    expect(await prisma.publicationAttempt.count()).toBe(0);
    await prisma.integrationConnection.update({ where: { id: c.id }, data: { xTier: "Premium" } });
    expect((await state(id)).readiness.ready).toBe(true);
    await publish(id, c.id);
    await run(id);
    expect(await status(id)).toBe("PUBLISHED");
  });

  it("other channels have no x block", async () => {
    const other = await prisma.contentItem.create({ data: { ...scope(), title: "F", channel: "FACEBOOK_POST", status: "PLANNED" } });
    expect(await state(other.id)).not.toHaveProperty("x");
  });

  it("what it costs: for people who publish, never a client reviewer", async () => {
    await account();
    const id = await approved({ caption: "See brand.ca" });
    await used(9_000);
    expect((await state(id)).x!.spend).toEqual({ used: 9, limit: 10, month: month(), thisPost: 0.2, hasLink: true });
    expect((await state(id, new Set(["brand.read", "content.approve"]))).x!.spend).toBeNull();
    expect((await state(id, perms, { clientReviewer: true })).x!.spend).toBeNull();
  });

  it("auto-publish sends only a post that names its account", async () => {
    const c = await account();
    const open = await approved({ item: { scheduledFor: soon() } });
    const named = await approved({ item: { scheduledFor: soon(), connectionId: c.id } });
    for (const id of [open, named]) await autoPublish({ ...scope(), userId: owner.id }, id);
    expect([await status(open), await status(named)]).toEqual(["APPROVED", "SCHEDULED"]);
  });
});

describe("the AI label", () => {
  it("on by default for a photoshoot picture only; changing it keeps the approval; the value at booking goes out", async () => {
    const c = await account();
    expect((await state(await approved({ photos: ["p-1.jpg"] }))).x!.madeWithAi).toEqual({ value: false, isDefault: true, canChange: true });
    const id = await approved({ photos: ["shoot-1.jpg"] });
    expect((await state(id)).x!.madeWithAi).toEqual({ value: true, isDefault: true, canChange: true });
    const off = await post(id, { action: "madeWithAi", value: false });
    expect([off.status, off.body.x!.madeWithAi, await status(id)]).toEqual([200, { value: false, isDefault: false, canChange: true }, "APPROVED"]);
    expect(await prisma.auditEvent.findFirst({ where: { entityId: id, action: "content.madeWithAi" } })).toMatchObject({ actorUserId: owner.id, metadata: { from: null, to: false } });
    expect((await publish(id, c.id, soon())).status).toBe(200);
    expect((await post(id, { action: "madeWithAi", value: true })).status).toBe(409);
    expect((await state(id)).x!.madeWithAi).toMatchObject({ canChange: false });
    await prisma.contentItem.update({ where: { id }, data: { madeWithAi: true } });
    await run(id);
    const sent = JSON.parse(String(x.mock.calls.find(([u]) => u.endsWith("/tweets"))![1]!.body)) as { made_with_ai?: boolean };
    expect([await status(id), sent.made_with_ai]).toEqual(["PUBLISHED", false]);
  });

  it("other pictures on a new draft put it back to the default; a new text doesn't", async () => {
    const id = await approved({ photos: ["p-1.jpg"] });
    await post(id, { action: "madeWithAi", value: false });
    const keys = (p: string) => [`${ws}/${brand}/${p}`];
    const save = (version: number, caption: string, p: string) => saveDraft({ ...scope(), userId: owner.id, itemId: id, version, body: { hook: "", caption, hashtags: [], slides: [], script: [], pinTitle: "", altText: "", photoKeys: keys(p) } as unknown as Parameters<typeof saveDraft>[0]["body"] });
    await save(1, "Oak chair", "p-1.jpg");
    expect((await state(id)).x!.madeWithAi).toMatchObject({ value: false, isDefault: false });
    await save(2, "Oak chair", "shoot-1.jpg");
    expect((await state(id)).x!.madeWithAi).toMatchObject({ value: true, isDefault: true });
    await post(id, { action: "madeWithAi", value: false });
    await makeMainVersion({ ...scope(), userId: owner.id, itemId: id, version: 3, from: 1 } as Parameters<typeof makeMainVersion>[0]);
    expect((await state(id)).x!.madeWithAi).toMatchObject({ value: false, isDefault: true });
    expect(await prisma.auditEvent.count({ where: { entityId: id, action: "content.madeWithAi" } })).toBe(4); // two by hand, two resets
  });

  it("an older version made the main one again: with pictures it is approved again, as the label may have changed; text alone keeps its approval", async () => {
    const at = { scheduledFor: soon() };
    const again = async (photos: string[], other: string[]) => {
      const id = await approved({ photos, item: at });
      await prisma.approvalDecision.updateMany({ where: { contentItemId: id }, data: at });
      const body = { hook: "", caption: "Elm", hashtags: [], slides: [], script: [], pinTitle: "", altText: "", photoKeys: other.map((p) => `${ws}/${brand}/${p}`) };
      await saveDraft({ ...scope(), userId: owner.id, itemId: id, version: 1, body });
      const made = await makeMainVersion({ ...scope(), userId: owner.id, itemId: id, version: 2, from: 1 });
      return [made.approvalKept, made.status, await status(id), (await state(id)).mainVersions.map((m) => m.approvalKept)];
    };
    const waits = [false, "AWAITING_APPROVAL", "AWAITING_APPROVAL", [false]];
    expect(await again(["shoot-1.jpg"], ["p-2.jpg"])).toEqual(waits);
    expect(await again(["shoot-1.jpg"], ["shoot-1.jpg"])).toEqual(waits);
    expect(await again([], [])).toEqual([true, "APPROVED", "APPROVED", [true]]);
  });

  it("once approved, only who approves changes it; before that, whoever publishes may too", async () => {
    const id = await approved({ photos: ["shoot-1.jpg"] });
    const publisher = new Set(["brand.read", "content.read", "publish.execute"]);
    const set = () => setMadeWithAi({ ...scope(), userId: booker.id, perms: publisher }, id, false);
    expect((await state(id, publisher)).x!.madeWithAi).toMatchObject({ canChange: false });
    await expect(set()).rejects.toMatchObject({ status: 403, code: "madeWithAi.forbidden" });
    await prisma.contentItem.update({ where: { id }, data: { status: "AWAITING_APPROVAL" } });
    expect((await state(id, publisher)).x!.madeWithAi).toMatchObject({ value: true, canChange: true });
    await set();
    expect((await state(id, publisher)).x!.madeWithAi).toMatchObject({ value: false });
  });

  it("booked or approved with another label than the person was shown: refused, and nothing is booked or decided", async () => {
    const c = await account();
    const changed = { status: 409, text: expect.stringMatching(/was changed meanwhile\. Check it and try again\.".*"x\.labelChanged"/) };
    const id = await approved({ photos: ["shoot-1.jpg"] });
    const book = (shownMadeWithAi?: boolean) => post(id, { action: "publish", version: 1, connectionId: c.id, runAt: soon().toISOString(), shownMadeWithAi });
    expect(await book(false)).toMatchObject(changed);
    expect(await prisma.publicationAttempt.count({ where: { contentItemId: id } })).toBe(0);
    expect((await book(true)).status).toBe(200);

    const waiting = async (channel: "X_POST" | "FACEBOOK_POST", photos: string[]) => {
      const w = await approved({ photos, item: { channel, status: "AWAITING_APPROVAL" } });
      await prisma.approvalDecision.deleteMany({ where: { contentItemId: w } });
      await prisma.contentVersion.updateMany({ where: { contentItemId: w }, data: { createdBy: booker.id } }); // nobody approves their own
      return w;
    };
    const decide = (w: string, shownMadeWithAi?: boolean) => post(w, { action: "decide", version: 1, verdict: "APPROVED", seenScheduledFor: null, noAutoPublish: true, shownMadeWithAi });
    const w = await waiting("X_POST", ["shoot-1.jpg"]);
    expect(await decide(w, false)).toMatchObject(changed);
    expect(await prisma.approvalDecision.count({ where: { contentItemId: w } })).toBe(0);
    expect([(await decide(w, true)).status, await status(w)]).toEqual([200, "APPROVED"]);
    expect((await decide(await waiting("X_POST", ["shoot-1.jpg"]))).status).toBe(200); // left out: as before
    expect((await decide(await waiting("X_POST", []), true)).status).toBe(409); // no pictures: no label
    expect((await decide(await waiting("FACEBOOK_POST", ["p-1.jpg"]), true)).status).toBe(200); // other channels: ignored
  });

  it("only who approves or publishes changes it", async () => {
    const id = await approved({ photos: ["shoot-1.jpg"] });
    const role = await prisma.role.create({ data: { workspaceId: ws, slug: "writer", name: "writer", permissions: ["brand.read", "content.read", "content.create"] } });
    const u = await prisma.user.create({ data: { email: "writer@x.test", name: "w" } });
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId: role.id } });
    who.userId = u.id;
    expect((await post(id, { action: "madeWithAi", value: false })).status).toBe(403);
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id } })).madeWithAi).toBeNull();
  });
});

describe("the month's allowance", () => {
  it("many posts for the last cents: no more than fit", async () => {
    await used(10_000 - 45);
    const got = await Promise.all(Array.from({ length: 8 }, (_, i) => reserveXSpend({ id: `t-${i}`, ...scope() }, 15)));
    expect([got.filter(Boolean).length, await spent()]).toEqual([3, 10_000]);
  });

  it("one attempt counts once, goes back once, and a new month starts at nothing", async () => {
    const a = { id: "t", ...scope() };
    expect([await reserveXSpend(a, 15), await reserveXSpend(a, 15), await spent()]).toEqual([true, true, 15]);
    expect([(await releaseXSpend(prisma, "t")).count, (await releaseXSpend(prisma, "t")).count]).toEqual([1, 0]);
    const [dec, jan] = [new Date("2030-12-31T23:59:59Z"), new Date("2031-01-01T00:00:00Z")];
    await used(10_000, "2030-12");
    expect([await reserveXSpend({ ...a, id: "d" }, 15, dec), await reserveXSpend({ ...a, id: "j" }, 15, jan)]).toEqual([false, true]);
    expect((await xSpendView(ws, "Oak", jan)).used).toBe(0.015);
  });

  it("at the limit nothing is sent, the post is approved again and its booker and owner are told", async () => {
    const c = await account();
    await used(9_990);
    const id = await approved({ item: { ownerId: booker.id } });
    await publish(id, c.id, soon());
    await prisma.notification.deleteMany();
    await run(id);
    const a = await attempt(id);
    expect([a.status, (a.target as { errorCode?: string }).errorCode, await status(id), tweets(), await spent()]).toEqual(["FAILED", "x.monthLimit", "APPROVED", 0, 9_990]);
    expect(a.error).toMatch(/^Nothing was posted\. This month's X allowance is used up\. Post it by hand, or schedule it for 1 [A-Z][a-z]+ or later\.$/);
    const told = await prisma.notification.findMany();
    expect(told.map((t) => [t.userId, t.kind, (t.data as { message: string }).message]).sort()).toEqual([[owner.id, "PUBLISH_PROBLEM", a.error], [booker.id, "PUBLISH_PROBLEM", a.error]].sort());
  });

  it("booking near the limit warns, also on a move, but books; a client reviewer isn't told", async () => {
    const c = await account();
    const at = (d: string) => new Date(`2031-${d}T10:00:00Z`);
    await used(9_785, "2031-01");
    const id = await approved();
    const message = "About $9.80 is used or booked for January. This post may not go out by itself.";
    const booked = await publish(id, c.id, at("01-10"));
    expect([booked.status, booked.body.warnings]).toEqual([200, [{ code: "xSpend", message }]]);
    const move = async (from: Date, to: Date, clientReviewer = false) =>
      ((await setPostDate({ ...scope(), userId: owner.id, perms, itemId: id, from, to, requestId: `r-${to.getTime()}`, clientReviewer })).warnings ?? []).map((w) => w.code);
    expect(await move(at("01-10"), at("01-12"))).toContain("xSpend");
    expect(await move(at("01-12"), at("01-14"), true)).not.toContain("xSpend");
    expect(await move(at("01-14"), at("02-14"))).not.toContain("xSpend");
  });

  it("the warning starts at $8, this post counted", async () => {
    const c = await account();
    for (const [m, before, warned] of [["03", 7_984, 0], ["04", 7_985, 1]] as const) {
      await used(before, `2031-${m}`);
      const res = await publish(await approved(), c.id, new Date(`2031-${m}-10T10:00:00Z`));
      expect([res.status, res.body.warnings?.length ?? 0]).toEqual([200, warned]);
    }
  });

  it("a deleted post and the nightly clean-up leave what was spent", async () => {
    const c = await account();
    const id = await approved();
    await publish(id, c.id);
    await run(id);
    await used(15, "2020-01");
    await prisma.contentItem.delete({ where: { id } });
    await pruneOldRows();
    expect(await spent()).toBe(30);
  });
});

describe("publishing", () => {
  it("goes out with its pictures and is recorded with its link and its cost", async () => {
    const c = await account();
    const id = await approved({ photos: ["p-1.jpg", "p-2.jpg"] });
    await publish(id, c.id);
    await run(id);
    expect(await attempt(id)).toMatchObject({ status: "PUBLISHED", externalId: "900", externalUrl: "https://x.com/i/status/900", error: null });
    expect([paths().filter((p) => p === "/2/media/upload").length, await spent()]).toEqual([2, 15]);
    expect(await prisma.notification.count({ where: { kind: "PUBLISH_PROBLEM" } })).toBe(0);
  });

  it("a picture over 5 MB isn't booked", async () => {
    const c = await account();
    stored.size = 5 * 1024 * 1024 + 1;
    const id = await approved({ photos: ["p-1.jpg"] });
    expect(await publish(id, c.id, soon())).toMatchObject({ status: 400, text: expect.stringContaining("too large for X (5 MB at most)") });
  });

  it.each([
    ["401 twice", () => json({}, 401), "FAILED", "APPROVED", "ERROR", 0, 2],
    ["no credits", () => json(problem("credits-depleted"), 402), "FAILED", "APPROVED", "ACTIVE", 0, 1],
    ["429", () => json({}, 429), "FAILED", "APPROVED", "ACTIVE", 0, 1],
    ["duplicate", () => json({ type: "about:blank", detail: "duplicate content" }, 403), "FAILED", "APPROVED", "ACTIVE", 0, 1],
    ["500", () => json({}, 500), "PENDING_VERIFY", "SCHEDULED", "ACTIVE", 15, 1],
    ["no id", () => json({ data: {} }, 201), "PENDING_VERIFY", "SCHEDULED", "ACTIVE", 15, 1],
  ])("%s: attempt, post, account, cost and calls", async (_n, answer, attemptStatus, itemStatus, accountStatus, cost, calls) => {
    const c = await account();
    const id = await approved();
    await publish(id, c.id);
    tweeted = answer;
    await run(id);
    await run(id);
    expect([(await attempt(id)).status, await status(id), (await row(c.id)).status, await spent(), tweets()]).toEqual([attemptStatus, itemStatus, accountStatus, cost, calls]);
  });

  it("a 401 that a renewal cures: posted once, counted once", async () => {
    const c = await account();
    const id = await approved();
    await publish(id, c.id);
    tweeted = () => (tweets() === 1 ? json({}, 401) : json({ data: { id: "900" } }, 201));
    await run(id);
    expect([await status(id), await spent(), renewals(), (await creds(c.id)).accessToken]).toEqual(["PUBLISHED", 15, 1, "a-2"]);
  });

  it("paused on our side: we are told, people who publish see it, and the next post that goes out ends it", async () => {
    const c = await account();
    const id = await approved();
    await publish(id, c.id);
    tweeted = () => json({}, 402);
    await run(id);
    expect((await attempt(id)).error).toBe("Nothing was posted. X posting is paused on our side. We've been told.");
    expect((await liveFaults()).map((f) => f.text)).toEqual(["X refuses to post: no credits or spending limit reached"]);
    expect([(await state(id)).x!.paused, (await state(id, new Set(["brand.read"]))).x!.paused]).toEqual([true, false]);
    tweeted = () => json({ data: { id: "901" } }, 201);
    await publish(id, c.id);
    await run(id);
    expect([await status(id), await liveFaults()]).toEqual(["PUBLISHED", []]);
  });

  it("X refusing a long post from an account with Premium: its reason with what may be behind it, and nothing is concluded about the account", async () => {
    const c = await account({ xTier: "Premium" });
    const id = await approved({ caption: "a".repeat(281) });
    await publish(id, c.id);
    tweeted = () => json({ type: "about:blank", detail: "not permitted" }, 403);
    await run(id);
    expect([(await attempt(id)).error, (await row(c.id)).xTier]).toEqual(["Nothing was posted. X says: not permitted. Over 280 characters may need X Premium. Shorten it to 280 or less, or upgrade.", "Premium"]);
  });

  it("unsure: a person saying it didn't post gives the cost back, saying it did keeps it", async () => {
    const c = await account();
    tweeted = () => json({}, 500);
    for (const [action, left] of [["not-posted", 0], ["posted", 15]] as const) {
      const id = await approved();
      await publish(id, c.id);
      await run(id);
      expect(await spent()).toBe(15);
      await settlePublication({ ...scope(), attemptId: (await attempt(id)).id, userId: owner.id, action } as Parameters<typeof settlePublication>[0]);
      expect(await spent()).toBe(left);
    }
  });

  it("two workers on one post: it goes out once", async () => {
    const c = await account();
    const id = await approved();
    await publish(id, c.id);
    await Promise.all([run(id), run(id)]);
    expect([tweets(), await spent(), await status(id)]).toEqual([1, 15, "PUBLISHED"]);
  });

  it("the worker is lost while X answers: a person checks, the cost stays", async () => {
    const c = await account();
    const id = await approved();
    await publish(id, c.id);
    const attemptId = (await attempt(id)).id;
    tweeted = async () => { await onPublishJobLost({ attemptId }); return json({ data: { id: "900" } }, 201); };
    await executePublication({ attemptId });
    expect([(await attempt(id)).status, await spent()]).toEqual(["PENDING_VERIFY", 15]);
  });

  it("the worker is lost while a picture is sent: nothing goes out and nothing is kept", async () => {
    const c = await account();
    const id = await approved({ photos: ["p-1.jpg"] });
    await publish(id, c.id);
    const attemptId = (await attempt(id)).id;
    uploading = () => onPublishJobLost({ attemptId });
    await executePublication({ attemptId });
    expect([(await attempt(id)).status, tweets(), await spent()]).toEqual(["PENDING_VERIFY", 0, 0]);
  });
});

describe("a workspace X isn't allowed in", () => {
  const allow = (xAllowed: boolean) => prisma.workspace.update({ where: { id: ws }, data: { xAllowed } });
  afterEach(() => allow(true));
  const providers = async () => ((await (await connections(req(), params())).json()) as { connections: unknown[]; providers: { provider: string; configured: boolean }[] });

  it("off by default; nothing to connect, the account hidden, posts by hand, not booked or auto-published", async () => {
    expect((await prisma.workspace.create({ data: { name: "N", slug: "n-x" } })).xAllowed).toBe(false);
    const c = await account();
    const id = await approved({ item: { scheduledFor: soon(), connectionId: c.id } });
    const begun = new URL(((await (await start(req({ provider: "X" }), params())).json()) as { url: string }).url).searchParams.get("state");
    await allow(false);
    const seen = await providers();
    expect([seen.connections, seen.providers.find((p) => p.provider === "X")!.configured]).toEqual([[], false]);
    expect((await start(req({ provider: "X" }), params())).status).toBe(409);
    const back = await callback(new Request(`http://x/api/v1/integrations/x/callback?state=${begun}&code=c`), { params: Promise.resolve({ provider: "x" }) });
    expect(new URL(back.headers.get("location")!).searchParams.get("connectError")).toContain("isn't switched on");
    const s = await state(id);
    expect([s.requirements.provider, s.accounts, s.x!.spend, s.readiness.blockers[0]!.message]).toEqual([null, [], null, expect.not.stringContaining("Connect X")]);
    expect((await publish(id, c.id)).status).toBe(400);
    await autoPublish({ ...scope(), userId: owner.id }, id);
    expect(await disconnectedPosts(new Date(), scope())).toEqual([]);
    expect([await status(id), x.mock.calls.length, await prisma.notification.count()]).toEqual(["APPROVED", 0, 0]);
    expect((await disconnect(req(), params({ connectionId: c.id }))).status).toBe(200);
  });

  it.each([["before its time", false], ["while its picture is sent", true]])("taken away %s: nothing is sent or kept, back to approved, its people told", async (_n, late) => {
    const c = await account();
    const id = await approved({ photos: ["p-1.jpg"] });
    await publish(id, c.id, soon());
    await prisma.notification.deleteMany();
    if (late) uploading = async () => void (await allow(false));
    else await allow(false);
    await run(id);
    expect(await attempt(id)).toMatchObject({ status: "FAILED", error: expect.stringContaining("Nothing was posted") });
    expect([await status(id), tweets(), await spent(), await prisma.notification.count({ where: { kind: "PUBLISH_PROBLEM" } })]).toEqual(["APPROVED", 0, 0, 2]); // whoever booked it, and the other publisher
  });

  it("a platform admin sets it, recorded once; nobody else can", async () => {
    const put = async (body: unknown, workspaceId = ws) => {
      const res = await allowX(new Request("http://x/", { method: "PUT", body: JSON.stringify(body) }), { params: Promise.resolve({ workspaceId }) });
      return [res.status, res.ok ? await res.json() : null];
    };
    expect((await put({ allowed: false }))[0]).toBe(404);
    expect((await prisma.workspace.findUniqueOrThrow({ where: { id: ws } })).xAllowed).toBe(true);
    who.userId = (await prisma.user.create({ data: { email: "admin@x.test", status: "ACTIVE", isPlatformAdmin: true } })).id;
    expect([await put({ allowed: false }), await put({ allowed: false })]).toEqual([[200, { allowed: false }], [200, { allowed: false }]]);
    expect([(await put({ allowed: "yes" }))[0], (await put({ allowed: true }, "nope"))[0]]).toEqual([400, 404]);
    expect((await prisma.auditEvent.findMany({ where: { action: "platform.x_allowed_set" } })).map((e) => [e.workspaceId, e.actorUserId, e.metadata])).toEqual([[ws, who.userId, { from: true, to: false }]]);
    await used(1_500);
    const detail = await (await adminWorkspace(new Request("http://x/"), { params: Promise.resolve({ workspaceId: ws }) })).json();
    expect(detail).toMatchObject({ xAllowed: false, xSpend: { used: 1.5, limit: 10, month: month() } });
  });
});

it("switched off: a booked post isn't sent, goes back to approved, its booker and owner are told once, and all is by hand", async () => {
  const c = await account();
  const id = await approved({ item: { ownerId: booker.id } });
  await publish(id, c.id, soon());
  await prisma.notification.deleteMany();
  vi.stubEnv("X_ENABLED", "");
  expect(((await (await connections(req(), params())).json()) as { connections: unknown[] }).connections).toEqual([]);
  await run(id);
  expect(await attempt(id)).toMatchObject({ status: "FAILED", error: expect.stringContaining("Nothing was posted") });
  expect([await status(id), (await state(id)).requirements.provider, await spent(), x.mock.calls.length]).toEqual(["APPROVED", null, 0, 0]);
  expect((await prisma.notification.findMany()).map((t) => [t.userId, t.kind]).sort()).toEqual([[owner.id, "PUBLISH_PROBLEM"], [booker.id, "PUBLISH_PROBLEM"]].sort());
});
