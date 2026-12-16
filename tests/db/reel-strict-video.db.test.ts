import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
// Storage: nothing real. `exists` answers whether the reel's file is there (null: storage errors).
const store = vi.hoisted(() => ({ exists: true as boolean | null }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));
// Quality is only started here (asserted), never run: no AI.
vi.mock("@/server/agents/engine", async (orig) => ({ ...(await orig<object>()), startAgentRun: vi.fn(async () => ({ id: "run" })) }));
vi.mock("@/server/storage/media", async (orig) => ({
  ...(await orig<object>()),
  signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`),
  mediaExists: vi.fn(async () => {
    if (store.exists === null) throw new Error("storage down");
    return store.exists;
  }),
  mediaSize: vi.fn(async () => { throw new Error("no storage in this test"); }),
  mediaHead: vi.fn(async () => { throw new Error("no storage in this test"); }),
  deleteMedia: vi.fn(async () => {}),
}));

import { prisma } from "@/server/db/prisma";
import { encryptCredentials } from "@/server/crypto/credentials";
import { startAgentRun } from "@/server/agents/engine";
import { POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { POST as create } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { deleteMedia } from "@/server/storage/media";
import { purgeStaleUploads } from "@/server/stories/uploads";
import { executePublication, packageHash, releaseState } from "@/server/services/publishing";
import { setPostDate } from "@/server/services/post-date";
import { POST as PLAN } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/opportunities/[opportunityId]/plan/route";
import { POST as startWorkflow } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content-workflows/route";
import { briefAgent } from "@/server/agents/definitions/brief";
import { creatorAgent } from "@/server/agents/definitions/creator";
import { qualityAgent } from "@/server/agents/definitions/quality";
import { personOnlyBlockers } from "@/server/content/rewrite-cap";
import { checkDraft } from "@/server/content/rules";

/**
 * A non-Studio Instagram Reel posts exactly the video its approved draft names (owner's rule, 2026-12-03): a verified
 * clip upload of this brand, recorded on the version through `edit`; no video link at publish time, on any channel;
 * checked again just before posting. Studio reels and YouTube keep their own paths. Against a real database, with
 * Instagram and storage stubbed: nothing is sent anywhere.
 */
let ws: string;
let brand: string;
let otherBrand: string;
let conn: string;
let ytConn: string;
const editor = { id: "" };
const approver = { id: "" };
const graph = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async (url) => new Response(JSON.stringify({ id: String(url).includes("media_publish") ? "media-1" : "container-1", status_code: "FINISHED", permalink: "https://instagram.example/p/1" }), { status: 200 }));
const published = () => graph.mock.calls.filter(([u]) => String(u).includes("media_publish")).length;

beforeAll(async () => {
  vi.stubEnv("CREDENTIALS_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64"));
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-reel-strict" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  otherBrand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b2", displayName: "B2" } })).id;
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "content.read", "content.create", "content.approve", "publish.execute", "agents.run"] } });
  const user = async (email: string) => {
    const id = (await prisma.user.create({ data: { email, name: email } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: id, roleId: role.id } });
    return id;
  };
  editor.id = await user("editor@reel-strict.test");
  approver.id = await user("approver@reel-strict.test");
  const account = async (provider: "INSTAGRAM" | "YOUTUBE") => (await prisma.integrationConnection.create({
    data: {
      workspaceId: ws, brandId: brand, provider, externalAccountId: `acct-${provider}`, displayName: "Bois", status: "ACTIVE", scopes: [], connectedByUserId: editor.id,
      encryptedCredentials: encryptCredentials({ accessToken: "tok" }, 1), credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 30 * 86_400_000),
    },
  })).id;
  conn = await account("INSTAGRAM");
  ytConn = await account("YOUTUBE");
});
beforeEach(() => {
  who.userId = editor.id;
  store.exists = true;
  graph.mockClear();
  vi.stubGlobal("fetch", graph);
  vi.mocked(startAgentRun).mockClear();
});

let n = 0;
/** A clip of this brand's (or `brandId`'s), uploaded and checked as youtube/uploads.ts leaves it. */
async function clip(opts: { brandId?: string; status?: string; kind?: string } = {}) {
  const b = opts.brandId ?? brand;
  const key = `${ws}/${b}/clip-${++n}.mp4`;
  await prisma.mediaUpload.create({ data: { workspaceId: ws, brandId: b, key, kind: opts.kind ?? "reel", status: opts.status ?? "VERIFIED", bytes: 1000, createdBy: editor.id } });
  return key;
}
const body = { hook: "Oak", caption: "Oak table.", hashtags: ["#oak"], slides: [], script: ["One", "Two"], pinTitle: "", altText: "" };
async function approvedReel(extra: object = {}, opts: { studio?: boolean } = {}) {
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST reel", channel: "INSTAGRAM_REEL", status: "APPROVED", studio: opts.studio ?? false } });
  const version = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: "agent", body: { ...body, ...extra } } });
  await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: version.id, verdict: "APPROVED", userId: approver.id, packageHash: packageHash(item, version) } });
  return item.id;
}
const post = (id: string, payload: object) =>
  act(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content/${id}`, { method: "POST", body: JSON.stringify(payload), headers: { "content-type": "application/json" } }), {
    params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: id }) as never,
  });
const edit = (id: string, version: number, extra: object) => post(id, { action: "edit", version, body: { ...body, ...extra } });
const publish = (id: string, version: number, extra: object = {}) => post(id, { action: "publish", version, connectionId: conn, ...extra });
const problem = async (res: Response) => (await res.json()) as { title?: string; code?: string };
const attempts = (id: string) => prisma.publicationAttempt.findMany({ where: { contentItemId: id } });
/** Quality passes and an approver signs off `version` (as the run and the web would leave it). */
async function passAndApprove(id: string, version: number) {
  const v = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version } });
  await prisma.qualityCheck.create({ data: { contentVersionId: v.id, overall: "PASS", results: [] } });
  await prisma.contentItem.update({ where: { id }, data: { status: "AWAITING_APPROVAL" } });
  who.userId = approver.id;
  const res = await post(id, { action: "decide", version, verdict: "APPROVED", seenScheduledFor: null, noAutoPublish: true });
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
}

describe("a non-Studio reel's video is recorded on its draft", () => {
  it("a verified clip makes a new version: back to Quality, the approval gone, and publishing waits for a fresh one", async () => {
    const id = await approvedReel();
    const key = await clip();
    const res = await edit(id, 1, { videoKey: key });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { approvalValid: boolean }).approvalValid).toBe(false);
    const v2 = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id }, orderBy: { version: "desc" } });
    expect(v2).toMatchObject({ version: 2, body: expect.objectContaining({ videoKey: key, caption: body.caption }) });
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id } })).status).toBe("DRAFT_REVIEW");
    expect(startAgentRun).toHaveBeenCalledWith({ workspaceId: ws, brandId: brand, agentKey: "quality", trigger: "event", input: { itemId: id, version: 2 } });
    // No approval before Quality has passed, and the old one doesn't publish the new video.
    who.userId = approver.id;
    expect((await problem(await post(id, { action: "decide", version: 2, verdict: "APPROVED", seenScheduledFor: null }))).title).toBe("This post isn't waiting for approval");
    expect((await problem(await publish(id, 1))).title).toBe("A newer draft exists. It needs approval first.");
    expect((await problem(await publish(id, 2))).title).toBe("Only an approved version can be published");

    await passAndApprove(id, 2);
    expect((await publish(id, 2)).status).toBe(200);
    const [a] = await attempts(id);
    expect(a.target).toMatchObject({ videoKey: key, videoUrl: null, media: [] });
  });

  it("the same video sent back with a text change keeps it; nothing else sent back is 'Nothing changed'", async () => {
    const key = await clip();
    const id = await approvedReel({ videoKey: key });
    expect((await problem(await edit(id, 1, { videoKey: key }))).title).toBe("Nothing changed");
    expect((await edit(id, 1, { videoKey: key, caption: "New words." })).status).toBe(200);
    expect((await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version: 2 } })).body).toMatchObject({ videoKey: key, caption: "New words." });
  });

  it("keeps the claims to confirm when only the video changes", async () => {
    const id = await approvedReel({ videoKey: await clip(), needsConfirmation: ["Made in France"] });
    const next = await clip();
    expect((await edit(id, 1, { videoKey: next })).status).toBe(200);
    expect((await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version: 2 } })).body).toMatchObject({ videoKey: next, needsConfirmation: ["Made in France"] });
  });

  it("refuses another brand's video, a key with no upload record, and an upload that wasn't verified", async () => {
    const id = await approvedReel();
    const cases: [string, string][] = [
      [await clip({ brandId: otherBrand }), "another brand's folder"],
      [`${ws}/${brand}/never-uploaded.mp4`, "no record"],
      [await clip({ status: "PENDING" }), "not checked yet"],
      [await clip({ status: "REJECTED" }), "refused"],
      [await clip({ kind: "photo" }), "a photo row"],
      [await clip({ kind: "youtube" }), "a YouTube upload (YouTube's limits, not a reel's)"],
      [await clip({ kind: "video" }), "a story clip"],
      ["https://elsewhere.example/v.mp4", "a link"],
    ];
    // A row of the other brand's whose key sits in this brand's folder is still the other brand's.
    const planted = `${ws}/${brand}/planted.mp4`;
    await prisma.mediaUpload.create({ data: { workspaceId: ws, brandId: otherBrand, key: planted, kind: "reel", status: "VERIFIED", bytes: 1, createdBy: editor.id } });
    cases.push([planted, "planted"]);
    for (const [key, why] of cases) {
      const res = await edit(id, 1, { videoKey: key });
      expect(res.status, why).toBe(400);
      expect((await problem(res)).code, why).toBe("reel.videoUnknown");
    }
    expect(await prisma.contentVersion.count({ where: { contentItemId: id } })).toBe(1);
    expect(startAgentRun).not.toHaveBeenCalled();
  });

  it("refuses a stale version with 409", async () => {
    const id = await approvedReel();
    expect((await edit(id, 1, { videoKey: await clip() })).status).toBe(200);
    expect((await edit(id, 1, { videoKey: await clip() })).status).toBe(409);
    expect(await prisma.contentVersion.count({ where: { contentItemId: id } })).toBe(2);
  });

  it("hashtags typed in the caption count at a new approval; a reel approved before they did is booked and goes out", async () => {
    const typed = { videoKey: await clip(), caption: "Oak. #a #b #c", hashtags: ["#d", "#e", "#f"] };
    const id = await approvedReel(typed);
    const codes = async () => (await releaseState({ workspaceId: ws, brandId: brand }, id, new Set(["publish.execute"]), approver.id)).readiness.blockers.map((b) => b.code);
    expect(await codes()).not.toContain("hashtagsOver");
    expect((await publish(id, 1)).status).toBe(200);
    const [a] = await attempts(id);
    await executePublication({ attemptId: a.id });
    expect((await attempts(id))[0]).toMatchObject({ status: "PUBLISHED", error: null });
    expect(published()).toBe(1);

    // The same text waiting for a new approval: refused, and said beforehand.
    const again = await approvedReel(typed);
    await prisma.approvalDecision.deleteMany({ where: { contentItemId: again } });
    await prisma.contentItem.update({ where: { id: again }, data: { status: "AWAITING_APPROVAL" } });
    await prisma.qualityCheck.create({ data: { contentVersionId: (await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: again } })).id, overall: "PASS", results: [] } });
    who.userId = approver.id;
    expect((await problem(await post(again, { action: "decide", version: 1, verdict: "APPROVED", seenScheduledFor: null }))).title).toBe("Instagram takes 5 hashtags at most. Edit the post first.");

    // Two tags stuck together in one entry count as the one entry they were approved as.
    const stuck = await approvedReel({ videoKey: await clip(), hashtags: ["#oak#table", "#a", "#b", "#c", "#d"] });
    who.userId = editor.id;
    expect((await publish(stuck, 1)).status).toBe(200);

    // Over in its own list alone: never booked, as before.
    const list = await approvedReel({ videoKey: await clip(), hashtags: ["#a", "#b", "#c", "#d", "#e", "#f"] });
    expect((await problem(await publish(list, 1))).title).toBe("Instagram takes 5 hashtags at most. Edit the post first.");
  });

  it("a video changed after approval is a new version that needs its own approval; the booked one stops at posting", async () => {
    const first = await clip();
    const id = await approvedReel({ videoKey: first });
    expect((await publish(id, 1)).status).toBe(200);
    const [booked] = await attempts(id);
    // Edit needs the schedule cancelled first.
    expect((await edit(id, 1, { videoKey: await clip() })).status).toBe(409);
    await prisma.publicationAttempt.update({ where: { id: booked.id }, data: { status: "CANCELLED" } });
    await prisma.contentItem.update({ where: { id }, data: { status: "APPROVED" } });
    expect((await edit(id, 1, { videoKey: await clip() })).status).toBe(200);
    // A booking of v1 that slipped through still can't post: the seal is checked at posting.
    await prisma.publicationAttempt.update({ where: { id: booked.id }, data: { status: "SCHEDULED" } });
    await executePublication({ attemptId: booked.id });
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: booked.id } })).toMatchObject({ status: "FAILED", error: expect.stringMatching(/^The draft changed after approval/) });
    expect(graph).not.toHaveBeenCalled();
  });
});

describe("a reel made in New post from an uploaded video", () => {
  let r = 0;
  const requestId = () => `7c1d2e3f-4a5b-4c6d-8e7f-${String(++r).padStart(12, "0")}`;
  const make = (extra: object) =>
    create(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content`, { method: "POST", body: JSON.stringify({ channel: "INSTAGRAM_REEL", text: "Oak, oiled by hand", ...extra }) }), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
  const reels = () => prisma.contentItem.count({ where: { brandId: brand, channel: "INSTAGRAM_REEL" } });

  it("refuses another brand's clip, a YouTube upload, a refused one and one with no record, and makes nothing", async () => {
    const before = await reels();
    for (const key of [await clip({ brandId: otherBrand }), await clip({ kind: "youtube" }), await clip({ status: "REJECTED" }), `${ws}/${brand}/never-uploaded.mp4`]) {
      const res = await make({ videoKey: key, requestId: requestId() });
      expect(res.status, key).toBe(400);
      expect((await problem(res)).code, key).toBe("reel.videoUnknown");
    }
    expect(await reels()).toBe(before);
  });

  it("two requests at once with one id make one reel", async () => {
    const before = await reels();
    const same = { videoKey: await clip(), requestId: requestId() };
    const res = await Promise.all([make(same), make(same)]);
    expect(res.map((x) => x.status).sort()).toEqual([200, 201]);
    const [a, b] = await Promise.all(res.map(async (x) => ((await x.json()) as { id: string }).id));
    expect(a).toBe(b);
    expect(await reels()).toBe(before + 1);
  });

  it("waits for approval at once, and once approved it is booked with that video", async () => {
    const key = await clip();
    const { id } = (await (await make({ videoKey: key })).json()) as { id: string };
    expect(await prisma.contentItem.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "AWAITING_APPROVAL", studio: false, ownerId: editor.id });
    expect(startAgentRun).not.toHaveBeenCalled();
    who.userId = approver.id;
    const decided = await post(id, { action: "decide", version: 1, verdict: "APPROVED", seenScheduledFor: null, noAutoPublish: true });
    expect(decided.status, JSON.stringify(await decided.clone().json())).toBe(200);
    expect((await publish(id, 1)).status).toBe(200);
    expect((await attempts(id))[0]!.target).toMatchObject({ videoKey: key, videoUrl: null, media: [] });
  });

  it("asked for changes, it goes back to the person: no Creator run, and its video can be replaced", async () => {
    const { id } = (await (await make({ videoKey: await clip() })).json()) as { id: string };
    who.userId = approver.id;
    expect((await post(id, { action: "decide", version: 1, verdict: "CHANGES_REQUESTED", note: "Show the legs too" })).status).toBe(200);
    expect((await post(id, { action: "rewrite", version: 1 })).status).toBe(409);
    expect(startAgentRun).not.toHaveBeenCalled();
    who.userId = editor.id;
    const next = await clip();
    expect((await post(id, { action: "edit", version: 1, body: { ...body, hashtags: [], script: [], hook: "", caption: "Oak, oiled by hand", videoKey: next } })).status).toBe(200);
    expect((await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version: 2 } })).body).toMatchObject({ videoKey: next });
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id } })).status).toBe("AWAITING_APPROVAL");
  });

  it("the clean-up keeps the clip a reel uses and removes one no post was made from", async () => {
    const [used, unused] = [await clip(), await clip()];
    expect((await make({ videoKey: used })).status).toBe(201);
    await prisma.mediaUpload.updateMany({ where: { key: { in: [used, unused] } }, data: { createdAt: new Date(Date.now() - 8 * 86_400_000) } });
    await purgeStaleUploads();
    expect((await prisma.mediaUpload.findMany({ where: { key: { in: [used, unused] } }, select: { key: true } })).map((x) => x.key)).toEqual([used]);
    expect(deleteMedia).toHaveBeenCalledWith(unused);
    expect(deleteMedia).not.toHaveBeenCalledWith(used);
  });
});

describe("publishing a non-Studio reel", () => {
  it("refuses a video link sent through the API, on a reel and on any other channel, and books nothing", async () => {
    const id = await approvedReel({ videoKey: await clip() });
    const res = await publish(id, 1, { videoUrl: "https://elsewhere.example/v.mp4" });
    expect(res.status).toBe(400);
    expect(await problem(res)).toMatchObject({ code: "video.notApproved", title: expect.stringMatching(/^A reel posts the video on its approved draft/) });
    const noVideo = await approvedReel();
    expect((await problem(await publish(noVideo, 1, { videoUrl: "https://elsewhere.example/v.mp4" }))).code).toBe("video.notApproved");

    const fb = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST fb", channel: "INSTAGRAM_POST", status: "APPROVED" } });
    const v = await prisma.contentVersion.create({ data: { contentItemId: fb.id, version: 1, createdBy: editor.id, body: { ...body, photoKeys: [`${ws}/${brand}/a.jpg`] } } });
    await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: fb.id, contentVersionId: v.id, verdict: "APPROVED", userId: approver.id, packageHash: packageHash(fb, v) } });
    expect((await problem(await publish(fb.id, 1, { mediaKeys: [`${ws}/${brand}/a.jpg`], videoUrl: "https://elsewhere.example/v.mp4" }))).code).toBe("video.notApproved");
    expect(await prisma.publicationAttempt.count({ where: { contentItemId: { in: [id, noVideo, fb.id] } } })).toBe(0);
  });

  it("refuses a reel with no video recorded", async () => {
    const id = await approvedReel();
    expect(await problem(await publish(id, 1))).toMatchObject({ title: "This reel has no video yet", code: "reel.noVideo" });
    expect(await attempts(id)).toHaveLength(0);
  });

  it("refuses an approved draft whose video record is gone, or is another brand's", async () => {
    const id = await approvedReel({ videoKey: `${ws}/${brand}/no-record.mp4` });
    expect((await problem(await publish(id, 1))).code).toBe("reel.videoUnknown");
    const cross = await approvedReel({ videoKey: await clip({ brandId: otherBrand }) });
    expect((await problem(await publish(cross, 1))).code).toBe("reel.videoUnknown");
    expect(await prisma.publicationAttempt.count({ where: { contentItemId: { in: [id, cross] } } })).toBe(0);
  });

  it("posts the approved video, signed at posting time, once, however often the job runs", async () => {
    const key = await clip();
    const id = await approvedReel({ videoKey: key });
    expect((await publish(id, 1)).status).toBe(200);
    const [a] = await attempts(id);
    await executePublication({ attemptId: a.id });
    await executePublication({ attemptId: a.id });
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: "PUBLISHED", externalId: "media-1" });
    expect(published()).toBe(1);
    const container = graph.mock.calls.find(([u, init]) => String(u).endsWith("/media") && init)!;
    expect(String(container[1]!.body)).toContain(`video_url=${encodeURIComponent(`https://signed.example/${key}`)}`);
  });

  it("stops a booking with a video link, another video or a lost record before anything is sent", async () => {
    const key = await clip();
    const older = await clip();
    for (const [change, why] of [
      [{ target: { boardId: null, media: [], links: [], videoUrl: "https://elsewhere.example/v.mp4", videoKey: null } }, "a link booked before the rule"],
      [{ target: { boardId: null, media: [], links: [], videoUrl: "https://elsewhere.example/v.mp4", videoKey: key } }, "a link beside the key"],
      [{ target: { boardId: null, media: [], links: [], videoUrl: null, videoKey: older } }, "another of the brand's verified clips"],
      [{ target: { boardId: null, media: [], links: [], videoUrl: null, videoKey: null } }, "no key"],
      ["record", "the record deleted"],
    ] as const) {
      const id = await approvedReel({ videoKey: key });
      expect((await publish(id, 1)).status).toBe(200);
      const [a] = await attempts(id);
      if (change === "record") await prisma.mediaUpload.deleteMany({ where: { key } });
      else await prisma.publicationAttempt.update({ where: { id: a.id }, data: change });
      await executePublication({ attemptId: a.id });
      expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } }), why).toMatchObject({ status: "FAILED", error: expect.stringMatching(/^This post's video isn't the approved draft's\. Nothing was posted\./) });
      expect((await prisma.contentItem.findUniqueOrThrow({ where: { id } })).status, why).toBe("APPROVED");
    }
    expect(graph).not.toHaveBeenCalled();
  });

  it("Move refuses a booking that carries a video link or another video, and leaves it as it was", async () => {
    const key = await clip();
    const perms = new Set(["brand.read", "content.read", "content.create", "content.approve", "publish.execute"]);
    for (const target of [
      { boardId: null, media: [], links: [], videoUrl: "https://elsewhere.example/v.mp4", videoKey: key },
      { boardId: null, media: [], links: [], videoUrl: null, videoKey: await clip() },
    ]) {
      const id = await approvedReel({ videoKey: key });
      expect((await publish(id, 1, { runAt: new Date(Date.now() + 86_400_000).toISOString() })).status).toBe(200);
      const [a] = await attempts(id);
      await prisma.publicationAttempt.update({ where: { id: a.id }, data: { target } });
      const move = setPostDate({ workspaceId: ws, brandId: brand, userId: editor.id, perms, itemId: id, from: a.runAt, to: new Date(Date.now() + 2 * 86_400_000), requestId: `move-${a.id}` });
      await expect(move).rejects.toMatchObject({ status: 409, code: "date.targetStale" });
      expect(await attempts(id)).toEqual([expect.objectContaining({ id: a.id, status: "SCHEDULED" })]);
    }
    // An untampered booking still moves.
    const id = await approvedReel({ videoKey: key });
    expect((await publish(id, 1, { runAt: new Date(Date.now() + 86_400_000).toISOString() })).status).toBe(200);
    const [a] = await attempts(id);
    await setPostDate({ workspaceId: ws, brandId: brand, userId: editor.id, perms, itemId: id, from: a.runAt, to: new Date(Date.now() + 2 * 86_400_000), requestId: `move-${a.id}` });
    expect((await attempts(id)).find((x) => x.status === "SCHEDULED")!.target).toMatchObject({ videoKey: key, videoUrl: null });
  });

  it("stops when the approved file is missing from storage, or storage can't say, with nothing sent", async () => {
    for (const [exists, error] of [[false, /^The approved video is missing from storage\. Nothing was posted\./], [null, /^Couldn't check the approved video in storage\. Nothing was posted\./]] as const) {
      const id = await approvedReel({ videoKey: await clip() });
      expect((await publish(id, 1)).status).toBe(200);
      const [a] = await attempts(id);
      store.exists = exists;
      await executePublication({ attemptId: a.id });
      expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: "FAILED", error: expect.stringMatching(error) });
      expect((await prisma.contentItem.findUniqueOrThrow({ where: { id } })).status).toBe("APPROVED");
    }
    expect(graph).not.toHaveBeenCalled();
  });

  it("shows the approver the video, or says there is none", async () => {
    const perms = new Set(["content.approve", "publish.execute"]);
    const key = await clip();
    const withVideo = await approvedReel({ videoKey: key });
    expect(await releaseState({ workspaceId: ws, brandId: brand }, withVideo, perms, approver.id)).toMatchObject({ videoUrl: `https://signed.example/${key}`, hasVideo: true });
    const without = await approvedReel();
    expect(await releaseState({ workspaceId: ws, brandId: brand }, without, perms, approver.id)).toMatchObject({ videoUrl: null, hasVideo: false });
  });
});

describe("Studio reels and YouTube keep their own paths", () => {
  it("a Studio reel posts its render (no upload record), refuses a link, and its video can't be swapped by an edit", async () => {
    const render = `${ws}/${brand}/render-1.mp4`;
    const id = await approvedReel({ videoKey: render }, { studio: true });
    expect((await problem(await publish(id, 1, { videoUrl: "https://elsewhere.example/v.mp4" }))).title).toBe("This reel posts its own video");
    expect((await publish(id, 1)).status).toBe(200);
    const [a] = await attempts(id);
    expect(a.target).toMatchObject({ videoKey: render, videoUrl: null });
    // Its file isn't asked about (a render is always kept): only Instagram's answer counts, as before.
    store.exists = false;
    await executePublication({ attemptId: a.id });
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: "PUBLISHED" });
    expect(published()).toBe(1);
    // The page shows a Studio reel's video itself: the release panel isn't given a second one.
    expect(await releaseState({ workspaceId: ws, brandId: brand }, id, new Set(["publish.execute"]), approver.id)).not.toHaveProperty("videoUrl");

    const other = await approvedReel({ videoKey: render }, { studio: true });
    const res = await edit(other, 1, { videoKey: await clip() });
    expect(await problem(res)).toMatchObject({ title: "This reel posts its own video", code: "video.notEditable" });
    // The phone sends the version's whole body back: its own video unchanged is no change of video.
    expect((await edit(other, 1, { videoKey: render, caption: "New words." })).status).toBe(200);
    expect((await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: other, version: 2 } })).body).toMatchObject({ videoKey: render, caption: "New words." });
  });

  it("a YouTube post refuses a link and a new video through edit, and still schedules its own", async () => {
    const key = await clip();
    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST yt", channel: "YOUTUBE_VIDEO", status: "APPROVED" } });
    const v = await prisma.contentVersion.create({
      data: { contentItemId: item.id, version: 1, createdBy: editor.id, body: { ...body, videoKey: key, youtube: { title: "Oak", privacy: "unlisted", madeForKids: false, short: true, tags: [] } } },
    });
    await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: v.id, verdict: "APPROVED", userId: approver.id, packageHash: packageHash(item, v) } });
    expect((await problem(await post(item.id, { action: "edit", version: 1, body: { ...body, videoKey: await clip() } }))).code).toBe("video.notEditable");
    expect(await prisma.contentVersion.count({ where: { contentItemId: item.id } })).toBe(1);
    expect((await problem(await post(item.id, { action: "publish", version: 1, connectionId: ytConn, videoUrl: "https://elsewhere.example/v.mp4" }))).code).toBe("youtube.ownVideo");
    expect((await post(item.id, { action: "publish", version: 1, connectionId: ytConn })).status).toBe(200);
    expect((await attempts(item.id))[0].target).toMatchObject({ videoKey: key, videoUrl: null });
    expect(await releaseState({ workspaceId: ws, brandId: brand }, item.id, new Set(["publish.execute"]), approver.id)).toMatchObject({ videoUrl: `https://signed.example/${key}` });
  });

  it("a YouTube post edited with its whole body sent back (the phone) keeps its video", async () => {
    const key = await clip();
    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST yt", channel: "YOUTUBE_VIDEO", status: "APPROVED" } });
    await prisma.contentVersion.create({
      data: { contentItemId: item.id, version: 1, createdBy: editor.id, body: { ...body, videoKey: key, youtube: { title: "Oak", privacy: "unlisted", madeForKids: false, short: true, tags: [] } } },
    });
    expect((await post(item.id, { action: "edit", version: 1, body: { ...body, caption: "New words.", videoKey: key } })).status).toBe(200);
    expect((await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: item.id, version: 2 } })).body).toMatchObject({ videoKey: key, caption: "New words." });
  });
});

/** The Creator and Quality with the mock model's own answers (no AI): Quality's review finds nothing. */
const agentCtx = () =>
  ({
    runId: "test-run", userId: editor.id, brand: { workspaceId: ws, brandId: brand, displayName: "B" }, log: vi.fn(async () => {}),
    ai: { generateObject: async (input: { schemaName: string; mock: unknown }) => (input.schemaName === "quality_review" ? { results: [] } : input.mock) },
  }) as never;

describe("a rewrite of a reel with a video (owner's call: keep the video or choose a new one)", () => {
  async function reelInReview(extra: object) {
    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST reel rewrite", channel: "INSTAGRAM_REEL", status: "DRAFT_REVIEW", brief: { keyMessage: "Oil twice a year" } } });
    const v = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: "agent", body: { ...body, ...extra } } });
    // Blocked for its text, so the Creator rewrites it.
    await prisma.qualityCheck.create({ data: { contentVersionId: v.id, overall: "BLOCKER", results: [{ check: "Hook", status: "blocker", note: "Too vague" }] } });
    return item.id;
  }

  it("the Creator keeps the video, marked carried; approving then needs 'keep this video', which is recorded", async () => {
    const key = await clip();
    const id = await reelInReview({ videoKey: key });
    await creatorAgent.run(agentCtx(), { itemId: id });
    const v2 = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version: 2 } });
    expect(v2.body).toMatchObject({ videoKey: key, videoCarried: true });
    await qualityAgent.run(agentCtx(), { itemId: id });
    await prisma.contentItem.update({ where: { id }, data: { status: "AWAITING_APPROVAL" } });
    who.userId = approver.id;
    const state = await releaseState({ workspaceId: ws, brandId: brand }, id, new Set(["content.approve"]), approver.id);
    expect(state).toMatchObject({ hasVideo: true, videoCarried: true });

    const refused = await post(id, { action: "decide", version: 2, verdict: "APPROVED", seenScheduledFor: null, noAutoPublish: true });
    expect(refused.status).toBe(409);
    expect((await problem(refused)).code).toBe("approval.keepVideo");
    const ok = await post(id, { action: "decide", version: 2, verdict: "APPROVED", seenScheduledFor: null, noAutoPublish: true, keepVideo: true });
    expect(ok.status, JSON.stringify(await ok.clone().json())).toBe(200);
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { entityId: id, action: "content.approved" } });
    expect(audit.metadata).toMatchObject({ version: 2, keepVideo: true });
  });

  it("'keep this video' pinned to the draft shown never approves a newer one (approval.stale)", async () => {
    const key = await clip();
    const id = await reelInReview({ videoKey: key });
    const item = await prisma.contentItem.findUniqueOrThrow({ where: { id } });
    const v1 = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version: 1 } });
    await creatorAgent.run(agentCtx(), { itemId: id });
    await qualityAgent.run(agentCtx(), { itemId: id });
    await prisma.contentItem.update({ where: { id }, data: { status: "AWAITING_APPROVAL" } });
    const v2 = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version: 2 } });
    who.userId = approver.id;

    // Ticked while v1 was shown: the server refuses it for v2, whatever version number is sent.
    for (const version of [1, 2]) {
      const stale = await post(id, { action: "decide", version, verdict: "APPROVED", seenScheduledFor: null, noAutoPublish: true, keepVideo: true, packageHash: packageHash(item, v1) });
      expect(stale.status).toBe(409);
      expect((await problem(stale)).code).toBe("approval.stale");
    }
    // Pinned to v2, it still needs its own "keep this video".
    const unkept = await post(id, { action: "decide", version: 2, verdict: "APPROVED", seenScheduledFor: null, noAutoPublish: true, packageHash: packageHash(item, v2) });
    expect((await problem(unkept)).code).toBe("approval.keepVideo");
    const ok = await post(id, { action: "decide", version: 2, verdict: "APPROVED", seenScheduledFor: null, noAutoPublish: true, keepVideo: true, packageHash: packageHash(item, v2) });
    expect(ok.status, JSON.stringify(await ok.clone().json())).toBe(200);
  });

  it("choosing a new video clears the mark; a text edit keeps it", async () => {
    const id = await reelInReview({ videoKey: await clip(), videoCarried: true });
    expect((await edit(id, 1, { caption: "New words." })).status).toBe(200);
    expect((await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version: 2 } })).body).toMatchObject({ videoCarried: true });
    const next = await clip();
    expect((await edit(id, 2, { caption: "New words.", videoKey: next })).status).toBe(200);
    const v3 = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version: 3 } });
    expect(v3.body).toMatchObject({ videoKey: next });
    expect(v3.body).not.toHaveProperty("videoCarried");
  });

  it("the Creator doesn't carry a video to any other channel", async () => {
    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST post rewrite", channel: "INSTAGRAM_POST", status: "DRAFT_REVIEW", brief: { keyMessage: "Oil twice a year" } } });
    const v = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: "agent", body: { ...body, videoKey: await clip() } } });
    await prisma.qualityCheck.create({ data: { contentVersionId: v.id, overall: "BLOCKER", results: [{ check: "Hook", status: "blocker", note: "Too vague" }] } });
    await creatorAgent.run(agentCtx(), { itemId: item.id });
    const v2 = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: item.id, version: 2 } });
    expect(v2.body).not.toHaveProperty("videoKey");
    expect(v2.body).not.toHaveProperty("videoCarried");
  });
});

describe("Quality on a reel with no video", () => {
  it("blocks a non-Studio reel, as a person's blocker that starts no rewrite; a Studio reel and the Creator's own check aren't asked", async () => {
    const reel = { ...body, caption: "Oak table." };
    const rows = checkDraft("INSTAGRAM_REEL", reel, undefined, { studio: false });
    expect(rows).toContainEqual({ check: "Video", status: "blocker", note: expect.stringMatching(/no video/), person: true });
    expect(personOnlyBlockers(rows)).toBe(true);
    expect(checkDraft("INSTAGRAM_REEL", reel, undefined, { studio: true }).some((r) => r.check === "Video")).toBe(false);
    expect(checkDraft("INSTAGRAM_REEL", reel).some((r) => r.check === "Video")).toBe(false);
    expect(checkDraft("INSTAGRAM_REEL", { ...reel, videoKey: "k" }, undefined, { studio: false }).some((r) => r.check === "Video")).toBe(false);

    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST reel quality", channel: "INSTAGRAM_REEL", status: "DRAFT_REVIEW" } });
    await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: "agent", body: reel } });
    await qualityAgent.run(agentCtx(), { itemId: item.id });
    const check = await prisma.qualityCheck.findFirstOrThrow({ where: { version: { contentItemId: item.id } } });
    expect(check.overall).toBe("BLOCKER");
    expect(check.results).toContainEqual(expect.objectContaining({ check: "Video", status: "blocker", person: true }));
  });
});

describe("a reel a person planned from an idea", () => {
  const statusOf = async (id: string) => (await prisma.contentItem.findUniqueOrThrow({ where: { id } })).status;
  const versionsOf = (id: string) => prisma.contentVersion.count({ where: { contentItemId: id } });
  async function planned() {
    const idea = await prisma.opportunity.create({ data: { workspaceId: ws, brandId: brand, dedupeKey: `hand-reel-${++n}`, title: "Oiling a table", summary: "s", angle: "One cloth", reason: "r", decision: "RECOMMEND", channels: ["INSTAGRAM_REEL"], score: 50, status: "SHORTLISTED" } });
    const res = await PLAN(new Request("http://x", { method: "POST", body: JSON.stringify({ requestId: `hand-reel-request-${n}`, posts: [{ channel: "INSTAGRAM_REEL", connectionId: conn, scheduledFor: new Date(Date.now() + 3 * 86_400_000).toISOString() }] }) }), {
      params: Promise.resolve({ workspaceId: ws, brandId: brand, opportunityId: idea.id }) as never,
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { posts: { id: string }[] }).posts[0]!.id;
  }
  const row = (id: string) => prisma.contentItem.findUniqueOrThrow({ where: { id } });

  it("is finished by the person alone: text, video, approval, schedule, with the check only if asked for; the Brief writer and Creator leave it", async () => {
    const id = await planned();
    await briefAgent.run(agentCtx(), {}).catch(() => null); // other posts of this file may be waiting, or none
    expect(await statusOf(id)).toBe("PLANNED");
    // Nor does a workflow carrying on the waiting posts take it.
    await prisma.contentItem.deleteMany({ where: { brandId: brand, status: { in: ["PLANNED", "BRIEF_READY"] }, id: { not: id } } });
    const carry = await startWorkflow(new Request("http://x", { method: "POST", body: JSON.stringify({ requestId: `hand-reel-carry-${n}`, source: "web-chain", start: "brief", targets: [], productMode: "catalogue" }) }), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) as never });
    expect(carry.status, await carry.clone().text()).toBe(409);
    expect((await row(id)).workflowId).toBeNull();

    // The person's text waits for approval at once. The check they ask for names its problems, changes nothing, and nobody rewrites it.
    const tooMany = Array.from({ length: 9 }, (_, i) => `#oak${i}`);
    expect((await edit(id, 0, { hashtags: tooMany })).status).toBe(200);
    expect(await statusOf(id)).toBe("AWAITING_APPROVAL");
    await qualityAgent.run(agentCtx(), { itemId: id, version: 1 });
    const check = await prisma.qualityCheck.findFirstOrThrow({ where: { version: { contentItemId: id } } });
    expect((check.results as { check: string; status: string }[]).filter((r) => r.status === "blocker").map((r) => r.check)).toEqual(expect.arrayContaining(["Video", "Hashtags"]));
    expect(await statusOf(id)).toBe("AWAITING_APPROVAL");
    await expect(creatorAgent.run(agentCtx(), { itemId: id })).rejects.toThrow("Nothing to write");
    expect((await problem(await post(id, { action: "rewrite", version: 1 }))).title).toBe("This draft is already checked. Edit it, or ask the approver for changes.");
    // What Instagram refuses, and the missing video, still stop the approval.
    who.userId = approver.id;
    const asIs = { action: "decide", version: 1, verdict: "APPROVED", seenScheduledFor: (await row(id)).scheduledFor!.toISOString(), noAutoPublish: true };
    expect((await problem(await post(id, asIs))).title).toBe("Instagram takes 5 hashtags at most. Edit the post first.");
    who.userId = editor.id;
    expect(await versionsOf(id)).toBe(1);

    const key = await clip();
    expect((await edit(id, 1, { videoKey: key })).status).toBe(200);
    expect(await statusOf(id)).toBe("AWAITING_APPROVAL");
    const { scheduledFor } = await row(id);
    who.userId = approver.id;
    const decided = await post(id, { action: "decide", version: 2, verdict: "APPROVED", seenScheduledFor: scheduledFor!.toISOString(), noAutoPublish: true });
    expect(decided.status, await decided.clone().text()).toBe(200);
    const scheduled = await publish(id, 2, { runAt: scheduledFor!.toISOString() });
    expect(scheduled.status, await scheduled.clone().text()).toBe(200);
    expect(await statusOf(id)).toBe("SCHEDULED");
    expect((await attempts(id))[0]!.target).toMatchObject({ videoKey: key });
  });

  it("sent back by the approver, it waits for the person: no Creator run starts", async () => {
    const id = await planned();
    expect((await edit(id, 0, { videoKey: await clip() })).status).toBe(200);
    vi.mocked(startAgentRun).mockClear();
    who.userId = approver.id;
    expect((await post(id, { action: "decide", version: 1, verdict: "CHANGES_REQUESTED", note: "Warmer, please" })).status).toBe(200);
    expect(startAgentRun).not.toHaveBeenCalled();
    expect(await statusOf(id)).toBe("DRAFT_REVIEW");
    await creatorAgent.run(agentCtx(), {}).catch(() => null);
    expect(await versionsOf(id)).toBe(1);
  });

  it("a reel already on the calendar, without the mark, is briefed and written as before", async () => {
    const old = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST old reel", channel: "INSTAGRAM_REEL", brief: { angle: "a" }, scheduledFor: new Date(Date.now() + 1000) } });
    await briefAgent.run(agentCtx(), {});
    expect(await statusOf(old.id)).toBe("BRIEF_READY");
    await creatorAgent.run(agentCtx(), { itemId: old.id });
    expect(await versionsOf(old.id)).toBe(1);
  });
});
