import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));
// Quality is only started, never run: no AI.
vi.mock("@/server/agents/engine", async (orig) => ({ ...(await orig<object>()), startAgentRun: vi.fn(async () => ({ id: "run" })) }));
vi.mock("@/server/storage/media", async (orig) => ({ ...(await orig<object>()), signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`) }));

import { prisma } from "@/server/db/prisma";
import { encryptCredentials } from "@/server/crypto/credentials";
import { GET as read, POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { packageHash } from "@/server/services/publishing";
import { REFUSE, type Readiness } from "@/server/services/publish-readiness";
import { postText } from "@/server/content/post-text";

/**
 * The post review drawer's server side, on a real database: the post view's publishing readiness (worded exactly as
 * scheduling refuses), and removing a picture (a new version through edit, logged in the post's history, approval
 * needed again). Nothing is posted anywhere (fetch throws; publish jobs are only queued).
 */
let ws: string;
let brand: string;
let conn: string;
let pinConn: string;
const editor = { id: "" };
const approver = { id: "" };
const publisherOnly = { id: "" };

beforeAll(async () => {
  vi.stubEnv("CREDENTIALS_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64"));
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in this test"); }));
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-review-drawer" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  const role = (slug: string, permissions: string[]) => prisma.role.create({ data: { workspaceId: ws, slug, name: slug, permissions } });
  const all = await role("owner", ["brand.read", "content.read", "content.create", "content.approve", "publish.execute", "agents.run"]);
  const pubOnly = await role("publisher", ["brand.read", "content.read", "content.approve", "publish.execute"]);
  const user = async (email: string, roleId: string) => {
    const id = (await prisma.user.create({ data: { email, name: email.split("@")[0] } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: id, roleId } });
    return id;
  };
  editor.id = await user("editor@drawer.test", all.id);
  approver.id = await user("approver@drawer.test", all.id);
  publisherOnly.id = await user("pub@drawer.test", pubOnly.id);
  conn = (await prisma.integrationConnection.create({
    data: {
      workspaceId: ws, brandId: brand, provider: "INSTAGRAM", externalAccountId: "ig-1", displayName: "Bois", status: "ACTIVE", scopes: [], connectedByUserId: editor.id,
      encryptedCredentials: encryptCredentials({ accessToken: "tok" }, 1), credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 30 * 86_400_000),
    },
  })).id;
  pinConn = (await prisma.integrationConnection.create({
    data: {
      workspaceId: ws, brandId: brand, provider: "PINTEREST", externalAccountId: "pin-1", displayName: "Bois pins", status: "ACTIVE", scopes: [], connectedByUserId: editor.id,
      encryptedCredentials: encryptCredentials({ accessToken: "tok" }, 1), credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 30 * 86_400_000),
    },
  })).id;
});
beforeEach(() => {
  who.userId = editor.id;
});

const key = (n: number, ext = "jpg") => `${ws}/${brand}/0000000${n}-aaaa.${ext}`;
const body = { hook: "Oak", caption: "Oak table.", hashtags: ["#oak"], slides: ["One", "Two"], script: [], pinTitle: "", altText: "A table" };
async function approved(channel: "INSTAGRAM_CAROUSEL" | "INSTAGRAM_POST" | "INSTAGRAM_REEL" | "PINTEREST_PIN", photoKeys: string[], extra: object = {}) {
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST post", channel, status: "APPROVED" } });
  const version = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: editor.id, body: { ...body, photoKeys, ...extra } } });
  await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: version.id, verdict: "APPROVED", userId: approver.id, packageHash: packageHash(item, version) } });
  return item.id;
}
const params = (id: string) => ({ params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: id }) as never });
const url = (id: string) => `http://x/api/v1/workspaces/${ws}/brands/${brand}/content/${id}`;
const post = (id: string, payload: object) => act(new Request(url(id), { method: "POST", body: JSON.stringify(payload), headers: { "content-type": "application/json" } }), params(id));
const view = async (id: string) => (await (await read(new Request(url(id)), params(id))).json()) as { readiness: Readiness; approvalValid: boolean; photoRemovals?: { by: string; pictures: number[]; from: number; to: number; at: string }[]; posted: { text: string; title?: string; link?: string | null } | null; products: { id: string; name: string; gone: boolean; imageUrl: string | null; url: string | null; sku: string | null; price: string | null; currency: string | null; inStock: boolean | null }[] };
const publish = (id: string, version: number, mediaKeys: string[]) => post(id, { action: "publish", version, connectionId: conn, mediaKeys });
const title = async (res: Response) => ((await res.json()) as { title?: string }).title;

describe("publishing readiness on the post view", () => {
  it("is ready for an approved carousel with its pictures", async () => {
    const id = await approved("INSTAGRAM_CAROUSEL", [key(1), key(2)]);
    expect((await view(id)).readiness).toEqual({ ready: true, blockers: [] });
  });

  it("says why a carousel with one picture can't go out, in the words scheduling refuses with", async () => {
    const id = await approved("INSTAGRAM_CAROUSEL", [key(1)]);
    const { readiness } = await view(id);
    expect(readiness.ready).toBe(false);
    expect(readiness.blockers).toEqual([{ code: "addPicture", message: "A carousel needs at least 2 images", action: "addPicture" }]);
    expect(await title(await publish(id, 1, [key(1)]))).toBe(readiness.blockers[0].message);
  });

  it("a PNG on Instagram: the same refusal on the view and when scheduling", async () => {
    const id = await approved("INSTAGRAM_POST", [key(1, "png")]);
    const { readiness } = await view(id);
    expect(readiness.blockers.map((b) => b.code)).toEqual(["jpegOnly"]);
    expect(await title(await publish(id, 1, [key(1, "png")]))).toBe(readiness.blockers[0].message);
  });

  it("names approval as a reason while the draft awaits it, beside its picture shortfall", async () => {
    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST waiting", channel: "INSTAGRAM_CAROUSEL", status: "AWAITING_APPROVAL" } });
    await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: editor.id, body: { ...body, photoKeys: [key(1)] } } });
    expect((await view(item.id)).readiness.blockers.map((b) => b.code)).toEqual(["approval", "addPicture"]);
  });

  it("a reel's cover picture is never posted, so it isn't counted (approvedMedia): only the missing video is named", async () => {
    const id = await approved("INSTAGRAM_REEL", [key(1)]);
    const { readiness } = await view(id);
    expect(readiness.blockers).toEqual([{ code: "noVideo", message: REFUSE.reelNoVideo, action: "chooseVideo" }]);
    expect(await title(await publish(id, 1, []))).toBe(REFUSE.reelNoVideo);
  });

  it("a Pin's title over CHANNEL_SPEC's limit: the same refusal on the view and when scheduling", async () => {
    const id = await approved("PINTEREST_PIN", [key(1, "png")], { pinTitle: "t".repeat(101) });
    const { readiness } = await view(id);
    expect(readiness.blockers).toEqual([{ code: "pinTitleOver", message: REFUSE.pinTitleOver(100), action: "shorten" }]);
    expect(await title(await post(id, { action: "publish", version: 1, connectionId: pinConn, boardId: "board-1", mediaKeys: [key(1, "png")] }))).toBe(readiness.blockers[0].message);
  });

  it("a Pin's text with its hashtags over 500 and its alt text over 500: the view names both, scheduling refuses the first", async () => {
    const id = await approved("PINTEREST_PIN", [key(1)], { caption: "d".repeat(495), hashtags: ["#oak"], altText: "a".repeat(501) });
    const { readiness } = await view(id);
    expect(readiness.blockers.map((b) => b.code)).toEqual(["textOver", "altTextOver"]);
    expect(readiness.blockers[1].message).toBe(REFUSE.altTextOver(500));
    expect(await title(await post(id, { action: "publish", version: 1, connectionId: pinConn, boardId: "board-1" }))).toBe(readiness.blockers[0].message);
  });
});

describe("removing a picture from the drawer", () => {
  // What the web's removePhotoEdit sends: the draft's pictures in order, minus one.
  const remove = (id: string, version: number, keys: string[]) => post(id, { action: "edit", version, body: { ...body, photoKeys: keys } });

  it("on an approved post makes a new version that needs approval again, and logs who took which picture off", async () => {
    const id = await approved("INSTAGRAM_CAROUSEL", [key(1), key(2), key(3)]);
    const res = await remove(id, 1, [key(1), key(3)]);
    expect(res.status).toBe(200);
    const latest = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id }, orderBy: { version: "desc" } });
    expect(latest.version).toBe(2);
    expect(latest.body).toMatchObject({ photoKeys: [key(1), key(3)] });
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id } })).status).toBe("DRAFT_REVIEW");
    const state = await view(id);
    expect(state.approvalValid).toBe(false);
    expect(state.photoRemovals).toEqual([{ by: "editor", pictures: [2], from: 1, to: 2, at: expect.any(String) }]);
    // The approval of v1 can't publish v2's pictures, nor v1's.
    who.userId = approver.id;
    expect(await title(await publish(id, 1, [key(1), key(2), key(3)]))).toBe("A newer draft exists. It needs approval first.");
  });

  it("is refused (403) to someone who can't edit, and changes nothing", async () => {
    const id = await approved("INSTAGRAM_CAROUSEL", [key(1), key(2), key(3)]);
    who.userId = publisherOnly.id;
    expect((await remove(id, 1, [key(1), key(3)])).status).toBe(403);
    expect(await prisma.contentVersion.count({ where: { contentItemId: id } })).toBe(1);
    expect(await prisma.auditEvent.count({ where: { entityId: id, action: "content.photo.removed" } })).toBe(0);
  });

  it("adding pictures logs no removal", async () => {
    const id = await approved("INSTAGRAM_CAROUSEL", [key(1)]);
    expect((await remove(id, 1, [key(1), key(2)])).status).toBe(200);
    expect((await view(id)).photoRemovals).toEqual([]);
  });
});

describe("a removed picture takes its slide note with it", () => {
  // A carousel's version 1 with its own notes (and claims to confirm); the drawer sends its stored notes back unchanged.
  async function carousel(photoKeys: string[], slides: string[], extra: object = {}) {
    const id = await approved("INSTAGRAM_CAROUSEL", photoKeys, { slides, ...extra });
    return { id, v1: await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version: 1 } }) };
  }
  const removeKeeping = (id: string, keys: string[], slides: string[]) => post(id, { action: "edit", version: 1, body: { ...body, slides, photoKeys: keys } });
  const latestBody = async (id: string) => (await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id }, orderBy: { version: "desc" } })).body as { slides: string[]; photoKeys: string[]; needsConfirmation?: unknown };

  it("the middle picture: its note goes, the later notes move up beside their pictures, extra notes stay", async () => {
    const slides = ["One", "Two", "Three", "Extra"];
    const { id, v1 } = await carousel([key(1), key(2), key(3)], slides);
    expect((await removeKeeping(id, [key(1), key(3)], slides)).status).toBe(200);
    expect(await latestBody(id)).toMatchObject({ photoKeys: [key(1), key(3)], slides: ["One", "Three", "Extra"] });
    // The earlier version and the removal's history entry are as they were.
    expect((await prisma.contentVersion.findUniqueOrThrow({ where: { id: v1.id } })).body).toEqual(v1.body);
    expect((await view(id)).photoRemovals).toEqual([{ by: "editor", pictures: [2], from: 1, to: 2, at: expect.any(String) }]);
  });

  it("several pictures at once, a blank note keeping its picture's place", async () => {
    const stored = ["One", "", "Three", "Four"];
    const { id } = await carousel([key(1), key(2), key(3), key(4)], stored);
    expect((await removeKeeping(id, [key(2), key(4)], stored)).status).toBe(200);
    expect((await latestBody(id)).slides).toEqual(["", "Four"]);
  });

  it("a picture past the last note leaves the notes alone", async () => {
    const { id } = await carousel([key(1), key(2), key(3)], ["One", "Two"]);
    expect((await removeKeeping(id, [key(1), key(2)], ["One", "Two"])).status).toBe(200);
    expect((await latestBody(id)).slides).toEqual(["One", "Two"]);
  });

  it("keeps the Creator's claims to confirm: dropping the note isn't the person's text edit", async () => {
    const claims = ["The oak comes from France"];
    const { id } = await carousel([key(1), key(2), key(3)], ["One", "Two", "Three"], { needsConfirmation: claims });
    expect((await removeKeeping(id, [key(1), key(3)], ["One", "Two", "Three"])).status).toBe(200);
    expect(await latestBody(id)).toMatchObject({ slides: ["One", "Three"], needsConfirmation: claims });
  });

  it("notes the person changed in the same save are kept as they sent them", async () => {
    const { id } = await carousel([key(1), key(2), key(3)], ["One", "Two", "Three"]);
    expect((await removeKeeping(id, [key(1), key(3)], ["One", "Two", "Three, new"])).status).toBe(200);
    expect((await latestBody(id)).slides).toEqual(["One", "Two", "Three, new"]);
  });

  it("only a carousel pairs notes with pictures: a post's notes are left as they are", async () => {
    const id = await approved("INSTAGRAM_POST", [key(1), key(2)], { slides: ["One", "Two"] });
    expect((await removeKeeping(id, [key(2)], ["One", "Two"])).status).toBe(200);
    expect((await latestBody(id)).slides).toEqual(["One", "Two"]);
  });

  it("a carousel's save keeps a blank note between others, so the later notes stay on their pictures", async () => {
    const { id } = await carousel([key(1), key(2), key(3)], ["One", "Two", "Three"]);
    expect((await removeKeeping(id, [key(1), key(2), key(3)], ["One", " ", "Three", "", ""])).status).toBe(200);
    expect((await latestBody(id)).slides).toEqual(["One", "", "Three"]);
  });
});

describe("the posted text on the post view", () => {
  it("is the publisher's text: caption then hashtags", async () => {
    const id = await approved("INSTAGRAM_CAROUSEL", [key(1), key(2)]);
    expect((await view(id)).posted).toEqual({ text: postText(body) });
    expect(postText(body)).toBe(["Oak table.", "#oak"].join(String.fromCharCode(10, 10)));
  });
  it("a Pin's title and description show whole (scheduling refuses them over the limit, nothing is cut), with its link", async () => {
    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST pin", channel: "PINTEREST_PIN", status: "APPROVED" } });
    await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: editor.id, body: { ...body, caption: "d".repeat(600), hashtags: [], pinTitle: "t".repeat(150), pinLink: "https://shop.example/oak", photoKeys: [key(1)] } } });
    const { posted } = await view(item.id);
    expect(posted?.title).toHaveLength(150);
    expect(posted?.text).toHaveLength(600);
    expect(posted?.link).toBe("https://shop.example/oak");
  });
});

describe("product cards on the post view", () => {
  it("carry each linked product's picture, price, stock, link and SKU, and a product gone from the catalogue as gone", async () => {
    const p = await prisma.product.create({ data: { workspaceId: ws, brandId: brand, source: "MANUAL", title: "Oslo TV unit", url: "https://shop.example/oslo", sku: "OSLO-1", price: "499.00", currency: "EUR", inStock: true, imageUrl: "https://cdn.example/oslo.jpg" } });
    const gone = await prisma.product.create({ data: { workspaceId: ws, brandId: brand, source: "MANUAL", title: "Old chair", archivedAt: new Date() } });
    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST product", channel: "INSTAGRAM_POST", status: "DRAFT_REVIEW", productIds: [p.id, gone.id] } });
    await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: editor.id, body: { ...body, photoKeys: [key(1)], productIds: [p.id, gone.id] } } });
    const { products } = await view(item.id);
    expect(products[0]).toMatchObject({ id: p.id, name: "Oslo TV unit", gone: false, imageUrl: "https://cdn.example/oslo.jpg", url: "https://shop.example/oslo", sku: "OSLO-1", price: "499", currency: "EUR", inStock: true });
    expect(products[1]).toMatchObject({ id: gone.id, gone: true });
  });
});
