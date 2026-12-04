import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/services/subscriptions", async (orig) => ({ ...(await orig<object>()), requirePlan: vi.fn(async () => {}) }));
// Quality is only started here (asserted), never run: no AI.
vi.mock("@/server/agents/engine", async (orig) => ({ ...(await orig<object>()), startAgentRun: vi.fn(async () => ({ id: "run" })) }));
vi.mock("@/server/storage/media", async (orig) => ({ ...(await orig<object>()), signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`) }));

import { prisma } from "@/server/db/prisma";
import { encryptCredentials } from "@/server/crypto/credentials";
import { startAgentRun } from "@/server/agents/engine";
import { POST as act } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { packageHash } from "@/server/services/publishing";

/**
 * A carousel whose approved draft has one picture gets the rest from the publish form (owner's item 3): the web sends
 * the same "edit" a person's save does. On a real database: a new version, the approval no longer holding, Quality
 * started for it, publishing refused until the new version is approved, only for people who can edit, and a stale
 * version refused. Nothing is posted anywhere (fetch throws; the publish job is only queued).
 */
let ws: string;
let brand: string;
let conn: string;
const editor = { id: "" };
const approver = { id: "" };
const publisherOnly = { id: "" };

beforeAll(async () => {
  vi.stubEnv("CREDENTIALS_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64"));
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in this test"); }));
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-carousel-photos" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  const role = (slug: string, permissions: string[]) => prisma.role.create({ data: { workspaceId: ws, slug, name: slug, permissions } });
  const all = await role("owner", ["brand.read", "content.read", "content.create", "content.approve", "publish.execute", "agents.run"]);
  const pubOnly = await role("publisher", ["brand.read", "content.read", "content.approve", "publish.execute"]);
  const user = async (email: string, roleId: string) => {
    const id = (await prisma.user.create({ data: { email, name: email } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: id, roleId } });
    return id;
  };
  editor.id = await user("editor@car.test", all.id);
  approver.id = await user("approver@car.test", all.id);
  publisherOnly.id = await user("pub@car.test", pubOnly.id);
  conn = (await prisma.integrationConnection.create({
    data: {
      workspaceId: ws, brandId: brand, provider: "INSTAGRAM", externalAccountId: "ig-1", displayName: "Bois", status: "ACTIVE", scopes: [], connectedByUserId: editor.id,
      encryptedCredentials: encryptCredentials({ accessToken: "tok" }, 1), credentialKeyVersion: 1, tokenExpiresAt: new Date(Date.now() + 30 * 86_400_000),
    },
  })).id;
});
beforeEach(() => {
  who.userId = editor.id;
  vi.mocked(startAgentRun).mockClear();
});

const key = (n: number) => `${ws}/${brand}/0000000${n}-aaaa.jpg`;
const body = { hook: "Oak", caption: "Oak table.", hashtags: ["#oak"], slides: ["One", "Two"], script: [], pinTitle: "", altText: "A table" };
async function approvedCarousel(extra: object = {}) {
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST carousel", channel: "INSTAGRAM_CAROUSEL", status: "APPROVED" } });
  const version = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: editor.id, body: { ...body, photoKeys: [key(1)], ...extra } } });
  await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: version.id, verdict: "APPROVED", userId: approver.id, packageHash: packageHash(item, version) } });
  return item.id;
}
const post = (id: string, payload: object) =>
  act(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content/${id}`, { method: "POST", body: JSON.stringify(payload), headers: { "content-type": "application/json" } }), {
    params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: id }) as never,
  });
// What the web's addPhotosEdit sends.
const addPhotos = (id: string, version: number, keys: string[]) => post(id, { action: "edit", version, body: { ...body, photoKeys: keys } });
const publish = (id: string, version: number, mediaKeys: string[]) => post(id, { action: "publish", version, connectionId: conn, mediaKeys });
const title = async (res: Response) => ((await res.json()) as { title?: string }).title;

describe("adding the pictures a carousel's approved draft lacks", () => {
  it("makes a new version back in review, with the old approval no longer holding, and starts Quality for it", async () => {
    const id = await approvedCarousel();
    // The approved draft alone can't publish: one picture, two needed.
    expect(await title(await publish(id, 1, [key(1)]))).toBe("A carousel needs at least 2 images");
    // Nor can the picture it lacks go out with this approval: the approved list's own problem is named first.
    expect(await title(await publish(id, 1, [key(1), key(2)]))).toBe("A carousel needs at least 2 images");

    const res = await addPhotos(id, 1, [key(1), key(2)]);
    expect(res.status).toBe(200);
    const state = (await res.json()) as { approvalValid: boolean };
    expect(state.approvalValid).toBe(false);
    const latest = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id }, orderBy: { version: "desc" } });
    expect(latest.version).toBe(2);
    expect(latest.body).toMatchObject({ ...body, photoKeys: [key(1), key(2)] });
    expect((await prisma.contentItem.findUniqueOrThrow({ where: { id } })).status).toBe("DRAFT_REVIEW");
    expect(startAgentRun).toHaveBeenCalledTimes(1);
    expect(startAgentRun).toHaveBeenCalledWith({ workspaceId: ws, brandId: brand, agentKey: "quality", trigger: "event", input: { itemId: id, version: 2 } });
    expect(await prisma.auditEvent.count({ where: { entityId: id, action: "content.edit" } })).toBe(1);
  });

  it("refuses to publish the new version until it is approved, then posts only its pictures", async () => {
    const id = await approvedCarousel();
    await addPhotos(id, 1, [key(1), key(2)]);
    who.userId = approver.id;
    expect(await title(await publish(id, 1, [key(1), key(2)]))).toBe("A newer draft exists. It needs approval first.");
    expect(await title(await publish(id, 2, [key(1), key(2)]))).toBe("Only an approved version can be published");
    // Still waiting for Quality: no approval either.
    expect(await title(await post(id, { action: "decide", version: 2, verdict: "APPROVED", seenScheduledFor: null }))).toBe("This post isn't waiting for approval");
    expect(await prisma.publicationAttempt.count({ where: { contentItemId: id } })).toBe(0);

    // Quality passes (as its run would leave it), then an approver signs off v2.
    const v2 = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version: 2 } });
    await prisma.qualityCheck.create({ data: { contentVersionId: v2.id, overall: "PASS", results: [] } });
    await prisma.contentItem.update({ where: { id }, data: { status: "AWAITING_APPROVAL" } });
    const decided = await post(id, { action: "decide", version: 2, verdict: "APPROVED", seenScheduledFor: null, noAutoPublish: true });
    expect(decided.status, JSON.stringify(await decided.clone().json())).toBe(200);
    const ok = await publish(id, 2, [key(1), key(2)]);
    expect(ok.status).toBe(200);
    const attempt = await prisma.publicationAttempt.findFirstOrThrow({ where: { contentItemId: id } });
    expect(attempt.target).toMatchObject({ media: [key(1), key(2)] });
    expect(attempt.status).toBe("SCHEDULED");
  });

  it("is for people who can edit the post", async () => {
    const id = await approvedCarousel();
    who.userId = publisherOnly.id;
    expect((await addPhotos(id, 1, [key(1), key(2)])).status).toBe(403);
    expect(await prisma.contentVersion.count({ where: { contentItemId: id } })).toBe(1);
    expect(startAgentRun).not.toHaveBeenCalled();
  });

  it("refuses a stale version with 409 and changes nothing", async () => {
    const id = await approvedCarousel();
    expect((await addPhotos(id, 1, [key(1), key(2)])).status).toBe(200);
    vi.mocked(startAgentRun).mockClear();
    const stale = await addPhotos(id, 1, [key(1), key(3)]);
    expect(stale.status).toBe(409);
    expect(await prisma.contentVersion.count({ where: { contentItemId: id } })).toBe(2);
    expect(startAgentRun).not.toHaveBeenCalled();
  });

  it("refuses a picture that isn't this brand's", async () => {
    const id = await approvedCarousel();
    expect(await title(await addPhotos(id, 1, [key(1), "other/brand/x.jpg"]))).toBe("Unknown image");
    expect(await prisma.contentVersion.count({ where: { contentItemId: id } })).toBe(1);
  });

  it("refuses links on a draft that names its pictures: the approval didn't cover them", async () => {
    const id = await approvedCarousel();
    const res = await post(id, { action: "publish", version: 1, connectionId: conn, mediaKeys: [key(1)], imageLinks: ["https://cdn.example/other.jpg"] });
    expect(await title(res)).toBe("Post the photos on the approved draft, or edit the post first");
    expect(await prisma.publicationAttempt.count({ where: { contentItemId: id } })).toBe(0);

    const single = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST single", channel: "INSTAGRAM_POST", status: "APPROVED" } });
    const v = await prisma.contentVersion.create({ data: { contentItemId: single.id, version: 1, createdBy: editor.id, body: { ...body, photoKeys: [] } } });
    await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: single.id, contentVersionId: v.id, verdict: "APPROVED", userId: approver.id, packageHash: packageHash(single, v) } });
    const one = await post(single.id, { action: "publish", version: 1, connectionId: conn, imageLinks: ["https://cdn.example/photo.jpg"] });
    expect(await title(one)).toBe("Post the photos on the approved draft, or edit the post first");
    expect(await prisma.publicationAttempt.count({ where: { contentItemId: single.id } })).toBe(0);
  });

  it("refuses an approved post's pictures swapped for another brand's or an unapproved file through the API", async () => {
    const id = await approvedCarousel();
    // The approved draft has one picture of two needed: that is said first, whatever was sent.
    expect(await title(await publish(id, 1, [key(1), "other/brand/x.jpg"]))).toBe("A carousel needs at least 2 images");
    expect(await title(await publish(id, 1, [key(2), key(3)]))).toBe("A carousel needs at least 2 images");
    expect(await prisma.publicationAttempt.count({ where: { contentItemId: id } })).toBe(0);
  });

  it("keeps the claims to confirm when only pictures are added, and drops them once the text changes", async () => {
    const id = await approvedCarousel({ needsConfirmation: ["Made in France"] });
    expect((await addPhotos(id, 1, [key(1), key(2)])).status).toBe(200);
    const v2 = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version: 2 } });
    expect(v2.body).toMatchObject({ needsConfirmation: ["Made in France"], photoKeys: [key(1), key(2)] });
    expect((await post(id, { action: "edit", version: 2, body: { ...body, caption: "New words.", photoKeys: [key(1), key(2)] } })).status).toBe(200);
    const v3 = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id, version: 3 } });
    expect(v3.body).not.toHaveProperty("needsConfirmation");
  });

  it("refuses a non-JPEG picture added to an Instagram draft", async () => {
    const id = await approvedCarousel();
    expect(await title(await addPhotos(id, 1, [key(1), `${ws}/${brand}/00000009-aaaa.png`]))).toBe("Instagram only accepts JPEG photos. Upload a .jpg instead.");
    expect(await prisma.contentVersion.count({ where: { contentItemId: id } })).toBe(1);
  });
});
