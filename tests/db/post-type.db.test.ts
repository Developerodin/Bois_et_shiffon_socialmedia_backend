import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/storage/media", async (orig) => ({
  ...(await orig<object>()),
  signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`),
  mediaExists: vi.fn(async () => true),
}));
vi.mock("@/server/agents/engine", async (orig) => ({ ...(await orig<object>()), startAgentRun: vi.fn(async () => ({ id: "run" })) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));
vi.mock("@/server/services/automations", async (orig) => ({ ...(await orig<object>()), autoPublish: vi.fn(async () => undefined) }));

import type { ContentStatus, Prisma } from "@prisma/client";
import { startAgentRun } from "@/server/agents/engine";
import { creatorAgent } from "@/server/agents/definitions/creator";
import { GET as view, POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { GET as preview, POST as unsaved } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/preview/route";
import { GET as list } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { prisma } from "@/server/db/prisma";
import { postTimeline } from "@/server/content/timeline";

/**
 * A person changes an Instagram post between post, carousel and reel (owner, 2026-12-16) when saving its draft, through
 * the real routes and a real database. Nothing reaches a platform: fetch is stubbed to fail loudly.
 */
let ws: string;
let brand: string;
let ig: string;
const users: Record<string, string> = {};
const key = (n: number) => `${ws}/${brand}/pic${n}.jpg`;
const keys = (n: number) => Array.from({ length: n }, (_, i) => key(i + 1));
const words = (extra: object = {}) => ({ hook: "", caption: "Oak table.", hashtags: ["#oak"], slides: [] as string[], script: [] as string[], pinTitle: "", altText: "", photoKeys: keys(1), ...extra });

beforeAll(async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in tests"); }));
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-post-type" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  for (const [slug, permissions] of Object.entries({ editor: ["brand.read", "content.create"], boss: ["brand.read", "content.create", "content.approve", "publish.execute"] })) {
    const role = await prisma.role.create({ data: { workspaceId: ws, slug, name: slug, permissions } });
    const u = await prisma.user.create({ data: { email: `${slug}@post-type.test`, name: slug } });
    users[slug] = u.id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId: role.id } });
  }
  ig = (await prisma.integrationConnection.create({ data: { workspaceId: ws, brandId: brand, provider: "INSTAGRAM", externalAccountId: "ig", displayName: "Bois", status: "ACTIVE", scopes: [], connectedByUserId: users.boss!, encryptedCredentials: "x", credentialKeyVersion: 1 } })).id;
});
beforeEach(() => vi.mocked(startAgentRun).mockClear());

/** A post with these versions, oldest first, written by the editor unless said. */
async function post(channel: Prisma.ContentItemUncheckedCreateInput["channel"], bodies: object[], over: Partial<Prisma.ContentItemUncheckedCreateInput> = {}, by = users.editor!) {
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST", channel, status: "AWAITING_APPROVAL" as ContentStatus, brief: { written: true }, ...over } });
  for (const [n, body] of bodies.entries()) await prisma.contentVersion.create({ data: { contentItemId: item.id, version: n + 1, createdBy: by, body: body as Prisma.InputJsonValue } });
  return item.id;
}
let n = 0;
async function clip(kind = "reel") {
  const k = `${ws}/${brand}/clip-${++n}.mp4`;
  await prisma.mediaUpload.create({ data: { workspaceId: ws, brandId: brand, key: k, kind, status: "VERIFIED", bytes: 1000, createdBy: users.editor! } });
  return k;
}
const params = (id: string) => ({ params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: id }) });
const url = (id = "") => `http://x/api/v1/workspaces/${ws}/brands/${brand}/content${id && `/${id}`}`;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a route's answer, read field by field
type Json = any;
const send = async (as: string, id: string, body: object, route = act): Promise<{ status: number; body: Json }> => {
  who.userId = users[as]!;
  const res = await route(new Request(url(id), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), params(id));
  return { status: res.status, body: await res.json() };
};
const save = (id: string, version: number, channel: string | undefined, body: object) => send("editor", id, { action: "edit", version, channel, body });
const approve = (id: string, version: number, seenScheduledFor: string | null = null) => send("boss", id, { action: "decide", version, verdict: "APPROVED", seenScheduledFor });
const publish = (id: string, version: number) => send("boss", id, { action: "publish", version, connectionId: ig, runAt: new Date(Date.now() + 86_400_000).toISOString() });
const makeMain = (id: string, version: number, from: number) => send("editor", id, { action: "makeMain", version, from });
const row = (id: string) => prisma.contentItem.findUniqueOrThrow({ where: { id }, include: { versions: { orderBy: { version: "desc" } } } });
const body = async (id: string, version: number) => (await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version } })).body as Record<string, unknown>;
const see = async (id: string): Promise<Json> => {
  who.userId = users.boss!;
  return (await view(new Request(url(id)), params(id))).json();
};

describe("changing a post's type when saving", () => {
  it("a second picture: a post becomes a carousel, waits for approval, and its history says so", async () => {
    const id = await post("INSTAGRAM_POST", [words()]);
    const res = await save(id, 1, "INSTAGRAM_CAROUSEL", words({ photoKeys: keys(2), slides: ["One", "", "Three"] }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await row(id)).toMatchObject({ channel: "INSTAGRAM_CAROUSEL", status: "AWAITING_APPROVAL" });
    expect(await body(id, 2)).toMatchObject({ photoKeys: keys(2), slides: ["One", "", "Three"], said: [] });
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { entityId: id, action: "content.edit" } });
    expect(audit.metadata).toMatchObject({ version: 2, type: { from: "INSTAGRAM_POST", to: "INSTAGRAM_CAROUSEL", version: 2 } });
    const change = { by: "editor", version: 2, from: "INSTAGRAM_POST", to: "INSTAGRAM_CAROUSEL" };
    expect((await see(id)).typeChanges).toEqual([expect.objectContaining(change)]);
    expect((await postTimeline({ workspaceId: ws, brandId: brand }, id, false)).typeChanges).toEqual([expect.objectContaining(change)]);
  });

  it("the list says which types each post can change to", async () => {
    const ids = [await post("INSTAGRAM_REEL", [words()]), await post("INSTAGRAM_REEL", [words()], { studio: true }), await post("FACEBOOK_POST", [words()])];
    who.userId = users.editor!;
    const types = await Promise.all(ids.map(async (id) => ((await (await list(new Request(`${url()}?id=${id}`), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) })).json()) as Json).items[0].changeTypes));
    expect(types).toEqual([["INSTAGRAM_POST", "INSTAGRAM_CAROUSEL"], [], []]);
  });

  it("the type alone makes a version, and an approval of the old type never holds again, also when switched back", async () => {
    const id = await post("INSTAGRAM_POST", [words()]);
    expect((await approve(id, 1)).status).toBe(200);
    expect((await see(id)).approvalValid).toBe(true);
    expect((await save(id, 1, "INSTAGRAM_CAROUSEL", words())).status).toBe(200);
    expect(await row(id)).toMatchObject({ channel: "INSTAGRAM_CAROUSEL", status: "AWAITING_APPROVAL" });
    expect((await see(id)).approvalValid).toBe(false);
    expect((await publish(id, 2)).status).toBeGreaterThanOrEqual(400);
    expect((await save(id, 2, "INSTAGRAM_POST", words())).status).toBe(200);
    expect((await see(id)).approvalValid).toBe(false);
    expect((await publish(id, 3)).status).toBeGreaterThanOrEqual(400);
    expect((await row(id)).versions).toHaveLength(3);
    expect(await prisma.publicationAttempt.count({ where: { contentItemId: id } })).toBe(0);
  });

  it("a carousel to a post: one picture only, also when none was added; its slides stay on the old version", async () => {
    const id = await post("INSTAGRAM_CAROUSEL", [words({ photoKeys: keys(3), slides: ["a", "b", "c"] })]);
    const over = await save(id, 1, "INSTAGRAM_POST", words({ photoKeys: keys(3) }));
    expect(over).toMatchObject({ status: 400, body: { code: "media.tooMany", title: "An Instagram post takes 1 picture." } });
    const { photoKeys: _left, ...none } = words();
    expect((await save(id, 1, "INSTAGRAM_POST", none)).body.code).toBe("media.tooMany");
    expect(await row(id)).toMatchObject({ channel: "INSTAGRAM_CAROUSEL", versions: [{ version: 1 }] });
    expect((await save(id, 1, "INSTAGRAM_POST", words({ slides: ["a", "b", "c"] }))).status).toBe(200);
    expect(await body(id, 2)).toMatchObject({ photoKeys: keys(1), slides: [] });
    expect((await body(id, 1)).slides).toEqual(["a", "b", "c"]);
  });

  it("to a reel: only a checked clip, can be saved without one but not approved, and the person keeps it when changes are asked", async () => {
    const id = await post("INSTAGRAM_POST", [words()]);
    expect((await save(id, 1, "INSTAGRAM_REEL", words({ videoKey: await clip("youtube") }))).body.code).toBe("reel.videoUnknown");
    expect((await save(id, 1, "INSTAGRAM_REEL", words({ script: ["Beat"] }))).status).toBe(200);
    expect(await row(id)).toMatchObject({ channel: "INSTAGRAM_REEL", brief: { written: true, handReel: true } });
    expect(await body(id, 2)).toMatchObject({ script: ["Beat"], photoKeys: keys(1) });
    expect((await approve(id, 2)).body.code).toBe("reel.noVideo");
    const video = await clip();
    expect((await save(id, 2, undefined, words({ script: ["Beat"], videoKey: video }))).status).toBe(200);
    expect((await send("boss", id, { action: "decide", version: 3, verdict: "CHANGES_REQUESTED", note: "Shorter" })).status).toBe(200);
    expect(startAgentRun).not.toHaveBeenCalledWith(expect.objectContaining({ agentKey: "creator" }));
    const direct = await post("INSTAGRAM_CAROUSEL", [words({ photoKeys: keys(2) })]);
    expect((await save(direct, 1, "INSTAGRAM_REEL", words({ photoKeys: keys(2), videoKey: video }))).status).toBe(200);
    expect((await approve(direct, 2)).status).toBe(200);
    expect((await publish(direct, 2)).status).toBe(200);
    expect((await prisma.publicationAttempt.findFirstOrThrow({ where: { contentItemId: direct } })).target).toMatchObject({ videoKey: video, media: [] });
  });

  it("a reel to a post: video and script come off the new version only, and the writer may take it again", async () => {
    const video = await clip();
    const id = await post("INSTAGRAM_REEL", [words({ videoKey: video, videoCarried: true, script: ["One"] })], { brief: { written: true, handReel: true } });
    // The phone sends the whole body back, video included.
    expect((await save(id, 1, "INSTAGRAM_POST", words({ videoKey: video, script: ["One"] }))).status).toBe(200);
    const now = await body(id, 2);
    expect(now).not.toHaveProperty("videoKey");
    expect(now).not.toHaveProperty("videoCarried");
    expect(now.script).toEqual([]);
    expect((await row(id)).brief).toEqual({ written: true });
    expect(await body(id, 1)).toMatchObject({ videoKey: video, script: ["One"] });
    // Back to a reel: the video isn't there by itself.
    expect((await save(id, 2, "INSTAGRAM_REEL", words())).status).toBe(200);
    expect(await body(id, 3)).not.toHaveProperty("videoKey");
  });

  it("refuses a type the post can't have; its own type is no change, on every platform", async () => {
    const cases: [string, string][] = [
      [await post("INSTAGRAM_POST", [words()]), "INSTAGRAM_STORY"],
      [await post("INSTAGRAM_POST", [words()]), "FACEBOOK_POST"],
      [await post("FACEBOOK_POST", [words()]), "INSTAGRAM_POST"],
      [await post("INSTAGRAM_REEL", [words()], { studio: true }), "INSTAGRAM_POST"],
    ];
    for (const [id, to] of cases) expect(await save(id, 1, to, words({ caption: "New." })), to).toMatchObject({ status: 400, body: { code: "type.notHere", title: "This post can't change to that type." } });
    expect((await save(cases[0]![0], 1, "PODCAST", words({ caption: "New." }))).status).toBe(400);
    expect((await save(cases[2]![0], 1, "FACEBOOK_POST", words())).body.title).toBe("Nothing changed");
    expect((await save(cases[2]![0], 1, "FACEBOOK_POST", words({ caption: "New." }))).status).toBe(200);
    expect(await prisma.auditEvent.findFirst({ where: { entityId: cases[2]![0] } })).toMatchObject({ metadata: expect.not.objectContaining({ type: expect.anything() }) });
  });

  it("not while scheduled; of two people at once, the second is told and changes nothing", async () => {
    const booked = await post("INSTAGRAM_POST", [words()], { status: "SCHEDULED" });
    expect((await save(booked, 1, "INSTAGRAM_CAROUSEL", words())).body.title).toMatch(/^This post is scheduled/);
    const id = await post("INSTAGRAM_POST", [words()]);
    const both = await Promise.all([save(id, 1, "INSTAGRAM_CAROUSEL", words({ photoKeys: keys(2) })), save(id, 1, undefined, words({ caption: "Mine." }))]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await row(id)).versions).toHaveLength(2);
  });

  it("an app that sends no type keeps the one it has now, and its draft is judged by it", async () => {
    const id = await post("INSTAGRAM_CAROUSEL", [words({ photoKeys: keys(2) })]);
    expect((await save(id, 1, "INSTAGRAM_POST", words())).status).toBe(200);
    expect((await save(id, 2, undefined, words({ photoKeys: keys(2) }))).body.code).toBe("media.tooMany");
    expect((await save(id, 2, undefined, words({ caption: "New." }))).status).toBe(200);
    expect((await row(id)).channel).toBe("INSTAGRAM_POST");
  });

  it("an agent's words stay the agent's: checked again for the new type, with their claims to confirm", async () => {
    const id = await post("INSTAGRAM_CAROUSEL", [words({ slides: ["a"], needsConfirmation: ["Made in France"] })], { brief: {} }, "agent");
    expect((await save(id, 1, "INSTAGRAM_POST", words())).status).toBe(200);
    expect((await row(id)).status).toBe("DRAFT_REVIEW");
    expect((await body(id, 2)).needsConfirmation).toEqual(["Made in France"]);
    expect(startAgentRun).toHaveBeenCalledWith(expect.objectContaining({ agentKey: "quality", input: { itemId: id, version: 2 } }));
  });

  it("an agent's post made a reel: its words still need the check, and once blocked the person edits it", async () => {
    const id = await post("INSTAGRAM_POST", [words()], { brief: {} }, "agent");
    expect((await save(id, 1, "INSTAGRAM_REEL", words())).status).toBe(200);
    expect(await row(id)).toMatchObject({ channel: "INSTAGRAM_REEL", status: "DRAFT_REVIEW", brief: { handReel: true } });
    expect(startAgentRun).toHaveBeenCalledTimes(1);
    expect(startAgentRun).toHaveBeenCalledWith(expect.objectContaining({ agentKey: "quality", input: { itemId: id, version: 2 } }));
    const { id: versionId } = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version: 2 } });
    await prisma.qualityCheck.create({ data: { contentVersionId: versionId, overall: "BLOCKER", results: [{ check: "Product accuracy", status: "blocker", note: "It is ash" }] } });
    const rewrite = await send("boss", id, { action: "rewrite", version: 2 });
    expect(rewrite).toMatchObject({ status: 409, body: { title: "Edit the reel to fix it." } });
    expect(startAgentRun).toHaveBeenCalledTimes(1);
  });

  it("changed while the Creator is rewriting it: the rewrite is dropped", async () => {
    const id = await post("INSTAGRAM_CAROUSEL", [words({ photoKeys: keys(2) })], { brief: {} }, "agent");
    expect((await send("boss", id, { action: "decide", version: 1, verdict: "CHANGES_REQUESTED", note: "Shorter" })).status).toBe(200);
    let switched = 0;
    const ctx = {
      runId: "run-type", userId: users.editor, brand: { workspaceId: ws, brandId: brand, displayName: "B" }, log: vi.fn(async () => undefined),
      ai: {
        generateObject: async (i: { mock: unknown }) => {
          if (!switched) switched = (await save(id, 1, "INSTAGRAM_POST", words())).status;
          return i.mock;
        },
      },
    };
    await creatorAgent.run(ctx as never, { itemId: id });
    expect(switched).toBe(200);
    expect(await row(id)).toMatchObject({ channel: "INSTAGRAM_POST", versions: [{ version: 2, createdBy: users.editor }, { version: 1 }] });
  });
});

describe("each version keeps its type", () => {
  const DATE = new Date(Date.now() + 3 * 86_400_000);
  it("an older version made the main one brings its type back, with its approval when that still holds", async () => {
    const id = await post("INSTAGRAM_POST", [words()], { scheduledFor: DATE });
    expect((await approve(id, 1, DATE.toISOString())).status).toBe(200);
    expect((await save(id, 1, "INSTAGRAM_REEL", words({ caption: "A reel.", videoKey: await clip() }))).status).toBe(200);
    expect((await makeMain(id, 2, 1)).body.madeMain).toEqual({ version: 3, from: 1, status: "APPROVED", approvalKept: true });
    expect(await row(id)).toMatchObject({ channel: "INSTAGRAM_POST", status: "APPROVED", brief: { written: true } });
    expect((await see(id)).approvalValid).toBe(true);
    expect((await publish(id, 3)).status).toBe(200);
    // The reel again, from the history: its own type, marked as the person's, and never approved.
    await prisma.publicationAttempt.updateMany({ where: { contentItemId: id }, data: { status: "CANCELLED" } });
    await prisma.contentItem.update({ where: { id }, data: { status: "APPROVED" } });
    expect((await makeMain(id, 3, 2)).body.madeMain).toMatchObject({ version: 4, status: "AWAITING_APPROVAL", approvalKept: false });
    expect(await row(id)).toMatchObject({ channel: "INSTAGRAM_REEL", brief: { written: true, handReel: true } });
    // Only a change a person saved is its own line: a main version chosen has one already.
    expect((await see(id)).typeChanges).toHaveLength(1);
  });

  it("the same draft as another type is another version: it can be taken back, and one type's approval isn't the other's", async () => {
    const id = await post("INSTAGRAM_POST", [words()], { scheduledFor: DATE });
    expect((await approve(id, 1, DATE.toISOString())).status).toBe(200);
    await prisma.contentVersion.create({ data: { contentItemId: id, version: 2, createdBy: users.editor!, body: words() } });
    await prisma.contentItem.update({ where: { id }, data: { channel: "INSTAGRAM_CAROUSEL" } });
    await prisma.auditEvent.create({ data: { workspaceId: ws, brandId: brand, action: "content.edit", entityType: "ContentItem", entityId: id, metadata: { version: 2, type: { from: "INSTAGRAM_POST", to: "INSTAGRAM_CAROUSEL", version: 2 } } } });
    expect((await makeMain(id, 2, 1)).body.madeMain).toMatchObject({ approvalKept: true });
    expect((await row(id)).channel).toBe("INSTAGRAM_POST");
    expect((await makeMain(id, 3, 2)).body.madeMain).toMatchObject({ approvalKept: false });
    expect((await row(id)).channel).toBe("INSTAGRAM_CAROUSEL");
    expect((await makeMain(id, 4, 2)).body.code).toBe("main.already");
  });

  it("the preview shows an older version as its own type", async () => {
    const id = await post("INSTAGRAM_CAROUSEL", [words({ photoKeys: keys(3) })]);
    const video = await clip();
    expect((await save(id, 1, "INSTAGRAM_REEL", words({ photoKeys: keys(3), videoKey: video }))).status).toBe(200);
    const shown = async (v: string) => (await (await preview(new Request(`${url(id)}/preview${v}`, { headers: { "X-Workspace-Id": ws } }), params(id))).json()) as Json;
    const old = await shown("?v=1");
    expect(old.item.channel).toBe("INSTAGRAM_CAROUSEL");
    expect(old.version.pictures).toHaveLength(3);
    expect(old.version.video).toBeNull();
    const now = await shown("");
    expect(now.item.channel).toBe("INSTAGRAM_REEL");
    expect(now.version).toMatchObject({ pictures: [], video: { url: `https://signed.example/${video}` } });
  });

  it("an unsaved draft is previewed as the type chosen; a post's own type is no change", async () => {
    const reel = await post("INSTAGRAM_REEL", [words({ videoKey: await clip() })]);
    const show = (id: string, channel: string | undefined, b: object = words()) => send("editor", id, { channel, body: b }, unsaved as never);
    const asPost = await show(reel, "INSTAGRAM_POST");
    expect(asPost.body).toMatchObject({ item: { channel: "INSTAGRAM_POST" }, unsaved: { video: null, pictures: [{ key: key(1) }] } });
    expect((await show(reel, "INSTAGRAM_REEL")).body).toMatchObject({ item: { channel: "INSTAGRAM_REEL" }, unsaved: { video: { url: expect.any(String) } } });
    const fb = await post("FACEBOOK_POST", [words()]);
    expect((await show(fb, "FACEBOOK_POST")).status).toBe(200);
    expect((await show(fb, undefined)).status).toBe(200);
    expect((await show(fb, "INSTAGRAM_POST")).body.code).toBe("type.notHere");
    expect((await row(reel)).channel).toBe("INSTAGRAM_REEL");
  });
});
