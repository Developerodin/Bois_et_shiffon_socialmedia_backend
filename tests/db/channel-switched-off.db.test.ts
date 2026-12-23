import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: who.userId } }) }));
vi.mock("@/server/jobs/runner", async (orig) => ({ ...(await orig<object>()), kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));
vi.mock("@/server/agents/engine", async (orig) => ({ ...(await orig<object>()), startAgentRun: vi.fn(async () => ({ id: "run" })) }));
vi.mock("@/server/storage/media", async (orig) => ({ ...(await orig<object>()), signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`) }));

import { GET as connections } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/route";
import { DELETE as disconnect } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/[connectionId]/route";
import { POST as start } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/connections/start/route";
import { GET as list } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { GET as summary } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/summary/route";
import { POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { GET as preview, POST as unsaved } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/preview/route";
import { parseTrackQuery, trackIdeas, type TrackQuery } from "@/server/content/idea-track";
import { encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { ideaPlanStart } from "@/server/services/idea-plan";
import { setPostDate } from "@/server/services/post-date";
import { executePublication, packageHash, releaseState } from "@/server/services/publishing";

/** X and LinkedIn posts whose channel, account or allowance changed after they were made. Nothing real is called. */
const PERMS = ["brand.read", "content.read", "content.create", "content.approve", "publish.execute", "integrations.manage"];
const perms = new Set(PERMS);
let ws: string;
let brand: string;
let owner: string;
const scope = () => ({ workspaceId: ws, brandId: brand });
const params = (more: object = {}) => ({ params: Promise.resolve({ ...scope(), ...more }) as never });
const req = (body?: object) => new Request("http://x/", body ? { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } } : undefined);
const outside = vi.fn(async () => { throw new Error("no network in tests"); });

beforeAll(async () => {
  vi.stubEnv("CREDENTIALS_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64"));
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-channel-off", xAllowed: true } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: brand, timeZone: "UTC" } });
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: PERMS } });
  owner = (await prisma.user.create({ data: { email: "owner@off.test", name: "owner" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner, roleId: role.id } });
});
beforeEach(async () => {
  who.userId = owner;
  for (const p of ["X", "LINKEDIN"]) for (const [k, v] of Object.entries({ ENABLED: "true", CLIENT_ID: "id", CLIENT_SECRET: "s", REDIRECT_URI: "https://app/cb" })) vi.stubEnv(`${p}_${k}`, v);
  vi.stubGlobal("fetch", outside);
  for (const m of ["warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  await prisma.xSpend.deleteMany();
  await prisma.contentItem.deleteMany({ where: { brandId: brand } });
  await prisma.integrationConnection.deleteMany({ where: { brandId: brand } });
  await allow(true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const allow = (xAllowed: boolean) => prisma.workspace.update({ where: { id: ws }, data: { xAllowed } });
let n = 0;
const account = async (data: object = {}) => (await prisma.integrationConnection.create({
  data: {
    ...scope(), provider: "X", externalAccountId: String(++n), displayName: "@oak", status: "ACTIVE", scopes: [], connectedByUserId: owner,
    encryptedCredentials: encryptCredentials({ accessToken: "a", refreshToken: "r" }, 1), credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 40 * 86_400_000), ...data,
  },
})).id;
const page = (externalAccountId: string, data: object = {}) => account({ provider: "LINKEDIN", externalAccountId, displayName: "Oak", ...data });
const soon = () => new Date(Date.now() + 2 * 86_400_000);
async function approved(item: object = {}, caption = "Oak table") {
  const it = await prisma.contentItem.create({ data: { ...scope(), title: "Oak", channel: "X_POST", status: "APPROVED", ...item } });
  const v = await prisma.contentVersion.create({ data: { contentItemId: it.id, version: 1, createdBy: owner, body: { hook: "", caption, hashtags: [], slides: [], script: [], pinTitle: "", altText: "", photoKeys: [] } } });
  await prisma.approvalDecision.create({ data: { ...scope(), contentItemId: it.id, contentVersionId: v.id, verdict: "APPROVED", userId: owner, packageHash: packageHash(it, v) } });
  return it.id;
}
async function booked(connectionId: string, runAt = soon(), item: object = {}) {
  const id = await approved(item);
  const res = await act(req({ action: "publish", version: 1, connectionId, runAt: runAt.toISOString() }), params({ contentId: id }));
  expect(res.status).toBe(200);
  return { id, runAt };
}
const state = (id: string, more: object = {}, p: ReadonlySet<string> = perms) => releaseState({ ...scope(), ...more }, id, p, owner);
const codes = async (id: string, more: object = {}, p?: ReadonlySet<string>) => (await state(id, more, p)).readiness.blockers.map((b) => b.code);
const read = async (res: Response) => (await res.json()) as never;
type Listed = { items: { id: string; status: string; wontGoOut: string | null }[] };
type Preview = { wontGoOut: string | null; accounts: { displayName: string }[]; version: { premium: boolean | null; readiness: { blockers: { code: string }[] } } };
const seen = async (id: string) => ((await read(await preview(new Request("http://x/"), params({ contentId: id })))) as Preview);

describe("X stopped for one workspace", () => {
  it("its account is sent apart, and can be disconnected but not connected; off for the whole server it isn't sent", async () => {
    const id = await account();
    const get = async () => (await read(await connections(req(), params()))) as { connections: unknown[]; stopped?: { id: string; provider: string; displayName: string }[] };
    expect(await get()).not.toHaveProperty("stopped");
    await allow(false);
    const got = await get();
    expect(got.connections).toEqual([]);
    expect(got.stopped).toMatchObject([{ id, provider: "X", displayName: "@oak" }]);
    expect(JSON.stringify(got)).not.toMatch(/credential|accessToken/i);
    const refused = await start(req({ provider: "X" }), params());
    expect([refused.status, await refused.text()]).toEqual([409, expect.stringContaining("X isn't switched on for this workspace.")]);
    // Only for whoever can disconnect it.
    const role = (permissions: string[]) => prisma.role.updateMany({ where: { workspaceId: ws }, data: { permissions } });
    await role(["brand.read", "inbox.read", "publish.execute"]);
    expect(await get().finally(() => role(PERMS))).not.toHaveProperty("stopped");
    vi.stubEnv("X_ENABLED", "");
    expect(await get()).not.toHaveProperty("stopped");
    expect(await (await start(req({ provider: "X" }), params())).text()).toContain("X isn't switched on on this server.");
    vi.stubEnv("X_ENABLED", "true");
    expect((await disconnect(req(), params({ connectionId: id }))).status).toBe(200);
    expect(await get()).not.toHaveProperty("stopped");
  });

  it.each([["for this workspace", () => allow(false)], ["on this server", () => vi.stubEnv("X_ENABLED", "")]])("a booked post says it won't go out: switched off %s; its status and booking stay", async (where, off) => {
    const { id, runAt } = await booked(await account());
    const listed = async () => ((await read(await list(new Request("http://x/api"), params()))) as Listed).items.find((i) => i.id === id)!;
    const tracked = async () => (await trackIdeas(scope(), parseTrackQuery(new URLSearchParams()) as TrackQuery, { runs: true, accounts: true } as never)).rest!.posts.find((p) => p.id === id)!.wontGoOut;
    const next = async () => ((await read(await summary(new Request("http://x/api"), params()))) as { channels: { channel: string; next: { wontGoOut?: string } | null }[] }).channels.find((c) => c.channel === "X_POST")!.next;
    expect([(await listed()).wontGoOut, await tracked(), (await seen(id)).wontGoOut, (await next())!.wontGoOut]).toEqual([null, null, null, undefined]);
    await off();
    const why = `This post won't go out at its time: posting to X is switched off ${where}. Cancel the schedule and post it by hand.`;
    expect([(await listed()).wontGoOut, await tracked(), (await seen(id)).wontGoOut, (await next())!.wontGoOut]).toEqual([why, why, why, why]);
    expect((await listed()).status).toBe("SCHEDULED");
    const attempt = () => prisma.publicationAttempt.findFirstOrThrow({ where: { contentItemId: id } });
    expect(await attempt()).toMatchObject({ status: "SCHEDULED", runAt });
    await expect(setPostDate({ ...scope(), userId: owner, perms, itemId: id, from: runAt, to: new Date(runAt.getTime() + 3_600_000), requestId: "r-1" })).rejects.toThrow(`switched off ${where}.`);
    await executePublication({ attemptId: (await attempt()).id });
    expect((await attempt()).error).toBe(`Posting to this channel is switched off ${where}. Nothing was posted. Post it by hand.`);
    expect(outside).not.toHaveBeenCalled();
  });
});

describe("ready to publish", () => {
  const month = new Date().toISOString().slice(0, 7);
  const used = (amount: number) => prisma.xSpend.create({ data: { ...scope(), attemptId: `old-${++n}`, month, amount } });

  it("not once X's month is used up, for whoever approves too, and never for a post of a later month or one that fits", async () => {
    await account();
    const id = await approved();
    await used(9_985);
    expect(await codes(id)).toEqual([]); // $0.015 is left, and it costs that
    await used(1);
    expect(await codes(id)).toEqual(["xLimit"]);
    expect(await codes(id, {}, new Set(["brand.read", "content.approve"]))).toEqual(["xLimit"]);
    expect(await codes(id, { clientReviewer: true })).toEqual([]);
    expect((await seen(id)).version.readiness.blockers.map((b) => b.code)).toEqual(["xLimit"]);
    expect(await codes(await approved({ scheduledFor: new Date(Date.now() + 40 * 86_400_000) }))).toEqual([]);
  });

  it("LinkedIn with several Pages: only once one is chosen, and not when that one needs reconnecting", async () => {
    const one = await page("71", { displayName: "Oak" });
    const id = await approved({ channel: "LINKEDIN_POST" });
    expect(await codes(id)).toEqual([]);
    await page("72", { displayName: "Elm" });
    expect((await state(id)).readiness).toEqual({ ready: false, blockers: [{ code: "account", message: "Several LinkedIn Pages are connected. Choose the Page when you schedule or publish this post.", action: null }] });
    const planned = await approved({ channel: "LINKEDIN_POST", connectionId: one });
    expect(await codes(planned)).toEqual([]);
    await prisma.integrationConnection.update({ where: { id: one }, data: { status: "ERROR" } });
    expect((await state(planned)).readiness.blockers).toEqual([{ code: "account", message: "The Page this post was planned for needs reconnecting or was disconnected. Choose the Page to post from.", action: null }]);
  });
});

describe("which account", () => {
  it("X with several accounts: only once one is chosen; booking with one named still works", async () => {
    const one = await account();
    const id = await approved();
    expect(await codes(id)).toEqual([]);
    await account({ displayName: "@elm" });
    expect((await state(id)).readiness).toEqual({ ready: false, blockers: [{ code: "account", message: "Several X accounts are connected. Choose the account when you schedule or publish this post.", action: null }] });
    expect(await codes(await approved({ connectionId: one }))).toEqual([]);
    const waiting = await approved({ status: "AWAITING_APPROVAL" });
    await prisma.approvalDecision.deleteMany({ where: { contentItemId: waiting } });
    expect((await act(req({ action: "decide", version: 1, verdict: "APPROVED", seenScheduledFor: null }), params({ contentId: waiting }))).status).toBe(200);
    for (const post of [id, waiting]) {
      expect((await act(req({ action: "publish", version: 1, connectionId: one, runAt: soon().toISOString() }), params({ contentId: post }))).status).toBe(200);
      expect(await prisma.publicationAttempt.findFirst({ where: { contentItemId: post } })).toMatchObject({ status: "SCHEDULED", connectionId: one });
    }
    expect(outside).not.toHaveBeenCalled();
  });

  // One workflow, a copy for each account: advice to choose another would post it there twice.
  const copies = async (channel: "THREADS_POST" | "LINKEDIN_POST", provider: string) => {
    const [one, two] = [await account({ provider, displayName: "One" }), await account({ provider, displayName: "Two" })];
    const wf = await prisma.contentWorkflow.create({ data: { ...scope(), requestId: `wf-${++n}`, source: "MANUAL", createdByUserId: owner, input: { targets: [one, two, null].map((connectionId) => ({ channel, connectionId, draftOnly: !connectionId })) } } as never });
    const copy = (connectionId: string | null) => approved({ channel, connectionId, workflowId: wf.id });
    return { one, forOne: await copy(one), forTwo: await copy(two), draft: await copy(null) };
  };
  const said = async (id: string, p?: ReadonlySet<string>) => (await state(id, {}, p)).readiness.blockers;
  it.each([["THREADS_POST", "THREADS"], ["LINKEDIN_POST", "LINKEDIN"]] as const)("a workflow's copy on %s whose own account is broken, or that is draft only, never asks for another", async (channel, provider) => {
    const { one, forOne, forTwo, draft } = await copies(channel, provider);
    expect([await said(forOne), await said(forTwo)]).toEqual([[], []]);
    await account({ provider, displayName: "Three" });
    await prisma.integrationConnection.update({ where: { id: one }, data: { status: "ERROR" } });
    const blocker = (message: string) => [{ code: "account", message, action: null }];
    expect(await said(forOne)).toEqual(blocker("This post is for One, which needs reconnecting: it won't go out on its own."));
    expect(await said(draft)).toEqual(blocker("This post is draft only: nothing publishes it on its own."));
    expect(await said(forTwo)).toEqual([]);
    expect((await seen(forOne)).version.readiness.blockers).toEqual(blocker("This post is for One, which needs reconnecting: it won't go out on its own."));
    // Someone who isn't shown the accounts isn't told its name.
    expect((await said(forOne, new Set(["brand.read"])))[0]).toMatchObject({ message: "This post is for an account, which needs reconnecting: it won't go out on its own." });
  });
});

it("two LinkedIn Pages with the same name get their Page id wherever one is chosen; others keep their name", async () => {
  await page("71");
  await page("72");
  await page("73", { displayName: "Elm" });
  const id = await approved({ channel: "LINKEDIN_POST" });
  const names = ["Oak (71)", "Oak (72)", "Elm"];
  expect((await state(id)).accounts.map((a) => a.displayName)).toEqual(names);
  expect((await seen(id)).accounts.map((a) => a.displayName)).toEqual(names);
  const idea = await prisma.opportunity.create({ data: { ...scope(), title: "I", angle: "a", channels: [], dedupeKey: "i", summary: "s", decision: "RECOMMEND", reason: "r", score: 50 } });
  expect((await ideaPlanStart(scope(), idea.id)).channels.find((c) => c.channel === "LINKEDIN_POST")!.accounts.map((a) => a.name)).toEqual(names);
  const rows = ((await read(await connections(req(), params()))) as { connections: { displayName: string; accountId?: string }[] }).connections;
  expect(rows.map((r) => [r.displayName, r.accountId])).toEqual([["Oak", "71"], ["Oak", "72"], ["Elm", "73"]]);
});

it("X Premium reaches the preview, saved or not, and New post", async () => {
  await account({ xTier: "None" });
  const id = await approved();
  const premium = async () => {
    const draft = (await read(await unsaved(req({ body: { caption: "a".repeat(300), hashtags: [] } }), params({ contentId: id })))) as { unsaved: { premium: boolean | null } };
    const channels = ((await read(await summary(new Request("http://x/api"), params()))) as { channels: { channel: string; premium?: boolean }[] }).channels;
    return [(await seen(id)).version.premium, draft.unsaved.premium, channels.find((c) => c.channel === "X_POST")!.premium ?? false];
  };
  expect(await premium()).toEqual([false, false, false]);
  await prisma.integrationConnection.updateMany({ where: { brandId: brand }, data: { xTier: "Premium" } });
  expect(await premium()).toEqual([true, true, true]);
});
