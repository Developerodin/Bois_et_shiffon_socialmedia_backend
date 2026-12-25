import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));
// Quality is only started, never run: no AI.
vi.mock("@/server/agents/engine", async (orig) => ({ ...(await orig<object>()), startAgentRun: vi.fn(async () => ({ id: "run" })) }));
vi.mock("@/server/storage/media", async (orig) => ({
  ...(await orig<object>()),
  signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`),
  mediaExists: vi.fn(async () => true),
}));

import { prisma } from "@/server/db/prisma";
import { encryptCredentials } from "@/server/crypto/credentials";
import { POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { executePublication, packageHash, releaseState } from "@/server/services/publishing";
import { setPostDate } from "@/server/services/post-date";
import { autoPublish } from "@/server/services/automations";
import { listNotifications } from "@/server/notifications/list";

/**
 * Exactly the approved pictures (post editor plan PR-1): scheduling posts the approved draft's photoKeys, in order,
 * and a sent `mediaKeys` must be that list; posting and Move check a booked target against it; a draft can't gain
 * more pictures than its channel posts, nor be approved with them; auto-publish's refusals are kept and told.
 * Against a real database with Instagram and storage stubbed: nothing is sent anywhere.
 */
let ws: string;
let brand: string;
let otherBrand: string;
let ig: string;
let fb: string;
let pinterest: string;
const editor = { id: "" };
const approver = { id: "" };
const answered = async (url: string) => new Response(JSON.stringify({ id: String(url).includes("media_publish") ? "media-1" : "container-1", post_id: "p_1", status_code: "FINISHED", permalink: "https://instagram.example/p/1" }), { status: 200 });
const graph = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(answered);
const sent = () => graph.mock.calls.map(([u, init]) => ({ url: String(u), body: String(init?.body ?? "") }));
const perms = new Set(["brand.read", "content.read", "content.create", "content.approve", "publish.execute"]);

beforeAll(async () => {
  vi.stubEnv("CREDENTIALS_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64"));
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-exact-media" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  otherBrand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b2", displayName: "B2" } })).id;
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: brand, timeZone: "UTC", automations: { autoPublish: true } } });
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "content.read", "content.create", "content.approve", "publish.execute", "agents.run"] } });
  const user = async (email: string) => {
    const id = (await prisma.user.create({ data: { email, name: email } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: id, roleId: role.id } });
    return id;
  };
  editor.id = await user("editor@exact-media.test");
  approver.id = await user("approver@exact-media.test");
  const account = async (provider: "INSTAGRAM" | "META" | "PINTEREST") => (await prisma.integrationConnection.create({
    data: {
      workspaceId: ws, brandId: brand, provider, externalAccountId: `acct-${provider}`, displayName: "Bois", status: "ACTIVE", scopes: [], connectedByUserId: editor.id,
      encryptedCredentials: encryptCredentials({ accessToken: "tok" }, 1), credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 30 * 86_400_000),
    },
  })).id;
  ig = await account("INSTAGRAM");
  fb = await account("META");
  pinterest = await account("PINTEREST");
});
beforeEach(() => {
  who.userId = editor.id;
  graph.mockReset().mockImplementation(answered);
  vi.stubGlobal("fetch", graph);
});

let n = 0;
const pic = (b = brand, ext = "jpg") => `${ws}/${b}/p-${++n}.${ext}`;
const body = { hook: "Oak", caption: "Oak table. Comment below.", hashtags: ["#oak"], slides: ["One", "Two", "Three"], script: [], pinTitle: "", altText: "An oak table" };
type Channel = "INSTAGRAM_POST" | "INSTAGRAM_CAROUSEL" | "INSTAGRAM_REEL" | "FACEBOOK_POST" | "PINTEREST_PIN";
/** An approved post of `channel` whose version 1 names `photoKeys` (as the web and the Creator leave it). */
async function approved(channel: Channel, photoKeys: string[] | undefined, extra: object = {}, item: object = {}) {
  const it = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: `TEST ${channel}`, channel, status: "APPROVED", ...item } });
  const v = await prisma.contentVersion.create({ data: { contentItemId: it.id, version: 1, createdBy: editor.id, body: { ...body, ...(photoKeys ? { photoKeys } : {}), ...extra } } });
  await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: it.id, contentVersionId: v.id, verdict: "APPROVED", userId: approver.id, packageHash: packageHash(it, v) } });
  return it.id;
}
/** A draft awaiting approval whose Quality check passed. */
async function awaiting(channel: Channel, photoKeys: string[] | undefined, extra: object = {}) {
  const it = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: `TEST ${channel}`, channel, status: "AWAITING_APPROVAL" } });
  const v = await prisma.contentVersion.create({ data: { contentItemId: it.id, version: 1, createdBy: editor.id, body: { ...body, ...(photoKeys ? { photoKeys } : {}), ...extra } } });
  await prisma.qualityCheck.create({ data: { contentVersionId: v.id, overall: "PASS", results: [] } });
  return it.id;
}
const post = (id: string, payload: object) =>
  act(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content/${id}`, { method: "POST", body: JSON.stringify(payload), headers: { "content-type": "application/json" } }), {
    params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: id }) as never,
  });
const publish = (id: string, extra: object = {}, conn = ig) => post(id, { action: "publish", version: 1, connectionId: conn, ...extra });
const problem = async (res: Response) => ({ status: res.status, ...((await res.json()) as { title?: string; code?: string }) });
const attempts = (id: string) => prisma.publicationAttempt.findMany({ where: { contentItemId: id }, orderBy: { createdAt: "asc" } });

describe("scheduling posts exactly the approved pictures", () => {
  it("refuses a subset, another order, a repeat, another brand's file or another version's picture", async () => {
    const [a, b, c] = [pic(), pic(), pic()];
    const id = await approved("INSTAGRAM_CAROUSEL", [a, b, c]);
    const older = pic();
    for (const [keys, title] of [
      [[a, b], "Post the photos on the approved draft, or edit the post first"],
      [[c, b, a], "Post the photos on the approved draft, or edit the post first"],
      [[a, b, c, older], "Post the photos on the approved draft, or edit the post first"],
      [[a, a, b, c], "Each picture can be posted once"],
      [[a, b, pic(otherBrand)], "Unknown image"],
      [[], "Post the photos on the approved draft, or edit the post first"],
    ] as const) {
      const res = await problem(await publish(id, { mediaKeys: keys }));
      expect(res, JSON.stringify(keys)).toMatchObject({ status: 400, title });
    }
    expect(await attempts(id)).toHaveLength(0);
  });

  it("an empty list on a Facebook post whose approved draft has a picture is refused, not posted without it", async () => {
    const id = await approved("FACEBOOK_POST", [pic()]);
    expect(await problem(await publish(id, { mediaKeys: [] }, fb))).toMatchObject({ status: 400, code: "media.notApproved" });
    expect(await attempts(id)).toHaveLength(0);
  });

  it("a Facebook post with several pictures (JPEG and PNG) goes out as one feed post, in the approved order", async () => {
    const keys = [pic(), pic(brand, "png"), pic()];
    const id = await approved("FACEBOOK_POST", keys);
    expect((await publish(id, {}, fb)).status).toBe(200);
    const [att] = await attempts(id);
    graph.mockImplementation(async (url, init) => new Response(JSON.stringify({ id: String(url).endsWith("/feed") ? "page_post" : (init!.body as URLSearchParams).get("url")!.split("/").pop() })));
    await executePublication({ attemptId: att.id });
    expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: att.id } })).toMatchObject({ status: "PUBLISHED", externalId: "page_post" });
    const feed = sent().filter((c) => c.url.endsWith("/feed"));
    expect(feed).toHaveLength(1);
    const params = new URLSearchParams(feed[0]!.body);
    expect(keys.map((_, n) => params.get(`attached_media[${n}]`))).toEqual(keys.map((k) => JSON.stringify({ media_fbid: k.split("/").pop() })));
  });

  it("a Facebook picture that times out is a plain failure; a lost answer to the post itself asks to check the account and isn't sent again", async () => {
    const timeout = () => { throw new DOMException("The operation timed out", "TimeoutError"); };
    const book = async () => {
      const id = await approved("FACEBOOK_POST", [pic(), pic(), pic()]);
      await publish(id, {}, fb);
      return { id, att: (await attempts(id))[0]! };
    };
    const a = await book();
    let n = 0;
    graph.mockImplementation(async () => (++n === 3 ? timeout() : new Response(JSON.stringify({ id: `up${n}` }))));
    await executePublication({ attemptId: a.att.id });
    expect((await attempts(a.id))[0]).toMatchObject({ status: "FAILED", error: expect.stringContaining("Nothing was posted") });
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("APPROVED");
    expect(sent().some((c) => c.url.endsWith("/feed"))).toBe(false);

    const b = await book();
    graph.mockClear();
    graph.mockImplementation(async (url) => (String(url).endsWith("/feed") ? timeout() : new Response(JSON.stringify({ id: "up" }))));
    await executePublication({ attemptId: b.att.id });
    await executePublication({ attemptId: b.att.id });
    expect((await attempts(b.id))[0]).toMatchObject({ status: "PENDING_VERIFY", error: expect.stringContaining("Check the account") });
    expect(sent().filter((c) => c.url.endsWith("/feed"))).toHaveLength(1);
  });

  it("a one-picture Facebook post booked before still goes out as one photo", async () => {
    const key = pic();
    const id = await approved("FACEBOOK_POST", [key]);
    await publish(id, {}, fb);
    const [att] = await attempts(id);
    graph.mockClear();
    await executePublication({ attemptId: att!.id });
    expect((await attempts(id))[0]).toMatchObject({ status: "PUBLISHED", externalId: "p_1" });
    expect(sent()).toHaveLength(1);
    expect(sent()[0]!.url).toMatch(/\/photos$/);
    expect(new URLSearchParams(sent()[0]!.body).has("published")).toBe(false);
  });

  it("with no list sent, books and posts the approved list in its order; the phone's full list passes too", async () => {
    const keys = [pic(), pic(), pic()];
    const id = await approved("INSTAGRAM_CAROUSEL", keys);
    expect((await publish(id)).status).toBe(200);
    const [att] = await attempts(id);
    expect(att.target).toMatchObject({ media: keys, links: [], imageUrl: null });
    await executePublication({ attemptId: att.id });
    expect((await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: att.id } })).status).toBe("PUBLISHED");
    // Each carousel child in the approved order.
    const children = sent().filter((c) => c.body.includes("is_carousel_item"));
    expect(children.map((c) => new URLSearchParams(c.body).get("image_url"))).toEqual(keys.map((k) => `https://signed.example/${k}`));
    // And the words it sends: the caption with its hashtags on the carousel, the alt text on each picture.
    expect(children.map((c) => new URLSearchParams(c.body).get("alt_text"))).toEqual(keys.map(() => "An oak table"));
    const parent = sent().filter((c) => new URLSearchParams(c.body).get("media_type") === "CAROUSEL");
    expect(parent.map((c) => new URLSearchParams(c.body).get("caption"))).toEqual(["Oak table. Comment below.\n\n#oak"]);

    const phone = await approved("INSTAGRAM_CAROUSEL", [pic(), pic()]);
    const list = ((await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: phone } })).body as { photoKeys: string[] }).photoKeys;
    expect((await publish(phone, { mediaKeys: list })).status).toBe(200);
  });

  it("names the approved draft's own problem first: too many pictures, or a PNG on Instagram", async () => {
    const two = await approved("INSTAGRAM_POST", [pic(), pic()]);
    expect(await problem(await publish(two))).toMatchObject({ status: 400, title: "This channel takes at most 1 image" });
    const png = await approved("INSTAGRAM_POST", [pic(brand, "png")]);
    expect(await problem(await publish(png))).toMatchObject({ status: 400, title: "Instagram only accepts JPEG photos. Upload a .jpg instead." });
  });

  it("a reel's cover picture is never posted and doesn't block it", async () => {
    const clip = `${ws}/${brand}/clip-${++n}.mp4`;
    await prisma.mediaUpload.create({ data: { workspaceId: ws, brandId: brand, key: clip, kind: "reel", status: "VERIFIED", bytes: 1000, createdBy: editor.id } });
    const id = await approved("INSTAGRAM_REEL", [pic()], { videoKey: clip });
    expect((await publish(id, { mediaKeys: [] })).status).toBe(200);
    expect((await attempts(id))[0]!.target).toMatchObject({ media: [], videoKey: clip });
  });
});

describe("a booked target is checked against the approved list", () => {
  it("a booked subset or reorder is refused at posting, with nothing sent and the post back to approved", async () => {
    const keys = [pic(), pic(), pic()];
    for (const media of [keys.slice(0, 2), [...keys].reverse()]) {
      const id = await approved("INSTAGRAM_CAROUSEL", keys);
      expect((await publish(id)).status).toBe(200);
      const [att] = await attempts(id);
      await prisma.publicationAttempt.update({ where: { id: att.id }, data: { target: { boardId: null, media, links: [], videoUrl: null, videoKey: null } } });
      graph.mockClear();
      await executePublication({ attemptId: att.id });
      expect(await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: att.id } })).toMatchObject({ status: "FAILED", error: expect.stringMatching(/^This post's pictures aren't the approved draft's\. Nothing was posted\./) });
      expect(graph).not.toHaveBeenCalled();
      expect((await prisma.contentItem.findUniqueOrThrow({ where: { id } })).status).toBe("APPROVED");
    }
  });

  it("Move refuses a booking whose pictures aren't the approved list, and leaves it as it was; an untampered one moves", async () => {
    const keys = [pic(), pic()];
    for (const target of [
      { boardId: null, media: [keys[1]], links: [], videoUrl: null, videoKey: null },
      { boardId: null, media: keys, links: ["https://elsewhere.example/x.jpg"], videoUrl: null, videoKey: null },
    ]) {
      const id = await approved("INSTAGRAM_CAROUSEL", keys);
      expect((await publish(id, { runAt: new Date(Date.now() + 86_400_000).toISOString() })).status).toBe(200);
      const [a] = await attempts(id);
      await prisma.publicationAttempt.update({ where: { id: a.id }, data: { target } });
      const move = setPostDate({ workspaceId: ws, brandId: brand, userId: editor.id, perms, itemId: id, from: a.runAt, to: new Date(Date.now() + 2 * 86_400_000), requestId: `move-${a.id}` });
      await expect(move).rejects.toMatchObject({ status: 409, code: "date.targetStale" });
      expect(await attempts(id)).toEqual([expect.objectContaining({ id: a.id, status: "SCHEDULED" })]);
    }
    const id = await approved("INSTAGRAM_CAROUSEL", keys);
    expect((await publish(id, { runAt: new Date(Date.now() + 86_400_000).toISOString() })).status).toBe(200);
    const [a] = await attempts(id);
    await setPostDate({ workspaceId: ws, brandId: brand, userId: editor.id, perms, itemId: id, from: a.runAt, to: new Date(Date.now() + 2 * 86_400_000), requestId: `move-${a.id}` });
    expect((await attempts(id)).find((x) => x.status === "SCHEDULED")!.target).toMatchObject({ media: keys });
  });
});

describe("no more pictures than the channel posts", () => {
  const edit = (id: string, extra: object) => post(id, { action: "edit", version: 1, body: { ...body, ...extra } });

  it("refuses a second picture on an Instagram post and an eleventh on a Facebook post", async () => {
    for (const [channel, max] of [["INSTAGRAM_POST", 1], ["FACEBOOK_POST", 10]] as const) {
      const full = Array.from({ length: max }, () => pic());
      const id = await approved(channel, full);
      expect(await problem(await edit(id, { photoKeys: [...full, pic()] }))).toMatchObject({ status: 400 });
      who.userId = approver.id;
      const over = await awaiting(channel, [...full, pic()]);
      expect(await problem(await post(over, { action: "decide", version: 1, verdict: "APPROVED", seenScheduledFor: null, noAutoPublish: true }))).toMatchObject({ status: 409, code: "media.tooMany" });
      who.userId = editor.id;
    }
  });

  it("lets an over-full older draft lose pictures, or be saved whole with a text change, but not gain one", async () => {
    const [a, b] = [pic(), pic()];
    const id = await approved("INSTAGRAM_POST", [a, b]);
    expect(await problem(await edit(id, { photoKeys: [a, b, pic()] }))).toMatchObject({ status: 400, code: "media.tooMany" });
    expect((await edit(id, { photoKeys: [a, b], caption: "New words. Comment below." })).status).toBe(200);
    const id2 = await approved("INSTAGRAM_POST", [a, b]);
    expect((await edit(id2, { photoKeys: [b] })).status).toBe(200);
    expect((await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id2, version: 2 } })).body).toMatchObject({ photoKeys: [b] });
  });

  it("a reel keeps a cover picture: channels that post no pictures aren't capped", async () => {
    const id = await approved("INSTAGRAM_REEL", undefined, { script: ["One", "Two"] });
    expect((await edit(id, { photoKeys: [pic()], script: ["One", "Two"] })).status).toBe(200);
  });

  it("approving a draft with more pictures than the channel posts is refused; a reel with a cover approves", async () => {
    who.userId = approver.id;
    const over = await awaiting("INSTAGRAM_POST", [pic(), pic()]);
    expect(await problem(await post(over, { action: "decide", version: 1, verdict: "APPROVED", seenScheduledFor: null, noAutoPublish: true }))).toMatchObject({ status: 409, code: "media.tooMany" });
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id: over } })).status).toBe("AWAITING_APPROVAL");
    // Too few is left to scheduling: pictures can be added after approval.
    const none = await awaiting("INSTAGRAM_CAROUSEL", [pic()]);
    expect((await post(none, { action: "decide", version: 1, verdict: "APPROVED", seenScheduledFor: null, noAutoPublish: true })).status).toBe(200);
    const clip = `${ws}/${brand}/clip-${++n}.mp4`;
    await prisma.mediaUpload.create({ data: { workspaceId: ws, brandId: brand, key: clip, kind: "reel", status: "VERIFIED", bytes: 1000, createdBy: editor.id } });
    const reel = await awaiting("INSTAGRAM_REEL", [pic()], { videoKey: clip, script: ["One", "Two"] });
    expect((await post(reel, { action: "decide", version: 1, verdict: "APPROVED", seenScheduledFor: null, noAutoPublish: true })).status).toBe(200);
  });
});

describe("auto-publish's refusals are kept and told", () => {
  it("audits the refusal, notifies the approver and the owner once, and shows it until a booking is made", async () => {
    await prisma.notification.deleteMany({ where: { workspaceId: ws } }); // the posts above that didn't go out were told too
    const owner = (await prisma.user.create({ data: { email: "owner@exact-media.test", name: "Owner" } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: owner, roleId: (await prisma.role.findFirstOrThrow({ where: { workspaceId: ws } })).id } });
    // An Instagram post approved with no picture: scheduling refuses it.
    const id = await approved("INSTAGRAM_POST", undefined, {}, { scheduledFor: new Date(Date.now() + 86_400_000), ownerId: owner });
    const scope = { workspaceId: ws, brandId: brand, userId: approver.id };
    await autoPublish(scope, id);
    await autoPublish(scope, id); // a second try on the same version notifies no one again
    expect(await prisma.auditEvent.findMany({ where: { entityId: id, action: "content.autopublish.failed" } })).toEqual([
      expect.objectContaining({ actorUserId: approver.id, metadata: { version: 1, message: "This channel needs an image" } }),
      expect.anything(),
    ]);
    expect(await prisma.notification.count({ where: { kind: "PUBLISH_PROBLEM", data: { path: ["itemId"], equals: id } } })).toBe(2);
    for (const user of [approver.id, owner]) {
      const [notice] = (await listNotifications(user, ws)).notifications;
      expect(notice).toMatchObject({ kind: "PUBLISH_PROBLEM", category: "error", publishProblem: { itemId: id, message: "This channel needs an image" }, action: { label: "Open post", href: `/calendar?post=${id}` } });
    }
    expect((await releaseState({ workspaceId: ws, brandId: brand }, id, perms, approver.id)).autoPublishProblem).toMatchObject({ message: "This channel needs an image" });

    // Fixed and booked by a person: the line goes.
    await prisma.contentVersion.updateMany({ where: { contentItemId: id }, data: { body: { ...body, photoKeys: [pic()] } } });
    const v = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id } });
    const it = await prisma.contentItem.findUniqueOrThrow({ where: { id } });
    await prisma.approvalDecision.updateMany({ where: { contentItemId: id }, data: { packageHash: packageHash(it, v) } });
    expect((await publish(id)).status).toBe(200);
    expect((await releaseState({ workspaceId: ws, brandId: brand }, id, perms, approver.id)).autoPublishProblem).toBeNull();
  });

  it("a post booked by auto-publish leaves no line and no notice", async () => {
    const id = await approved("INSTAGRAM_POST", [pic()], {}, { scheduledFor: new Date(Date.now() + 86_400_000) });
    await autoPublish({ workspaceId: ws, brandId: brand, userId: approver.id }, id);
    expect(await attempts(id)).toHaveLength(1);
    expect(await prisma.auditEvent.count({ where: { entityId: id, action: "content.autopublish.failed" } })).toBe(0);
    expect((await releaseState({ workspaceId: ws, brandId: brand }, id, perms, approver.id)).autoPublishProblem).toBeNull();
  });
});

describe("scheduling holds the posted text to CHANNEL_SPEC (PR-8)", () => {
  it("refuses a pin whose posted text, title or alt text Pinterest would cut; takes one within", async () => {
    const pin = (extra: object) => approved("PINTEREST_PIN", [pic()], { pinTitle: "Oak table", hashtags: ["#oak"], ...extra });
    // The posted text is the caption, a blank line and the hashtags: 494 + 6 = 500 passes, 501 doesn't.
    const ok = await pin({ caption: "a".repeat(494) });
    expect((await publish(ok, { boardId: "board-1" }, pinterest)).status).toBe(200);
    for (const extra of [{ caption: "a".repeat(495) }, { pinTitle: "t".repeat(101) }, { altText: "a".repeat(501) }]) {
      const id = await pin(extra);
      expect(await problem(await publish(id, { boardId: "board-1" }, pinterest)), JSON.stringify(Object.keys(extra))).toMatchObject({ status: 400, code: "text.tooLong" });
    }
  });

  it("a long Facebook post schedules: Facebook has no limit of ours", async () => {
    const id = await approved("FACEBOOK_POST", undefined, { caption: `${"a".repeat(4990)} save`, hashtags: ["#oak"] });
    expect((await publish(id, {}, fb)).status).toBe(200);
  });
});
