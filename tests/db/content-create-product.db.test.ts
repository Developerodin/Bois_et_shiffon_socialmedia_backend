import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/agents/engine", () => ({ startAgentRun: vi.fn(async () => null), NothingToDoError: class extends Error {} }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));
vi.mock("@/server/storage/media", async (orig) => ({ ...(await orig<object>()), signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`) }));

import { GET as list, POST as create } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { chosenGoal } from "@/server/content/post-brief";
import { prisma } from "@/server/db/prisma";
import { postAiKey, withChosen } from "@/server/services/publishing";

/** New post under the calendar's product filter: the post is linked to that product, whatever its pictures name. */
let ws: string;
let brand: string;
const ids = {} as Record<"oak1" | "oak2" | "elm" | "old" | "foreign" | "clip", string>;
const pic = (n: string) => `${ws}/${brand}/${n}.jpg`;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-create-product" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  const other = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b2", displayName: "B2" } })).id;
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "editor", name: "editor", permissions: ["brand.read", "content.create"] } });
  const u = await prisma.user.create({ data: { email: "editor@create-product.test", name: "Editor" } });
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId: role.id } });
  who.userId = u.id;
  const product = async (title: string, more: object) => (await prisma.product.create({ data: { workspaceId: ws, brandId: brand, source: "SHOPIFY", title, ...more } })).id;
  ids.oak1 = await product("Oak", { externalId: "1", url: "https://shop.example/products/oak?variant=1" });
  ids.oak2 = await product("Oak", { externalId: "2", url: "https://shop.example/products/oak?variant=2" });
  ids.elm = await product("Elm", { externalId: "3", url: "https://shop.example/products/elm" });
  ids.old = await product("Old", { externalId: "4", archivedAt: new Date() });
  ids.foreign = await product("Theirs", { brandId: other, externalId: "5" });
  const photo = (n: string, handle: string) => ({ title: n, kind: null, url: `https://shop.example/products/${handle}`, imageKey: pic(n) });
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: brand, assets: { products: [photo("oak", "oak"), photo("elm", "elm")] } } });
  ids.clip = (await prisma.mediaUpload.create({ data: { workspaceId: ws, brandId: brand, kind: "video", status: "VERIFIED", bytes: 1000, createdBy: u.id, key: `${ws}/${brand}/clip.mp4`, width: 1080, height: 1920, durationSec: 40 } })).id;
});
beforeEach(() => void vi.stubEnv("FACEBOOK_REELS_ENABLED", ws));

const base = () => `http://x/api/v1/workspaces/${ws}/brands/${brand}/content`;
const send = (b: object) => ({ method: "POST", body: JSON.stringify(b), headers: { "content-type": "application/json" } });
const post = (b: object) => create(new Request(base(), send(b)), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
const item = (id: string) => prisma.contentItem.findUniqueOrThrow({ where: { id }, include: { versions: true } });
const made = async (b: object) => {
  const res = await post(b);
  expect(res.status).toBe(201);
  return item(((await res.json()) as { id: string }).id);
};
const add = async (id: string, b: object) => {
  const res = await act(new Request(`${base()}/${id}`, send({ action: "addChannel", ...b })), { params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: id }) });
  expect(res.status).toBe(201);
  return item(((await res.json()) as { id: string }).id);
};
const kinds = () => ({
  written: { channel: "FACEBOOK_POST", text: "Hello" },
  ai: { channel: "INSTAGRAM_POST", goal: "newArrival", product: { title: "Oak", photoKey: pic("upload") } },
  reel: { channel: "INSTAGRAM_REEL", text: "Hello" },
  "Facebook reel": { channel: "FACEBOOK_REEL", text: "Hello" },
  YouTube: { channel: "YOUTUBE_VIDEO", title: "Oak", description: "d", privacy: "unlisted", madeForKids: false, tags: [], source: { kind: "upload", id: ids.clip } },
});
const KINDS = ["written", "ai", "reel", "Facebook reel", "YouTube"] as const;

describe("POST content with productId", () => {
  it.each(KINDS)("%s: linked to the product as posts store it, in the post and its version, and listed under it", async (kind) => {
    const p = await made({ ...kinds()[kind], productId: ids.oak2 });
    expect(p.productIds).toEqual([ids.oak1]);
    for (const v of p.versions) expect(v.body).toMatchObject({ productIds: [ids.oak1] });
    const listed = (await (await list(new Request(`${base()}?product=${ids.oak2}`), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) })).json()) as { items: { id: string }[] };
    expect(listed.items.map((i) => i.id)).toContain(p.id);
  });

  it.each(KINDS)("%s: an unknown, archived or other brand's product is refused and nothing is made", async (kind) => {
    const before = await prisma.contentItem.count();
    for (const productId of ["nope", ids.old, ids.foreign]) {
      const res = await post({ ...kinds()[kind], productId });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "product.unknown" });
    }
    expect(await prisma.contentItem.count()).toBe(before);
  });

  it("a refused product doesn't count as an AI post, and a repeat gets its post back whatever became of the product", async () => {
    const hits = async () => (await prisma.rateLimitBucket.findUnique({ where: { key: postAiKey(ws) } }))?.count ?? 0;
    const was = await hits();
    expect((await post({ ...kinds().ai, productId: "nope" })).status).toBe(400);
    expect(await hits()).toBe(was);
    const requestId = "5d2b8f1a-3c4e-4f6a-9b7c-1e2d3f4a5b6d";
    const first = await made({ ...kinds().ai, productId: ids.oak1, requestId });
    expect(await hits()).toBe(was + 1);
    const again = await post({ ...kinds().ai, productId: "nope", requestId });
    expect(await again.json()).toEqual({ id: first.id, repeated: true });
  });

  it("a library photo of a product the catalogue lacks doesn't make the chosen product the picked one", async () => {
    const { id, assets } = await prisma.brandProfile.findFirstOrThrow({ where: { brandId: brand } });
    const { products } = assets as { products: object[] };
    await prisma.brandProfile.update({ where: { id }, data: { assets: { products: [...products, { title: "Lamp", kind: null, url: "https://shop.example/products/lamp", imageKey: pic("lamp") }] } } });
    try {
      const p = await made({ ...kinds().ai, product: { title: "Lamp", photoKey: pic("lamp") }, productId: ids.oak1 });
      expect(p.productIds).toEqual([ids.oak1]);
      expect(p.brief).toMatchObject({ pickedProducts: [] });
    } finally {
      await prisma.brandProfile.update({ where: { id }, data: { assets: { products } } });
    }
  });

  it("beside the products its pictures name, each once; left out, only those", async () => {
    const elm = { channel: "FACEBOOK_POST", text: "Hello", photoKeys: [pic("elm")] };
    expect((await made({ ...elm, productId: ids.oak1 })).productIds).toEqual([ids.elm, ids.oak1]);
    expect((await made({ ...elm, productId: ids.elm })).productIds).toEqual([ids.elm]);
    const plain = await made(elm);
    expect(plain.productIds).toEqual([ids.elm]);
    expect(plain.brief).toEqual({ written: true });
  });

  it("an AI post's brief names every product, the photo's first; its copies keep the goal chosen with it", async () => {
    const ai = { ...kinds().ai, product: { title: "Elm photo", photoKey: pic("elm") } };
    expect((await made(ai)).brief).toMatchObject({ products: ["Elm photo"], pickedProducts: [ids.elm] });
    const first = await made({ ...ai, productId: ids.oak1 });
    expect(first.brief).toMatchObject({ products: ["Elm", "Oak"], angle: "newArrival", pickedProducts: [ids.elm] });
    // An upload: the product chosen with it, or none. A caller can't name them.
    expect((await made({ ...kinds().ai, productId: ids.oak1 })).brief).toMatchObject({ pickedProducts: [ids.oak1] });
    const sent = await post({ ...kinds().ai, pickedProducts: [ids.elm], brief: { pickedProducts: [ids.elm] } });
    if (sent.status === 201) expect((await item(((await sent.json()) as { id: string }).id)).brief).toMatchObject({ pickedProducts: [] });
    else expect(sent.status).toBe(400);
    // Written and checked, it waits for approval.
    await prisma.contentVersion.create({ data: { contentItemId: first.id, version: 1, createdBy: "agent", body: { caption: "Hello", hashtags: [], photoKeys: [pic("elm")], productIds: first.productIds } } });
    await prisma.contentItem.update({ where: { id: first.id }, data: { status: "AWAITING_APPROVAL" } });
    const copy = await add(first.id, { tick: "facebook" });
    expect(copy.productIds).toEqual([ids.elm, ids.oak1]);
    for (const p of [copy, await add(copy.id, { tick: "threads" })]) {
      expect(p.brief).toMatchObject({ written: true, goal: "awareness", angle: "newArrival", photoKeys: [pic("elm")], pickedProducts: [ids.elm] });
      expect(chosenGoal(p.brief)).toBe("newArrival");
    }
  });

  it.each([null, new Date()])("a copy made from a copy keeps it too (archived meanwhile: %s)", async (archivedAt) => {
    const both = [pic("oak"), pic("elm")];
    const first = await made({ channel: "FACEBOOK_POST", text: "Hello", photoKeys: both, productId: ids.oak1 });
    const copy = await add(first.id, { tick: "threads", photoKeys: both });
    await prisma.product.update({ where: { id: ids.oak1 }, data: { archivedAt } });
    try {
      expect((await add(copy.id, { tick: "linkedin", photoKeys: [pic("elm")] })).productIds).toEqual([ids.elm, ids.oak1]);
    } finally {
      await prisma.product.update({ where: { id: ids.oak1 }, data: { archivedAt: null } });
    }
  });

  it("with ten products named by the pictures the refusal says to take the filter's off", async () => {
    const named = Array.from({ length: 10 }, (_, n) => `named-${n}`);
    await expect(withChosen({ workspaceId: ws, brandId: brand }, named, ids.oak1)).rejects.toMatchObject({ code: "product.tooMany", message: expect.stringContaining("Take the calendar filter's product off") });
  });

  it("a copy on another channel keeps it, also without the picture that names it too; the Facebook copy of a reel has it", async () => {
    const first = await made({ channel: "FACEBOOK_POST", text: "Hello", photoKeys: [pic("oak"), pic("elm")], productId: ids.oak1 });
    expect((await add(first.id, { tick: "threads", photoKeys: [pic("elm")] })).productIds).toEqual([ids.elm, ids.oak1]);
    const reel = await made({ channel: "INSTAGRAM_REEL", text: "Hello", alsoFacebook: true, productId: ids.oak1 });
    expect(await add(reel.id, { tick: "facebook" })).toMatchObject({ channel: "FACEBOOK_REEL", productIds: [ids.oak1] });
  });
});
