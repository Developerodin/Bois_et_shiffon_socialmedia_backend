import { beforeAll, describe, expect, it, vi } from "vitest";
import type { ContentChannel, ContentStatus } from "@prisma/client";
import { prisma } from "@/server/db/prisma";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/agents/engine", () => ({ startAgentRun: vi.fn(async () => null), NothingToDoError: class extends Error {} }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));

import { GET as open, POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { POST as create } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { addChannel, decide, schedulePublication } from "@/server/services/publishing";
import { deletePost } from "@/server/services/idea-plan";
import { autoPublish } from "@/server/services/automations";

/** A planned Instagram post on Facebook too, and the other way round (the editor's Add Facebook / Add Instagram). */
let scope: { workspaceId: string; brandId: string; userId: string };
const soon = new Date(Date.now() + 5 * 86_400_000);
const key = (n: string) => `${scope.workspaceId}/${scope.brandId}/${n}.jpg`;
let campaignId: string;
async function make(channel: ContentChannel, o: { status?: ContentStatus; body?: object; scheduledFor?: Date; brief?: object } = {}) {
  const item = await prisma.contentItem.create({ data: { workspaceId: scope.workspaceId, brandId: scope.brandId, title: "Oak for Friday", campaignId, channel, status: o.status ?? "APPROVED", scheduledFor: o.scheduledFor, productIds: ["prod-x"], brief: o.brief ?? { goal: "g" } } });
  await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: "agent", body: { caption: "Oak table", hashtags: ["#oak"], photoKeys: [key("a"), key("b")], ...o.body } } });
  return item;
}
const copyOf = (id: string) => prisma.contentItem.findUniqueOrThrow({ where: { id }, include: { versions: true } });
beforeAll(async () => {
  const ws = await prisma.workspace.create({ data: { name: "W", slug: "w-add-channel" } });
  const brand = await prisma.brand.create({ data: { workspaceId: ws.id, slug: "b", displayName: "B" } });
  const user = await prisma.user.create({ data: { email: "a@add-channel.test" } });
  scope = { workspaceId: ws.id, brandId: brand.id, userId: user.id };
  campaignId = (await prisma.campaign.create({ data: { workspaceId: ws.id, brandId: brand.id, name: "Friday", startsAt: new Date() } })).id;
});

describe("addChannel", () => {
  it("makes one Facebook post with the same text, pictures, products and time; both sides then find the other", async () => {
    const item = await make("INSTAGRAM_CAROUSEL", { scheduledFor: soon });
    const answers = await Promise.all([addChannel(scope, item.id, { version: 1 }), addChannel(scope, item.id, { version: 1 })]);
    expect(answers[0]!.id).toBe(answers[1]!.id);
    const copy = await copyOf(answers[0]!.id);
    expect(copy).toMatchObject({ title: "Oak for Friday", campaignId, channel: "FACEBOOK_POST", status: "AWAITING_APPROVAL", productIds: ["prod-x"], scheduledFor: soon });
    expect(copy.versions[0]!.body).toMatchObject({ caption: "Oak table\n\n#oak", photoKeys: [key("a"), key("b")] });
    expect(await addChannel(scope, copy.id)).toEqual({ id: item.id, repeated: true });
    expect(await addChannel(scope, item.id)).toEqual({ id: copy.id, repeated: true });
    expect((await copyOf(item.id)).status).toBe("APPROVED");
  });
  it("Facebook to Instagram: a post for one picture, and Instagram's own limits", async () => {
    const one = await addChannel(scope, (await make("FACEBOOK_POST", { body: { photoKeys: [key("a")] } })).id);
    expect((await copyOf(one.id)).channel).toBe("INSTAGRAM_POST");
    await expect(addChannel(scope, (await make("FACEBOOK_POST", { body: { photoKeys: [] } })).id)).rejects.toThrow("Instagram needs a picture.");
  });
  it.each([undefined, "threads"] as const)("refuses an unchecked, blocked or turned-down draft, an old version, another channel and another business (tick: %s)", async (tick) => {
    for (const status of ["DRAFT_REVIEW", "BLOCKED", "REJECTED", "CANCELLED"] as const) await expect(addChannel(scope, (await make("INSTAGRAM_POST", { status })).id, { tick, text: tick && "Other words" }), status).rejects.toThrow(/isn't ready to copy/);
    const claims = { body: { needsConfirmation: ["Solid oak"] } };
    await expect(addChannel(scope, (await make("INSTAGRAM_POST", { ...claims, status: "AWAITING_APPROVAL" })).id, { tick })).rejects.toThrow(/Approve this post first/);
    await expect(addChannel(scope, (await make("INSTAGRAM_POST", claims)).id, { tick })).resolves.toMatchObject({ repeated: false });
    await expect(addChannel(scope, (await make("INSTAGRAM_POST")).id, { tick, version: 2 })).rejects.toThrow(/newer draft/);
    await expect(addChannel(scope, (await make("X_POST")).id)).rejects.toThrow(/Only Instagram and Facebook/);
    await expect(addChannel({ ...scope, brandId: "other" }, (await make("INSTAGRAM_POST")).id, { tick })).rejects.toThrow("Post not found");
  });
  it("a reel is only marked, its brief kept, and unmarked", async () => {
    const reel = await make("INSTAGRAM_REEL", { brief: { handReel: true, goal: "g" } });
    await addChannel(scope, reel.id);
    expect((await copyOf(reel.id)).brief).toEqual({ handReel: true, goal: "g", alsoFacebook: true });
    await addChannel(scope, reel.id, { off: true });
    expect((await copyOf(reel.id)).brief).toEqual({ handReel: true, goal: "g" });
  });
});

describe("addChannel with a tick", () => {
  const PIN = { pinTitle: "Oak table", pinLink: "https://shop.example/oak", board: { id: "b1", name: "Tables" } };
  const remove = (id: string) => deletePost({ ...scope, perms: new Set(["content.create", "publish.execute"]) }, id);
  const autoPublishing = () => {
    const automations = { autoPublish: true };
    return prisma.brandProfile.upsert({ where: { brandId: scope.brandId }, create: { workspaceId: scope.workspaceId, brandId: scope.brandId, automations }, update: { automations } });
  };
  const connection = (provider: "LINKEDIN" | "PINTEREST") => prisma.integrationConnection.create({ data: { workspaceId: scope.workspaceId, brandId: scope.brandId, provider, externalAccountId: "p1", displayName: "Page", status: "ACTIVE", scopes: [], connectedByUserId: scope.userId, credentialKeyVersion: 1 } });
  const groupSize = (group: string) => prisma.contentItem.count({ where: { brandId: scope.brandId, brief: { path: ["group"], equals: group } } });

  it("makes one post per tick, whichever post of the group it is asked from", async () => {
    const item = await make("INSTAGRAM_CAROUSEL", { scheduledFor: soon });
    const fb = await addChannel(scope, item.id, { tick: "facebook", version: 1 });
    const threads = await addChannel(scope, fb.id, { tick: "threads" });
    expect(threads.repeated).toBe(false);
    expect((await copyOf(threads.id)).brief).toMatchObject({ group: item.id, requestId: `also:${item.id}:threads` });
    expect(await addChannel(scope, item.id, { tick: "threads" })).toEqual({ id: threads.id, repeated: true });
    expect(await addChannel(scope, threads.id, { tick: "facebook" })).toEqual({ id: fb.id, repeated: true });
    expect(await addChannel(scope, threads.id, { tick: "instagram" })).toEqual({ id: item.id, repeated: true });
    expect(await addChannel(scope, item.id, { tick: "instagram" })).toEqual({ id: item.id, repeated: true });
    expect((await copyOf(threads.id)).scheduledFor).toEqual(soon);
  });
  it("two requests at once make one post, from the same post or two of its group", async () => {
    const item = await make("INSTAGRAM_POST", { body: { photoKeys: [key("a")] } });
    const twice = await Promise.all([addChannel(scope, item.id, { tick: "x", text: "One" }), addChannel(scope, item.id, { tick: "x", text: "Two" })]);
    expect(twice[0]!.id).toBe(twice[1]!.id);
    expect(twice.map((t) => t.repeated).sort()).toEqual([false, true]);
    const both = await Promise.all([addChannel(scope, item.id, { tick: "linkedin" }), addChannel(scope, twice[0]!.id, { tick: "linkedin" })]);
    expect(both[0]!.id).toBe(both[1]!.id);
  });
  it("an Instagram post that became a carousel or a reel is still the group's Instagram post", async () => {
    const fb = await make("FACEBOOK_POST");
    const ig = await addChannel(scope, fb.id, { tick: "instagram", photoKeys: [key("a")] });
    expect((await copyOf(ig.id)).channel).toBe("INSTAGRAM_POST");
    for (const channel of ["INSTAGRAM_CAROUSEL", "INSTAGRAM_REEL"] as const) {
      await prisma.contentItem.update({ where: { id: ig.id }, data: { channel } });
      expect(await addChannel(scope, fb.id, { tick: "instagram" }), channel).toEqual({ id: ig.id, repeated: true });
    }
  });
  it("finds a pair made before groups were stored, and adds to it from either side", async () => {
    const ig = await make("INSTAGRAM_CAROUSEL");
    const fb = await make("FACEBOOK_POST", { brief: { written: true, requestId: `also:${ig.id}` } });
    expect(await addChannel(scope, ig.id)).toEqual({ id: fb.id, repeated: true });
    expect(await addChannel(scope, fb.id)).toEqual({ id: ig.id, repeated: true });
    expect(await addChannel(scope, fb.id, { tick: "instagram" })).toEqual({ id: ig.id, repeated: true });
    const threads = await addChannel(scope, fb.id, { tick: "threads" });
    expect(await addChannel(scope, ig.id, { tick: "threads" })).toEqual({ id: threads.id, repeated: true });
    expect(await addChannel(scope, threads.id, { tick: "facebook" })).toEqual({ id: fb.id, repeated: true });
  });
  it("the first post deleted: the others stay linked, and its channel can be added again once", async () => {
    const item = await make("INSTAGRAM_CAROUSEL", { status: "AWAITING_APPROVAL" });
    const fb = await addChannel(scope, item.id, { tick: "facebook" });
    const threads = await addChannel(scope, item.id, { tick: "threads" });
    await remove(item.id);
    expect(await addChannel(scope, fb.id, { tick: "threads" })).toEqual({ id: threads.id, repeated: true });
    const again = await addChannel(scope, threads.id, { tick: "instagram" });
    expect(again.repeated).toBe(false);
    expect(await addChannel(scope, fb.id, { tick: "instagram" })).toEqual({ id: again.id, repeated: true });
    expect(await groupSize(item.id)).toBe(3);
    await remove(threads.id);
    expect((await addChannel(scope, fb.id, { tick: "threads" })).repeated).toBe(false);
  });
  it("any written channel can start it; a story, a video and a reel can't", async () => {
    for (const channel of ["THREADS_POST", "LINKEDIN_POST", "X_POST", "PINTEREST_PIN"] as const) expect((await addChannel(scope, (await make(channel)).id, { tick: "facebook" })).repeated, channel).toBe(false);
    for (const channel of ["INSTAGRAM_STORY", "YOUTUBE_VIDEO", "INSTAGRAM_REEL"] as const) await expect(addChannel(scope, (await make(channel)).id, { tick: "facebook" }), channel).rejects.toThrow(/Only a post with text and pictures/);
  });
  it("other pictures bring their own products, one no picture names stays, and the offer stays whatever the words", async () => {
    await prisma.brandProfile.create({ data: { workspaceId: scope.workspaceId, brandId: scope.brandId, assets: { products: [{ title: "Elm", kind: null, url: "https://shop.example/products/elm", imageKey: key("b") }] } } });
    const elm = await prisma.product.create({ data: { workspaceId: scope.workspaceId, brandId: scope.brandId, source: "SHOPIFY", externalId: "elm", title: "Elm", url: "https://shop.example/products/elm" } });
    const item = await make("INSTAGRAM_CAROUSEL", { body: { altText: "An oak table" } });
    const x = await copyOf((await addChannel(scope, item.id, { tick: "x", text: "Elm, short", photoKeys: [key("b")] })).id);
    expect(x).toMatchObject({ channel: "X_POST", productIds: [elm.id, "prod-x"], campaignId });
    expect(x.versions[0]!.body).toMatchObject({ caption: "Elm, short", photoKeys: [key("b")], altText: "" });
    const words = await copyOf((await addChannel(scope, item.id, { tick: "threads", text: "Other words", photoKeys: [key("a"), key("b")] })).id);
    expect(words).toMatchObject({ productIds: ["prod-x"], campaignId });
    // The first post names elm by its second picture: without that picture the product goes, reordered it stays.
    const both = await make("INSTAGRAM_CAROUSEL");
    await prisma.contentItem.update({ where: { id: both.id }, data: { productIds: [elm.id, "prod-x"] } });
    expect((await copyOf((await addChannel(scope, both.id, { tick: "x", photoKeys: [key("a")] })).id)).productIds).toEqual(["prod-x"]);
    expect((await copyOf((await addChannel(scope, both.id, { tick: "threads", photoKeys: [key("b"), key("a")] })).id)).productIds).toEqual([elm.id, "prod-x"]);
    const plain = await copyOf((await addChannel(scope, item.id, { tick: "facebook" })).id);
    expect(plain).toMatchObject({ productIds: ["prod-x"], campaignId });
    expect(plain.versions[0]!.body).toMatchObject({ altText: "An oak table" });
  });
  it("never drops pictures or text over a channel's limit, nor takes another business's picture", async () => {
    const item = await make("INSTAGRAM_CAROUSEL", { body: { caption: "a".repeat(600), photoKeys: ["a", "b", "c", "d", "e"].map(key) } });
    await expect(addChannel(scope, item.id, { tick: "x" })).rejects.toThrow("This channel takes 4 images at most.");
    await expect(addChannel(scope, item.id, { tick: "threads" })).rejects.toThrow("The text takes 500 characters at most.");
    await expect(addChannel(scope, item.id, { tick: "facebook", photoKeys: ["other/brand/a.jpg"] })).rejects.toThrow("Unknown image");
    await expect(addChannel(scope, (await make("FACEBOOK_POST")).id, { tick: "instagram", photoKeys: [`${scope.workspaceId}/${scope.brandId}/a.png`] })).rejects.toThrow(/only accepts JPEG/);
  });
  it("Pinterest needs only its title; a link and a board are saved with it when given", async () => {
    const item = await make("INSTAGRAM_POST");
    await expect(addChannel(scope, item.id, { tick: "pinterest", ...PIN, pinTitle: undefined })).rejects.toThrow("Give the pin a title.");
    const pin = await copyOf((await addChannel(scope, item.id, { tick: "pinterest", ...PIN })).id);
    expect(pin).toMatchObject({ title: "Oak table", plannedBoardId: "b1", plannedBoardName: "Tables" });
    expect(pin.versions[0]!.body).toMatchObject({ pinTitle: "Oak table", pinLink: "https://shop.example/oak" });
  });
  it("a pin without a board waits for a person to choose one: auto-publish leaves it and scheduling asks", async () => {
    await autoPublishing();
    const page = await connection("PINTEREST");
    const fb = await make("FACEBOOK_POST", { scheduledFor: soon });
    await prisma.contentItem.update({ where: { id: fb.id }, data: { productIds: [] } });
    const { id } = await addChannel(scope, fb.id, { tick: "pinterest", pinTitle: "Oak" });
    expect(await copyOf(id)).toMatchObject({ plannedBoardId: null, plannedBoardName: null });
    expect((await copyOf(id)).versions[0]!.body).not.toHaveProperty("pinLink");
    await decide({ ...scope, itemId: id, version: 1, verdict: "APPROVED", seenScheduledFor: soon, byClient: false });
    await autoPublish(scope, id);
    expect(await prisma.publicationAttempt.count({ where: { contentItemId: id } })).toBe(0);
    await expect(schedulePublication({ ...scope, itemId: id, version: 1, connectionId: page.id, runAt: soon })).rejects.toThrow(/board/i);
    await prisma.integrationConnection.delete({ where: { id: page.id } });
  });
  it("a LinkedIn copy names no Page, so auto-publish leaves it to a person", async () => {
    await autoPublishing();
    const page = await connection("LINKEDIN");
    const { id } = await addChannel(scope, (await make("FACEBOOK_POST", { scheduledFor: soon })).id, { tick: "linkedin" });
    expect((await copyOf(id)).connectionId).toBeNull();
    await prisma.contentItem.update({ where: { id }, data: { status: "APPROVED" } });
    await autoPublish(scope, id);
    expect(await prisma.publicationAttempt.count({ where: { contentItemId: id } })).toBe(0);
    await prisma.integrationConnection.delete({ where: { id: page.id } });
  });

  describe("over the API", () => {
    const base = () => `http://x/api/v1/workspaces/${scope.workspaceId}/brands/${scope.brandId}/content`;
    const params = (contentId = "") => ({ params: Promise.resolve({ workspaceId: scope.workspaceId, brandId: scope.brandId, contentId }) });
    const send = async (id: string, b: object) => {
      const res = await act(new Request(`${base()}/${id}`, { method: "POST", body: JSON.stringify({ action: "addChannel", ...b }) }), params(id));
      return { status: res.status, ...((await res.json()) as { id?: string; repeated?: boolean; detail?: string; code?: string }) };
    };
    const post = async (b: object) => {
      const res = await create(new Request(base(), { method: "POST", body: JSON.stringify(b) }), params());
      return { status: res.status, ...((await res.json()) as { id: string; code?: string; detail?: string }) };
    };
    beforeAll(async () => {
      const role = await prisma.role.create({ data: { workspaceId: scope.workspaceId, slug: "editor", name: "editor", permissions: ["brand.read", "content.create"] } });
      await prisma.workspaceMember.create({ data: { workspaceId: scope.workspaceId, userId: scope.userId, roleId: role.id } });
      who.userId = scope.userId;
    });

    it("New post's group holds every post made with it, and each post lists the others", async () => {
      const group = crypto.randomUUID();
      const first = await post({ channel: "THREADS_POST", text: "Oak", photoKeys: [], group, requestId: crypto.randomUUID() });
      expect(first.status).toBe(201);
      const fb = await send(first.id, { tick: "facebook", text: "Oak, longer", photoKeys: [] });
      expect(fb).toMatchObject({ status: 201, repeated: false });
      expect(await send(first.id, { tick: "facebook", text: "Edited since" })).toMatchObject({ status: 200, id: fb.id, repeated: true });
      expect(await send(fb.id!, { tick: "threads" })).toMatchObject({ status: 200, id: first.id, repeated: true });
      expect((await copyOf(fb.id!)).brief).toMatchObject({ group });
      const seen = (await (await open(new Request(`${base()}/${fb.id}`), params(fb.id))).json()) as { alsoOn: unknown };
      expect(seen.alsoOn).toEqual([{ id: first.id, channel: "THREADS_POST", status: "AWAITING_APPROVAL", scheduledFor: null }]);
      expect(await post({ channel: "FACEBOOK_POST", text: "Again", group, requestId: crypto.randomUUID() })).toMatchObject({ status: 409, code: "group.channelTaken", id: fb.id });
      const two = await Promise.all([1, 2].map(() => post({ channel: "X_POST", text: "Oak", group, requestId: crypto.randomUUID() })));
      expect(two.map((t) => t.status).sort()).toEqual([201, 409]);
    });
    it("a pin needs no link or board, alone or in a group", async () => {
      const pin = { channel: "PINTEREST_PIN", text: "Oak", pinTitle: "Oak", photoKeys: [key("a")] };
      expect((await post(pin)).status).toBe(201);
      expect(await post({ ...pin, group: crypto.randomUUID() })).toMatchObject({ status: 201 });
    });
    it("the older app's request still makes the other of Instagram and Facebook", async () => {
      const item = await make("INSTAGRAM_POST");
      const fb = await send(item.id, { version: 1 });
      expect(fb).toMatchObject({ status: 201, repeated: false });
      expect((await copyOf(fb.id!)).channel).toBe("FACEBOOK_POST");
      expect(await send(fb.id!, {})).toMatchObject({ status: 200, id: item.id, repeated: true });
    });
    it("refuses a field it doesn't know, an unknown tick, and a channel's text without its tick", async () => {
      const item = await make("INSTAGRAM_POST");
      for (const b of [{ channel: "THREADS_POST" }, { tick: "youtube" }, { text: "Oak" }]) expect((await send(item.id, b)).status, JSON.stringify(b)).toBe(400);
      expect(await groupSize(item.id)).toBe(0);
    });
    it("New post and Add channel at the same moment make one post, and Add channel gives it back", async () => {
      for (let i = 0; i < 5; i++) {
        const group = crypto.randomUUID();
        const first = await post({ channel: "THREADS_POST", text: "Oak", group });
        const [made, added] = await Promise.all([post({ channel: "X_POST", text: "Oak", group }), send(first.id, { tick: "x" })]);
        expect([200, 201]).toContain(added.status);
        expect(made.id).toBe(added.id);
        expect(await groupSize(group)).toBe(2);
      }
    });
    it("a group reaches no other business, also with the same group id", async () => {
      const group = crypto.randomUUID();
      const first = await post({ channel: "THREADS_POST", text: "Oak", group });
      const brief = { written: true, group };
      const sister = await prisma.brand.create({ data: { workspaceId: scope.workspaceId, slug: "sister", displayName: "S" } });
      const ws = await prisma.workspace.create({ data: { name: "G", slug: "g-add-channel" } });
      const far = await prisma.brand.create({ data: { workspaceId: ws.id, slug: "b", displayName: "G" } });
      for (const b of [sister, far]) await prisma.contentItem.create({ data: { workspaceId: b.workspaceId, brandId: b.id, title: "Theirs", channel: "FACEBOOK_POST", status: "AWAITING_APPROVAL", brief } });
      const state = async () => ((await (await open(new Request(`${base()}/${first.id}`), params(first.id))).json()) as { alsoOn: { id: string }[] }).alsoOn;
      expect(await state()).toEqual([]);
      const fb = await send(first.id, { tick: "facebook" });
      expect(fb).toMatchObject({ status: 201, repeated: false });
      expect((await state()).map((s) => s.id)).toEqual([fb.id]);
    });
    it("the others are listed as the calendar shows them, without a cancelled one", async () => {
      const group = crypto.randomUUID();
      const first = await post({ channel: "THREADS_POST", text: "Oak", group });
      const fb = await send(first.id, { tick: "facebook" });
      const x = await send(first.id, { tick: "x" });
      // A person's draft stored as in review waits for approval.
      await prisma.contentItem.update({ where: { id: fb.id }, data: { status: "DRAFT_REVIEW" } });
      await prisma.contentItem.update({ where: { id: x.id }, data: { status: "CANCELLED" } });
      const { alsoOn } = (await (await open(new Request(`${base()}/${first.id}`), params(first.id))).json()) as { alsoOn: object[] };
      expect(alsoOn).toEqual([{ id: fb.id, channel: "FACEBOOK_POST", status: "AWAITING_APPROVAL", scheduledFor: null }]);
    });
    it("needs content.create, and only reaches this business's posts", async () => {
      const item = await make("INSTAGRAM_POST");
      const ws = await prisma.workspace.create({ data: { name: "O", slug: "o-add-channel" } });
      const brand = await prisma.brand.create({ data: { workspaceId: ws.id, slug: "b", displayName: "O" } });
      const other = await prisma.contentItem.create({ data: { workspaceId: ws.id, brandId: brand.id, title: "Theirs", channel: "INSTAGRAM_POST", status: "APPROVED" } });
      expect((await send(other.id, { tick: "facebook" })).status).toBe(404);
      const reader = await prisma.user.create({ data: { email: "r@add-channel.test" } });
      const role = await prisma.role.create({ data: { workspaceId: scope.workspaceId, slug: "reader", name: "reader", permissions: ["brand.read"] } });
      await prisma.workspaceMember.create({ data: { workspaceId: scope.workspaceId, userId: reader.id, roleId: role.id } });
      who.userId = reader.id;
      try {
        expect((await send(item.id, { tick: "facebook" })).status).toBe(403);
      } finally {
        who.userId = scope.userId;
      }
    });
  });
});
