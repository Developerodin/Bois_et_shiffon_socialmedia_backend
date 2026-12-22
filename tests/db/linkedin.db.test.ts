import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: who.userId } }) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));
vi.mock("@/server/agents/engine", async (orig) => ({ ...(await orig<object>()), startAgentRun: vi.fn(async () => ({ id: "run" })) }));
const stored = vi.hoisted(() => ({ bytes: new Uint8Array() }));
vi.mock("@/server/storage/media", async (orig) => ({
  ...(await orig<object>()),
  signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`),
  getMediaBytes: vi.fn(async () => stored.bytes),
}));

import sharp from "sharp";
import { GET as callback } from "@/app/api/v1/integrations/[provider]/callback/route";
import { GET as connections } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/route";
import { DELETE as disconnect } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/[connectionId]/route";
import { GET as waiting, POST as choose } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/login/route";
import { POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { GET as preview } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/preview/route";
import { disconnectedPosts } from "@/server/content/disconnected";
import { parseTrackQuery, trackIdeas, type TrackQuery } from "@/server/content/idea-track";
import { postTimeline } from "@/server/content/timeline";
import { encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { WAIT } from "@/server/integrations/linkedin";
import { listNotifications } from "@/server/notifications/list";
import { sweepProblems } from "@/server/notifications/problems";
import { autoPublish } from "@/server/services/automations";
import { completeConnect, createConnectState } from "@/server/services/connections";
import { ideaPlanStart } from "@/server/services/idea-plan";
import { unsavedPreview } from "@/server/services/post-preview";
import { registerManualPost } from "@/server/services/manual-post";
import { setPostDate } from "@/server/services/post-date";
import { liveFaults } from "@/server/services/our-faults";
import { executePublication, onPublishJobLost, packageHash, releaseState } from "@/server/services/publishing";

/** LinkedIn Pages against a real database, through the real routes; LinkedIn and storage are stubbed: nothing is sent. */
const DAY = 86_400_000;
const PERMS = ["brand.read", "content.read", "content.create", "content.approve", "publish.execute", "integrations.manage"];
const perms = new Set(PERMS);
let ws: string;
let brand: string;
const owner = { id: "" };
const booker = { id: "" };
const scope = () => ({ workspaceId: ws, brandId: brand });
const params = (more: object = {}) => ({ params: Promise.resolve({ ...scope(), ...more }) as never });
const req = (body?: object) => new Request("http://x/", body ? { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } } : undefined);

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
/** Set by a test: the answer to POST /rest/posts. */
let posted: () => Response;
/** The answer to a picture's upload, and the Pages of the login. */
let uploaded: () => Response | Promise<Response>;
let pages: number[];
/** Where the sign-in address leads without a login: LinkedIn's sign-in (connecting is open). */
const signIn = () => new Response(null, { status: 303, headers: { location: "/uas/login?session_redirect=x" } });
const linkedin = vi.fn(async (raw: string, init?: RequestInit) => {
  const url = new URL(raw);
  if (!/(^|\.)linkedin\.com$/.test(url.hostname)) throw new Error(`unexpected ${url.hostname}`);
  if (url.pathname === "/oauth/v2/authorization") return signIn();
  if (url.pathname.endsWith("/accessToken")) return json({ access_token: "li-new", expires_in: 5_184_000, scope: "w_organization_social,rw_organization_admin" });
  if (url.pathname === "/rest/organizationAcls") return json({ elements: pages.map((id) => ({ role: "ADMINISTRATOR", state: "APPROVED", organization: `urn:li:organization:${id}` })) });
  if (url.pathname === "/rest/organizationsLookup") return json({ results: { 1: { localizedName: "Oak", vanityName: "oak" }, 2: { localizedName: "Elm" } } });
  if (url.pathname === "/rest/posts") return posted();
  if (init?.method === "PUT") return uploaded();
  if (url.search.includes("initializeUpload")) return json({ value: { uploadUrl: "https://www.linkedin.com/up", image: "urn:li:image:A" } });
  return json({ results: { "urn:li:image:A": { status: "AVAILABLE" } } });
});

beforeAll(async () => {
  vi.stubEnv("CREDENTIALS_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64"));
  stored.bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#aaa" } }).jpeg().toBuffer();
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-linkedin" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: brand, timeZone: "UTC", automations: { autoPublish: true } } });
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: PERMS } });
  const plain = await prisma.role.create({ data: { workspaceId: ws, slug: "poster", name: "poster", permissions: PERMS.filter((p) => p !== "integrations.manage") } });
  const user = async (email: string, roleId: string) => {
    const id = (await prisma.user.create({ data: { email, name: email } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: id, roleId } });
    return id;
  };
  owner.id = await user("owner@linkedin.test", role.id);
  booker.id = await user("booker@linkedin.test", plain.id);
});
const waits = { ...WAIT };
beforeEach(async () => {
  who.userId = owner.id;
  vi.stubEnv("LINKEDIN_ENABLED", "true");
  vi.stubEnv("LINKEDIN_CLIENT_ID", "id");
  vi.stubEnv("LINKEDIN_CLIENT_SECRET", "s");
  vi.stubEnv("LINKEDIN_REDIRECT_URI", "https://app/cb");
  vi.stubGlobal("fetch", linkedin);
  linkedin.mockClear();
  posted = () => json({}, 201, { "x-restli-id": "urn:li:share:71" });
  uploaded = () => new Response(null, { status: 201 });
  pages = [1, 2];
  Object.assign(WAIT, { firstMs: 0, maxMs: 0 });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await prisma.notification.deleteMany();
  await prisma.contentItem.deleteMany({ where: { brandId: brand } });
  await prisma.integrationConnection.deleteMany({ where: { brandId: brand } });
});
afterEach(() => {
  Object.assign(WAIT, waits);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let n = 0;
const page = async (data: object = {}) => (await prisma.integrationConnection.create({
  data: {
    ...scope(), provider: "LINKEDIN", externalAccountId: String(++n), displayName: `Page ${n}`, status: "ACTIVE", scopes: [], connectedByUserId: owner.id,
    encryptedCredentials: encryptCredentials({ accessToken: "li-tok" }, 1), credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 60 * DAY), ...data,
  },
})).id;
const soon = (days = 2) => new Date(Date.now() + days * DAY);
async function approved(item: object = {}, channel: "LINKEDIN_POST" | "X_POST" = "LINKEDIN_POST") {
  const it = await prisma.contentItem.create({ data: { ...scope(), title: "Oak", channel, status: "APPROVED", ...item } });
  const v = await prisma.contentVersion.create({ data: { contentItemId: it.id, version: 1, createdBy: owner.id, body: { hook: "", caption: "Oak table", hashtags: ["#oak"], slides: [], script: [], pinTitle: "", altText: "", photoKeys: [`${ws}/${brand}/p-1.jpg`] } } });
  await prisma.approvalDecision.create({ data: { ...scope(), contentItemId: it.id, contentVersionId: v.id, verdict: "APPROVED", userId: owner.id, packageHash: packageHash(it, v) } });
  return it.id;
}
const publish = async (id: string, connectionId: string, runAt?: Date) => {
  const res = await act(req({ action: "publish", version: 1, connectionId, ...(runAt && { runAt: runAt.toISOString() }) }), params({ contentId: id }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> & { title?: string; warnings?: { code: string; message: string }[] } };
};
const attempt = (id: string) => prisma.publicationAttempt.findFirstOrThrow({ where: { contentItemId: id }, orderBy: { createdAt: "desc" } });
const status = async (id: string) => (await prisma.contentItem.findUniqueOrThrow({ where: { id } })).status;
const state = (id: string) => releaseState(scope(), id, perms, owner.id);
const stages = async (id: string) => (await postTimeline(scope(), id, false)).stages.map((s) => s.key);
const calls = () => linkedin.mock.calls.map(([u]) => new URL(u).pathname);

describe("connecting", () => {
  const arrive = async (query: string, client: "web" | "mobile" = "web") => {
    const s = await createConnectState({ ...scope(), userId: owner.id, provider: "LINKEDIN", client });
    const res = await callback(new Request(`http://x/api/v1/integrations/linkedin/callback?state=${s}&${query}`), { params: Promise.resolve({ provider: "linkedin" }) });
    return { state: s, to: new URL(res.headers.get("location")!).searchParams };
  };

  it("the Pages are chosen from a list, and only the chosen one is connected", async () => {
    const { state: s, to } = await arrive("code=c");
    expect(Object.fromEntries(to)).toMatchObject({ connectLogin: s, provider: "LINKEDIN" });
    const list = JSON.stringify(await (await waiting(new Request(`http://x/login?state=${s}`), params())).json());
    expect(list).toContain("Oak");
    expect(list).toContain("Elm");
    expect(list).not.toContain("li-new");
    expect((await choose(req({ state: s, accountIds: ["2"], disconnect: [] }), params())).status).toBe(200);
    const body = (await (await connections(req(), params())).json()) as { connections: { provider: string; displayName: string; status: string }[]; providers: { provider: string }[] };
    expect(body.connections.map((c) => [c.provider, c.displayName, c.status])).toEqual([["LINKEDIN", "Elm", "ACTIVE"]]);
    expect(body.providers.find((p) => p.provider === "LINKEDIN")).toEqual({ provider: "LINKEDIN", label: "LinkedIn", configured: true, kind: "oauth" });
  });

  it("cancelled says cancelled; a permission our app lacks says it is our problem, in the log too, also from the phone", async () => {
    expect((await arrive("error=user_cancelled_login")).to.get("connectProblem")).toBe("connect-cancelled");
    const { to } = await arrive("error=unauthorized_scope_error&error_description=r_basicprofile");
    expect(to.get("connectProblem")).toBe("ours");
    expect(to.get("connectError")).toContain("problem on our side");
    vi.mocked(console.warn).mockClear();
    await arrive(`error=unauthorized_scope_error&error_description=${encodeURIComponent(`a\n[fake] line${"x".repeat(500)}`)}`, "mobile");
    const [line] = vi.mocked(console.warn).mock.calls;
    expect(line![1]).toBe("unauthorized_scope_error");
    expect(line![2]).toMatch(/^a \[fake\] linex+$/);
    expect(line![2]).toHaveLength(200);
  });

  it("a permission our app lacks is told to us, but not for a cancel or an address nobody started", async () => {
    const ours = async () => (await liveFaults()).map((f) => f.text);
    await prisma.transientEntry.deleteMany();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await arrive("error=user_cancelled_login");
    await callback(new Request("http://x/api/v1/integrations/linkedin/callback?state=made-up&error=unauthorized_scope_error"), { params: Promise.resolve({ provider: "linkedin" }) });
    expect(await ours()).toEqual([]);
    await arrive("error=invalid_scope_error");
    expect(await ours()).toEqual(["LinkedIn refuses to connect anyone: our app lacks a permission we ask for"]);
  });

  it("from the phone, a login with more than 50 Pages connects none and says so", async () => {
    const complete = async () => completeConnect({ provider: "LINKEDIN", state: await createConnectState({ ...scope(), userId: owner.id, provider: "LINKEDIN", client: "mobile" }), code: "c", userId: owner.id });
    pages = Array.from({ length: 51 }, (_, i) => i + 1);
    await expect(complete()).rejects.toMatchObject({ connect: "connect-too-many-pages" });
    expect(await prisma.integrationConnection.count({ where: scope() })).toBe(0);
    pages.pop();
    expect((await complete()).connections).toHaveLength(50);
  });
});

describe("by hand or through a Page", () => {
  it("no Page: by hand, as before; a Page: published through it", async () => {
    const id = await approved({ scheduledFor: soon() });
    const x = await approved({}, "X_POST");
    let s = await state(id);
    expect([s.requirements.provider, s.accounts, s.goesOut, s.readiness.blockers.map((b) => b.code)]).toEqual([null, [], { channel: "LinkedIn", account: null }, ["manual"]]);
    expect(await stages(id)).toContain("manual");
    expect(await disconnectedPosts(new Date(), scope())).toEqual([]);
    const c = await page({ displayName: "Oak" });
    s = await state(id);
    expect([s.requirements.provider, s.accounts, s.readiness]).toEqual(["LINKEDIN", [{ id: c, displayName: "Oak" }], { ready: true, blockers: [] }]);
    // Auto-publish won't choose the Page, so the approver isn't told it goes out there.
    expect(s.goesOut).toEqual({ channel: "LinkedIn", account: null });
    expect(await stages(id)).toContain("scheduled");
    expect((await state(x)).requirements.provider).toBeNull();
    const seen = async (post: string) => ((await (await preview(new Request("http://x/"), params({ contentId: post }))).json()) as { byHand: boolean }).byHand;
    expect([await seen(id), await seen(x)]).toEqual([false, true]);
  });

  it("the idea window and Track say it per channel and post", async () => {
    const idea = await prisma.opportunity.create({ data: { ...scope(), dedupeKey: "li", title: "Care", summary: "s", angle: "a", channels: ["LINKEDIN_POST"], decision: "RECOMMEND", reason: "r", score: 50 } });
    await approved({ opportunityId: idea.id });
    const hand = async () => {
      const start = await ideaPlanStart({ ...scope() }, idea.id);
      const track = await trackIdeas(scope(), parseTrackQuery(new URLSearchParams()) as TrackQuery, { decide: true, accounts: true, runs: false });
      return [start.channels.filter((c) => c.byHand).map((c) => c.channel), track.ideas[0]!.posts.map((p) => [p.byHand, p.channelByHand])];
    };
    expect(await hand()).toEqual([["LINKEDIN_POST", "X_POST"], [[false, true]]]);
    await page({ status: "ERROR" });
    expect(await hand()).toEqual([["X_POST"], [[false, false]]]);
  });

  it("the login ended: reconnect it, not by hand, and the post counts as disconnected", async () => {
    await page({ status: "ERROR" });
    const id = await approved({ scheduledFor: soon() });
    const s = await state(id);
    const reconnect = { code: "connect", message: "Reconnect the LinkedIn account to publish this post.", action: "connect" };
    expect([s.requirements.provider, s.accounts, s.readiness.blockers]).toEqual(["LINKEDIN", [], [reconnect]]);
    const unsaved = await unsavedPreview({ ...scope(), userId: owner.id }, id, perms, { caption: "Oak" });
    expect(unsaved.unsaved.readiness.blockers).toContainEqual(reconnect);
    expect((await disconnectedPosts(new Date(), scope())).map((p) => p.id)).toEqual([id]);
  });

  it("how a post went out is said the same everywhere, whatever is connected or switched off since", async () => {
    const said = async (id: string) => {
      const track = await trackIdeas(scope(), parseTrackQuery(new URLSearchParams()) as TrackQuery, { decide: true, accounts: true, runs: false });
      const seen = (await (await preview(new Request("http://x/"), params({ contentId: id }))).json()) as { byHand: boolean };
      return [track.rest!.posts.find((p) => p.id === id)!.channelByHand, seen.byHand, (await state(id)).requirements.provider === null, (await stages(id)).includes("manual")];
    };
    const [hand, app] = [[true, true, true, true], [false, false, false, false]];
    const byPerson = await approved();
    await registerManualPost({ ...scope(), userId: owner.id }, byPerson, undefined);
    const c = await page();
    const through = await approved();
    await publish(through, c);
    await executePublication({ attemptId: (await attempt(through)).id });
    const booked = await approved();
    await publish(booked, c, soon());
    const open = await approved();
    expect([await said(byPerson), await said(through), await said(booked), await said(open)]).toEqual([hand, app, app, app]);
    vi.stubEnv("LINKEDIN_ENABLED", "false");
    expect([await said(byPerson), await said(through), await said(booked), await said(open)]).toEqual([hand, app, app, hand]);
    vi.stubEnv("LINKEDIN_ENABLED", "true");
    await disconnect(req(), params({ connectionId: c }));
    expect([await said(byPerson), await said(through), await said(booked), await said(open)]).toEqual([hand, app, hand, hand]);
  });

  it("a post already booked or posted by hand keeps its history whatever is connected later", async () => {
    const hand = await approved();
    await registerManualPost({ ...scope(), userId: owner.id }, hand, undefined);
    const c = await page();
    expect(await stages(hand)).toContain("manual");
    const through = await approved();
    expect((await publish(through, c)).status).toBe(200);
    await executePublication({ attemptId: (await attempt(through)).id });
    await disconnect(req(), params({ connectionId: c }));
    expect(await stages(through)).toContain("scheduled");
    expect(await stages(await approved())).toContain("manual");
  });
});

describe("publishing", () => {
  it("goes out on the chosen Page with its picture, and is recorded with its link", async () => {
    await page();
    const second = await page();
    const id = await approved();
    expect((await publish(id, second)).body.warnings).toBeUndefined();
    await executePublication({ attemptId: (await attempt(id)).id });
    expect(await attempt(id)).toMatchObject({ status: "PUBLISHED", connectionId: second, externalId: "urn:li:share:71", externalUrl: "https://www.linkedin.com/feed/update/urn:li:share:71", error: null });
    expect(await status(id)).toBe("PUBLISHED");
    const sent = JSON.parse(String(linkedin.mock.calls.find(([u]) => u.endsWith("/rest/posts"))![1]!.body)) as { author: string; commentary: string; content: unknown };
    expect(sent).toMatchObject({ author: `urn:li:organization:${n}`, commentary: "Oak table\n\n{hashtag|\\#|oak}", content: { media: { id: "urn:li:image:A" } } });
  });

  it.each([
    [401, "FAILED", "APPROVED", "ERROR"],
    [403, "FAILED", "APPROVED", "ACTIVE"],
    [429, "FAILED", "APPROVED", "ACTIVE"],
    [500, "PENDING_VERIFY", "SCHEDULED", "ACTIVE"],
  ])("a %s to the post: attempt %s, post %s, account %s", async (code, attemptStatus, itemStatus, accountStatus) => {
    const c = await page();
    const id = await approved();
    await publish(id, c);
    posted = () => json({ message: "raw words" }, code);
    await executePublication({ attemptId: (await attempt(id)).id });
    const a = await attempt(id);
    expect([a.status, await status(id), (await prisma.integrationConnection.findUniqueOrThrow({ where: { id: c } })).status]).toEqual([attemptStatus, itemStatus, accountStatus]);
    expect(a.error).not.toContain("raw words");
    expect(calls().filter((p) => p === "/rest/posts")).toHaveLength(1);
  });

  it.each([[401, "ERROR"], [403, "ACTIVE"]])("a %s to a picture's upload: nothing posted, account %s", async (code, accountStatus) => {
    const c = await page();
    const id = await approved();
    await publish(id, c);
    uploaded = () => json({}, code);
    await executePublication({ attemptId: (await attempt(id)).id });
    expect([(await attempt(id)).status, await status(id), (await prisma.integrationConnection.findUniqueOrThrow({ where: { id: c } })).status]).toEqual(["FAILED", "APPROVED", accountStatus]);
    expect(calls()).not.toContain("/rest/posts");
  });

  it("two workers on one post: it goes out once", async () => {
    const id = await approved();
    await publish(id, await page());
    const attemptId = (await attempt(id)).id;
    await Promise.all([executePublication({ attemptId }), executePublication({ attemptId })]);
    expect(calls().filter((p) => p === "/rest/posts")).toHaveLength(1);
    expect((await attempt(id)).status).toBe("PUBLISHED");
  });

  it("posted, but our save fails: a person checks the Page, and it is never sent again", async () => {
    const id = await approved();
    await publish(id, await page());
    const attemptId = (await attempt(id)).id;
    posted = () => {
      vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(new Error("pool timeout"));
      return json({}, 201, { "x-restli-id": "urn:li:share:72" });
    };
    await executePublication({ attemptId });
    await executePublication({ attemptId });
    expect([(await attempt(id)).status, await status(id)]).toEqual(["PENDING_VERIFY", "SCHEDULED"]);
    expect(calls().filter((p) => p === "/rest/posts")).toHaveLength(1);
  });

  it("the worker is lost while a picture is sent: a person checks, and one still running posts nothing", async () => {
    const id = await approved();
    await publish(id, await page());
    const attemptId = (await attempt(id)).id;
    let go = () => {};
    const sending = new Promise<void>((started) => {
      uploaded = () => { started(); return new Promise((done) => { go = () => done(new Response(null, { status: 201 })); }); };
    });
    const run = executePublication({ attemptId });
    await sending;
    await onPublishJobLost({ attemptId });
    go();
    await run;
    expect([(await attempt(id)).status, await status(id)]).toEqual(["PENDING_VERIFY", "SCHEDULED"]);
    expect(calls()).not.toContain("/rest/posts");
  });

  it("auto-publish never chooses a Page, not even the only one, and says nothing; a post that names one goes out", async () => {
    const c = await page();
    const open = await approved({ scheduledFor: soon() });
    await autoPublish({ ...scope(), userId: owner.id }, open);
    expect(await status(open)).toBe("APPROVED");
    expect(await prisma.notification.count()).toBe(0);
    const named = await approved({ scheduledFor: soon(3), connectionId: c });
    await autoPublish({ ...scope(), userId: owner.id }, named);
    expect(await attempt(named)).toMatchObject({ status: "SCHEDULED", connectionId: c });
  });

  it("booking or moving past the login's end is allowed and says so", async () => {
    const c = await page({ displayName: "Oak", tokenExpiresAt: new Date("2031-02-14T10:00:00Z") });
    const id = await approved();
    const before = new Date("2031-02-10T10:00:00Z");
    expect((await publish(id, c, before)).body.warnings).toBeUndefined();
    const move = (from: Date, to: Date) => setPostDate({ ...scope(), userId: owner.id, perms, itemId: id, from, to, requestId: `r-${to.getTime()}` });
    const after = new Date("2031-02-20T10:00:00Z");
    const message = "The login for Oak ends on 14 February, before this post goes out. Reconnect it before then.";
    expect((await move(before, after)).warnings).toContainEqual({ code: "loginEnds", message });
    const other = await approved();
    expect((await publish(other, c, after)).body.warnings).toEqual([{ code: "loginEnds", message }]);
  });

  it("a login that ends within a week rings the bell once, for those who can reconnect", async () => {
    await page({ tokenExpiresAt: soon(5) });
    await sweepProblems(new Date());
    await sweepProblems(new Date());
    const rows = await prisma.notification.findMany({ where: { kind: "ACCOUNT_PROBLEM" } });
    expect(rows.map((r) => [r.userId, (r.data as { cause: string }).cause])).toEqual([[owner.id, "access-ending"]]);
  });
});

describe("disconnecting", () => {
  it("the post goes back to by hand, and whoever booked it is told", async () => {
    const c = await page();
    const id = await approved({ ownerId: booker.id });
    who.userId = booker.id;
    await publish(id, c, soon());
    who.userId = owner.id;
    const res = await disconnect(req(), params({ connectionId: c }));
    expect(res.status).toBe(200);
    expect([await status(id), (await attempt(id)).status, (await state(id)).requirements.provider]).toEqual(["APPROVED", "CANCELLED", null]);
    const notices = await listNotifications(booker.id, ws);
    expect(JSON.stringify(notices)).toContain("no longer goes out by itself");
    const rows = await prisma.notification.findMany({ where: { kind: { not: "POST_DATE" } } }); // booking told the approver its date
    expect(rows.map((r) => [r.userId, r.kind, (r.data as { cause?: string }).cause])).toEqual([[booker.id, "PUBLISH_PROBLEM", "disconnected"]]);
  });

  it("with another Page left, posts stay on LinkedIn and one that named the old Page counts as disconnected", async () => {
    const c = await page();
    await page();
    const id = await approved({ scheduledFor: soon(), connectionId: c });
    await disconnect(req(), params({ connectionId: c }));
    expect((await state(id)).requirements.provider).toBe("LINKEDIN");
    expect((await disconnectedPosts(new Date(), scope())).map((p) => p.id)).toEqual([id]);
  });
});

describe("without a Page", () => {
  it("says a Page can be connected only once LinkedIn lets us, and never asks LinkedIn for it", async () => {
    await prisma.transientEntry.deleteMany();
    const id = await approved();
    const says = async () => (await state(id)).readiness.blockers.map((b) => b.message).join();
    expect(await says()).toContain("can't be published automatically yet");
    expect(linkedin).not.toHaveBeenCalled();
    await connections(req(), params());
    expect(await says()).toContain("Connect a Page in Connections to publish them from here.");
    expect((await state(await approved({}, "X_POST"))).readiness.blockers[0]!.message).toContain("can't be published automatically yet");
    vi.stubEnv("LINKEDIN_ENABLED", "false");
    expect(await says()).toContain("can't be published automatically yet");
  });
});

describe("switched off", () => {
  it("everything is by hand, the Page isn't shown and none can be connected, a booked post isn't sent and whoever booked or owns it is told, and nothing else rings", async () => {
    const c = await page({ tokenExpiresAt: soon(5) });
    const id = await approved({ connectionId: c });
    const booked = await approved({ ownerId: booker.id });
    await publish(booked, c, soon());
    await prisma.notification.deleteMany();
    const { runAt } = await attempt(booked);
    vi.stubEnv("LINKEDIN_ENABLED", "false");
    const s = await state(id);
    expect([s.requirements.provider, s.accounts]).toEqual([null, []]);
    const body = (await (await connections(req(), params())).json()) as { connections: unknown[]; providers: { provider: string; configured: boolean }[] };
    expect(body.connections).toEqual([]);
    expect(body.providers.find((p) => p.provider === "LINKEDIN")).toMatchObject({ configured: false });
    expect((await publish(id, c)).status).toBe(400);
    await prisma.contentItem.update({ where: { id }, data: { scheduledFor: soon() } });
    await autoPublish({ ...scope(), userId: owner.id }, id);
    await sweepProblems(new Date());
    expect(await prisma.notification.count()).toBe(0);
    await expect(setPostDate({ ...scope(), userId: owner.id, perms, itemId: booked, from: runAt, to: soon(9), requestId: "off-move" })).rejects.toThrow("switched off");
    await executePublication({ attemptId: (await attempt(booked)).id });
    expect(await attempt(booked)).toMatchObject({ status: "FAILED", error: expect.stringContaining("Nothing was posted") });
    expect(await status(booked)).toBe("APPROVED");
    // Switched off isn't disconnected: the history keeps the Page's name.
    const name = (await prisma.integrationConnection.findUniqueOrThrow({ where: { id: c } })).displayName;
    expect((await state(booked)).attempts[0]).toMatchObject({ status: "FAILED", account: name });
    vi.stubEnv("LINKEDIN_ENABLED", "true");
    await prisma.integrationConnection.update({ where: { id: c }, data: { status: "ERROR" } });
    expect((await state(booked)).attempts[0]!.account).toBe(name);
    await disconnect(req(), params({ connectionId: c }));
    expect((await state(booked)).attempts[0]!.account).toBe("Disconnected account");
    const told = await prisma.notification.findMany();
    expect(told.map((t) => [t.userId, t.kind, (t.data as { itemId: string }).itemId]).sort()).toEqual([[owner.id, "PUBLISH_PROBLEM", booked], [booker.id, "PUBLISH_PROBLEM", booked]].sort());
    expect(JSON.stringify(await listNotifications(booker.id, ws))).toContain("was switched off, so this post didn't go out");
    expect(linkedin).not.toHaveBeenCalled();
  });
});
