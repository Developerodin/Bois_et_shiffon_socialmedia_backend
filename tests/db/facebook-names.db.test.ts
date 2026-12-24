import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: who.userId } }) }));
vi.mock("@/server/jobs/runner", async (orig) => ({ ...(await orig<object>()), kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));
vi.mock("@/server/agents/engine", async (orig) => ({ ...(await orig<object>()), startAgentRun: vi.fn(async () => ({ id: "run" })) }));
vi.mock("@/server/services/x-allowed", async (orig) => {
  const real = await orig<typeof import("@/server/services/x-allowed")>();
  return { ...real, channelsOff: vi.fn(real.channelsOff) };
});
vi.mock("@/server/storage/media", async (orig) => ({ ...(await orig<object>()), signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`), mediaExists: vi.fn(async () => true) }));

import type { ContentChannel, Prisma } from "@prisma/client";
import { GET as list, POST as create } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { GET as summary } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/summary/route";
import { GET as open, POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { GET as preview } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/preview/route";
import { startWorkflow } from "@/server/content/workflow";
import { parseTrackQuery, trackIdeas, type TrackQuery } from "@/server/content/idea-track";
import { encryptCredentials } from "@/server/crypto/credentials";
import { duePosts } from "@/server/data/post-metric-sync";
import { postsWithMetrics } from "@/server/data/post-metrics-read";
import { prisma } from "@/server/db/prisma";
import { autoPublish } from "@/server/services/automations";
import { ideaPlanStart, planIdea } from "@/server/services/idea-plan";
import { setPostDate } from "@/server/services/post-date";
import { executePublication, packageHash } from "@/server/services/publishing";
import { channelsOff } from "@/server/services/x-allowed";

/**
 * A Facebook Reel or story in the database (made by a later release, then gone back): it can't be booked, moved or
 * posted, and everywhere says why. Posts to the same Page go on. Nothing real is called.
 */
const PERMS = ["brand.read", "content.read", "content.create", "content.approve", "publish.execute"];
const perms = new Set(PERMS);
let ws: string;
let brand: string;
let owner: string;
let page: string;
const scope = () => ({ workspaceId: ws, brandId: brand });
const params = (more: object = {}) => ({ params: Promise.resolve({ ...scope(), ...more }) as never });
const outside = vi.fn(async (_url: string, _init?: RequestInit): Promise<Response> => { throw new Error("no network in tests"); });
const pic = () => `${ws}/${brand}/1.jpg`;
const clip = () => `${ws}/${brand}/clip.mp4`;
const soon = () => new Date(Date.now() + 2 * 86_400_000);

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-fb-names" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  await prisma.brandProfile.create({ data: { ...scope(), timeZone: "UTC", automations: { autoPublish: true } } });
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: PERMS } });
  owner = (await prisma.user.create({ data: { email: "owner@fb-names.test", name: "owner" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner, roleId: role.id } });
  page = (await prisma.integrationConnection.create({
    data: {
      ...scope(), provider: "META", externalAccountId: "page1", displayName: "Oak Page", status: "ACTIVE", scopes: [], connectedByUserId: owner,
      encryptedCredentials: encryptCredentials({ accessToken: "a" }, 1), credentialKeyVersion: 1,
    },
  })).id;
  await prisma.mediaUpload.create({ data: { ...scope(), key: clip(), kind: "reel", status: "VERIFIED", bytes: 1000, durationSec: 20, width: 1080, height: 1920, createdBy: owner } });
});
beforeEach(async () => {
  who.userId = owner;
  outside.mockClear();
  vi.stubGlobal("fetch", outside);
  for (const m of ["warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  await prisma.contentItem.deleteMany({ where: { brandId: brand } });
  await prisma.notification.deleteMany({ where: { brandId: brand } });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const REEL = "FACEBOOK_REEL", STORY = "FACEBOOK_STORY", POST = "FACEBOOK_POST";
const words = (more: object = {}) => ({ hook: "", caption: "Oak table", hashtags: [], slides: [], script: [], pinTitle: "", altText: "", photoKeys: [], ...more });
const frames = () => ({ frames: Array.from({ length: 3 }, (_, i) => ({ headline: `F${i}`, mediaKind: "photo", mediaKey: pic(), renderedKey: pic() })), caption: "" });
async function approved(channel: ContentChannel, body: object, item: object = {}) {
  const it = await prisma.contentItem.create({ data: { ...scope(), title: "Oak", channel, status: "APPROVED", ...item } });
  const v = await prisma.contentVersion.create({ data: { contentItemId: it.id, version: 1, createdBy: owner, body: body as Prisma.InputJsonValue } });
  await prisma.approvalDecision.create({ data: { ...scope(), contentItemId: it.id, contentVersionId: v.id, verdict: "APPROVED", userId: owner, packageHash: packageHash(it, v) } });
  return { id: it.id, versionId: v.id, hash: packageHash(it, v) };
}
/** A post booked as a later release would have booked it. */
async function booked(channel: ContentChannel, body: object, target: object, runAt = soon()) {
  const p = await approved(channel, body, { status: "APPROVED" });
  await prisma.contentItem.update({ where: { id: p.id }, data: { status: "SCHEDULED", scheduledFor: runAt } });
  const a = await prisma.publicationAttempt.create({
    data: { ...scope(), contentItemId: p.id, contentVersionId: p.versionId, packageHash: p.hash, connectionId: page, provider: "META", target, runAt, createdByUserId: owner },
  });
  return { id: p.id, attemptId: a.id, runAt };
}
const target = (more: object = {}) => ({ boardId: null, imageUrl: null, media: [], links: [], videoUrl: null, videoKey: null, ...more });
const send = async (id: string, body: object) => {
  const res = await act(new Request("http://x/", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), params({ contentId: id }));
  return { status: res.status, text: await res.text() };
};
const book = (id: string) => send(id, { action: "publish", version: 1, connectionId: page, runAt: soon().toISOString() });
const attempts = (contentItemId: string) => prisma.publicationAttempt.findMany({ where: { contentItemId } });
const row = (id: string) => prisma.contentItem.findUniqueOrThrow({ where: { id } });

const KINDS = [
  ["a Reel with a clip", REEL, () => words({ videoKey: clip() }), () => target({ videoKey: clip() })],
  ["a Reel without a clip", REEL, () => words(), () => target()],
  ["a story", STORY, frames, () => ({ story: true, frames: 3, progress: [] })],
] as const;

describe.each(KINDS)("%s", (_name, channel, body, booking) => {
  const what = channel === REEL ? "Facebook Reels" : "Facebook stories";

  it("approved, can't be booked", async () => {
    const { id } = await approved(channel, body());
    const res = await book(id);
    expect(res.status).toBe(409);
    expect(res.text).toContain(`Posting to ${what} is switched off on this server`);
    expect(await attempts(id)).toEqual([]);
    expect((await row(id)).status).toBe("APPROVED");
  });

  it("approved, says it is switched off before anyone presses, on the post and in its preview", async () => {
    const { id } = await approved(channel, body());
    type Said = { readiness: { ready: boolean; blockers: { code: string; message: string }[] } };
    const post = (await (await open(new Request("http://x/"), params({ contentId: id }))).json()) as Said;
    const seen = (await (await preview(new Request("http://x/"), params({ contentId: id }))).json()) as { version: Said };
    for (const { readiness } of [post, seen.version]) {
      expect(readiness.ready).toBe(false);
      expect(readiness.blockers).toContainEqual({ code: "off", message: `Posting to ${what} is switched off on this server.`, action: null });
    }
  });

  it("already booked, sends nothing at its time and says why", async () => {
    const { id, attemptId } = await booked(channel, body(), booking());
    await executePublication({ attemptId });
    expect(outside).not.toHaveBeenCalled();
    expect((await attempts(id))[0]).toMatchObject({ status: "FAILED", error: `Posting to ${what} is switched off on this server. Nothing was posted. Post it by hand.`, externalId: null });
    expect((await row(id)).status).toBe("APPROVED");
    expect(await prisma.notification.count({ where: { brandId: brand, kind: "PUBLISH_PROBLEM" } })).toBe(1);
  });

  it("booked, says everywhere that it won't go out, and can't be moved", async () => {
    const { id, runAt } = await booked(channel, body(), booking());
    const why = `This post won't go out at its time: posting to ${what} is switched off on this server. Cancel the schedule and post it by hand.`;
    const listed = ((await (await list(new Request("http://x/api"), params())).json()) as { items: { id: string; wontGoOut: string | null }[] }).items.find((i) => i.id === id)!;
    const tracked = (await trackIdeas(scope(), parseTrackQuery(new URLSearchParams()) as TrackQuery, { runs: true, accounts: true } as never)).rest!.posts.find((p) => p.id === id)!;
    const seen = (await (await preview(new Request("http://x/"), params({ contentId: id }))).json()) as { wontGoOut: string | null; accounts: unknown[] };
    const next = ((await (await summary(new Request("http://x/api"), params())).json()) as { channels: { channel: string; next: { wontGoOut?: string } | null }[] }).channels.find((c) => c.channel === channel)!.next!;
    expect([listed.wontGoOut, tracked.wontGoOut, seen.wontGoOut, next.wontGoOut]).toEqual([why, why, why, why]);
    expect(seen.accounts).toEqual([]);
    await expect(setPostDate({ ...scope(), userId: owner, perms, itemId: id, from: runAt, to: new Date(runAt.getTime() + 3_600_000), requestId: "r-1" })).rejects.toThrow(`Posting to ${what} is switched off on this server.`);
    expect(await attempts(id)).toMatchObject([{ status: "SCHEDULED" }]);
  });

  it("isn't booked by auto-publish, which doesn't call it a failure", async () => {
    const { id } = await approved(channel, body(), { scheduledFor: soon() });
    await autoPublish({ ...scope(), userId: owner }, id);
    expect(await attempts(id)).toEqual([]);
    expect(await prisma.auditEvent.count({ where: { entityId: id, action: "content.autopublish.failed" } })).toBe(0);
  });
});

// The switch opens in a later release: from then on the publisher's own stop is what keeps a Reel from going out as plain
// text, and it only works while the post's channel reaches it.
// Without its clip it is stopped a step earlier: a Reel's video must be the approved draft's.
it.each([
  ["with", clip, "Facebook Reels and stories can't be posted from here yet"],
  ["without", () => null, "This post's video isn't the approved draft's. Nothing was posted."],
])("a booked Reel %s a clip is stopped before anything is sent, when the switch lets it through", async (_with, videoKey, error) => {
  const key = videoKey();
  const { id, attemptId } = await booked(REEL, words(key ? { videoKey: key } : {}), target({ videoKey: key }));
  vi.mocked(channelsOff).mockResolvedValueOnce(() => false);
  await executePublication({ attemptId });
  expect(outside).not.toHaveBeenCalled();
  expect((await attempts(id))[0]).toMatchObject({ status: "FAILED", error: expect.stringContaining(error), externalId: null });
});

it("a story's frames are shown to the person who approves it", async () => {
  const { id } = await approved(STORY, { ...frames(), hook: "F0", cta: "", link: "", productIds: [], brandMark: false });
  await prisma.approvalDecision.deleteMany({ where: { contentItemId: id } });
  await prisma.contentItem.update({ where: { id }, data: { status: "AWAITING_APPROVAL" } });
  const post = (await (await open(new Request("http://x/"), params({ contentId: id }))).json()) as { frames: { n: number; headline: string }[] };
  expect(post.frames).toMatchObject([{ n: 1, headline: "F0" }, { n: 2, headline: "F1" }, { n: 3, headline: "F2" }]);
  const seen = (await (await preview(new Request("http://x/"), params({ contentId: id }))).json()) as { version: { frames: unknown[] } };
  expect(seen.version.frames).toHaveLength(3);
});

describe("Facebook posts on the same Page", () => {
  it("a photo post is booked and goes out", async () => {
    const { id } = await approved(POST, words({ photoKeys: [pic()] }));
    expect((await book(id)).status).toBe(200);
    const [a] = await attempts(id);
    expect(((await (await preview(new Request("http://x/"), params({ contentId: id }))).json()) as { wontGoOut: unknown; accounts: unknown[] })).toMatchObject({ wontGoOut: null, accounts: [{ displayName: "Oak Page" }] });
    outside.mockImplementationOnce(async () => new Response(JSON.stringify({ id: "9", post_id: "page1_9" }), { status: 200 }));
    await executePublication({ attemptId: a!.id });
    expect((await attempts(id))[0]).toMatchObject({ status: "PUBLISHED", externalId: "page1_9" });
    expect(outside).toHaveBeenCalledTimes(1);
    expect(String(outside.mock.calls[0]![0])).toMatch(/\/page1\/photos$/);
  });
  it("auto-publish still books one", async () => {
    const { id } = await approved(POST, words({ photoKeys: [pic()] }), { scheduledFor: soon() });
    await autoPublish({ ...scope(), userId: owner }, id);
    expect(await attempts(id)).toMatchObject([{ status: "SCHEDULED", connectionId: page }]);
  });
});

describe("changing the type", () => {
  const edit = (id: string, channel: string) => send(id, { action: "edit", version: 1, channel, body: { hook: "", caption: "Oak table", hashtags: [], slides: [], script: [], pinTitle: "", altText: "", photoKeys: [] } });
  it("a Reel can become a post, without its video", async () => {
    const { id } = await approved(REEL, words({ videoKey: clip() }));
    expect((await edit(id, POST)).status).toBe(200);
    expect((await row(id)).channel).toBe(POST);
    expect((await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version: 2 } })).body).not.toHaveProperty("videoKey");
  });
  it.each([REEL, STORY])("a post can't become %s", async (channel) => {
    const { id } = await approved(POST, words());
    const res = await edit(id, channel);
    expect([res.status, res.text]).toEqual([400, expect.stringContaining("type.notHere")]);
    expect((await row(id)).channel).toBe(POST);
  });
});

it("Plan post offers neither", async () => {
  const idea = await prisma.opportunity.create({ data: { ...scope(), title: "I", angle: "a", channels: [], dedupeKey: "i", summary: "s", decision: "RECOMMEND", reason: "r", score: 50 } });
  const offered = (await ideaPlanStart(scope(), idea.id)).channels;
  expect(offered.map((c) => c.channel)).not.toEqual(expect.arrayContaining([REEL]));
  expect(offered.map((c) => c.channel)).not.toEqual(expect.arrayContaining([STORY]));
  expect(offered.find((c) => c.channel === POST)!.accounts).toMatchObject([{ name: "Oak Page" }]);
});

it("numbers: neither is read, so a refusal can't touch the Page's other posts; a Reel is listed without numbers, a story isn't", async () => {
  const now = new Date();
  const out = async (channel: ContentChannel) => {
    const { id, attemptId } = await booked(channel, words(), target());
    await prisma.contentItem.update({ where: { id }, data: { status: "PUBLISHED" } });
    await prisma.publicationAttempt.update({ where: { id: attemptId }, data: { status: "PUBLISHED", externalId: `page1_${attemptId}`, publishedAt: new Date(now.getTime() - 86_400_000) } });
    return attemptId;
  };
  const [post, reel, story] = [await out(POST), await out(REEL), await out(STORY)];
  expect((await duePosts(scope(), now)).map((d) => d.id)).toEqual([post]);
  const day = (n: number) => new Date(now.getTime() + n * 86_400_000).toISOString().slice(0, 10);
  const shown = await postsWithMetrics(scope(), { from: day(-3), to: day(0) }, now, { stories: true });
  expect(new Set(shown.map((p) => p.attemptId))).toEqual(new Set([post, reel]));
  expect(shown.map((p) => p.attemptId)).not.toContain(story);
  expect(shown.find((p) => p.attemptId === reel)).toMatchObject({ channel: REEL, metrics: null, final: false });
});

describe.each([REEL, STORY] as const)("asked for by name, %s is refused", (channel) => {
  const made = () => prisma.contentItem.count({ where: { brandId: brand } });
  it("by New post, whichever kind of post is asked for", async () => {
    for (const more of [{ text: "Oak table" }, { text: "Oak table", videoKey: clip() }, { goal: "awareness" }]) {
      const res = await create(new Request("http://x/", { method: "POST", body: JSON.stringify({ channel, requestId: crypto.randomUUID(), ...more }) }), params());
      expect(res.status).toBe(400);
    }
    expect(await made()).toBe(0);
  });
  it("by Plan post and by a workflow", async () => {
    const idea = await prisma.opportunity.create({ data: { ...scope(), title: "I", angle: "a", channels: [], dedupeKey: `ask-${channel}`, summary: "s", decision: "RECOMMEND", reason: "r", score: 50 } });
    await expect(planIdea({ ...scope(), userId: owner }, idea.id, { requestId: crypto.randomUUID(), posts: [{ channel, connectionId: page, scheduledFor: soon().toISOString() }] })).rejects.toMatchObject({ code: "bad_channel" });
    const flow = { requestId: crypto.randomUUID(), source: "web-wizard", targets: [{ channel, connectionId: page }], productMode: "none" };
    await expect(startWorkflow(scope(), owner, flow, async () => {})).rejects.toThrow(`The agents can't plan ${channel}`);
    expect(await made()).toBe(0);
    expect(await prisma.contentWorkflow.count({ where: { brandId: brand } })).toBe(0);
  });
});
