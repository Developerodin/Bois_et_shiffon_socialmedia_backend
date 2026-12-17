import { beforeAll, describe, expect, it } from "vitest";
import type { ContentChannel, ContentStatus } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { addChannel } from "@/server/services/publishing";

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
  it("refuses an unchecked, blocked or turned-down draft, an old version, another channel and another business", async () => {
    for (const status of ["DRAFT_REVIEW", "BLOCKED", "REJECTED", "CANCELLED"] as const) await expect(addChannel(scope, (await make("INSTAGRAM_POST", { status })).id), status).rejects.toThrow(/isn't ready to copy/);
    const claims = { body: { needsConfirmation: ["Solid oak"] } };
    await expect(addChannel(scope, (await make("INSTAGRAM_POST", { ...claims, status: "AWAITING_APPROVAL" })).id)).rejects.toThrow(/Approve this post first/);
    await expect(addChannel(scope, (await make("INSTAGRAM_POST", claims)).id)).resolves.toMatchObject({ repeated: false });
    await expect(addChannel(scope, (await make("INSTAGRAM_POST")).id, { version: 2 })).rejects.toThrow(/newer draft/);
    await expect(addChannel(scope, (await make("X_POST")).id)).rejects.toThrow(/Only Instagram and Facebook/);
    await expect(addChannel({ ...scope, brandId: "other" }, (await make("INSTAGRAM_POST")).id)).rejects.toThrow("Post not found");
  });
  it("a reel is only marked, its brief kept, and unmarked", async () => {
    const reel = await make("INSTAGRAM_REEL", { brief: { handReel: true, goal: "g" } });
    await addChannel(scope, reel.id);
    expect((await copyOf(reel.id)).brief).toEqual({ handReel: true, goal: "g", alsoFacebook: true });
    await addChannel(scope, reel.id, { off: true });
    expect((await copyOf(reel.id)).brief).toEqual({ handReel: true, goal: "g" });
  });
});
