import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { unzipSync, strFromU8 } from "fflate";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/storage/media", async (orig) => ({
  ...(await orig<object>()),
  signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`),
}));

import { prisma } from "@/server/db/prisma";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/package/route";
import { packageHash } from "@/server/services/publishing";
import { postText } from "@/shared";

/**
 * A LinkedIn or X post is posted by hand (post editor plan PR-10): its package is the approved text exactly as
 * postText makes it and the approved pictures in order, behind the story package's gates. Storage is stubbed: the
 * signed links are fetched from a stub that returns each key's name as its bytes.
 */
let ws: string;
let brand: string;
let otherBrand: string;
const staff = { id: "" };
const viewer = { id: "" };

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-manual-package" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  otherBrand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b2", displayName: "B2" } })).id;
  const role = async (slug: string, permissions: string[]) => (await prisma.role.create({ data: { workspaceId: ws, slug, name: slug, permissions } })).id;
  const member = async (email: string, roleId: string) => {
    const id = (await prisma.user.create({ data: { email, name: email } })).id;
    await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: id, roleId } });
    return id;
  };
  staff.id = await member("staff@manual-package.test", await role("staff", ["brand.read", "content.read", "content.create", "content.download", "publish.execute"]));
  viewer.id = await member("viewer@manual-package.test", await role("viewer", ["brand.read", "content.read"]));
});
beforeEach(() => {
  who.userId = staff.id;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(new TextEncoder().encode(`bytes of ${String(url).split("/").pop()}`), { status: 200 })));
});

let n = 0;
const body = { hook: "Not posted", caption: "Oak, oiled by hand. Comment below.", hashtags: ["#oak", "#wood"], slides: [], script: [], pinTitle: "", altText: "" };
async function approvedPost(channel: "LINKEDIN_POST" | "X_POST" | "INSTAGRAM_POST", extra: object = {}, opts: { status?: "APPROVED" | "AWAITING_APPROVAL"; brandId?: string } = {}) {
  const b = opts.brandId ?? brand;
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: b, title: `TEST ${++n}`, channel, status: opts.status ?? "APPROVED" } });
  const v = await prisma.contentVersion.create({ data: { contentItemId: item.id, version: 1, createdBy: staff.id, body: { ...body, ...extra } } });
  await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: b, contentItemId: item.id, contentVersionId: v.id, verdict: "APPROVED", userId: staff.id, packageHash: packageHash(item, v) } });
  return item.id;
}
const get = (id: string, zip = false, brandId = brand) =>
  GET(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brandId}/content/${id}/package${zip ? "?format=zip" : ""}`), {
    params: Promise.resolve({ workspaceId: ws, brandId, contentId: id }) as never,
  });
const key = (ext = "jpg", b = brand) => `${ws}/${b}/p-${++n}.${ext}`;

describe("a LinkedIn or X post's package", () => {
  it("is the approved text as posted and the approved pictures, in order", async () => {
    const pic = key("png");
    const id = await approvedPost("LINKEDIN_POST", { photoKeys: [pic] });
    const res = await get(id);
    expect(res.status).toBe(200);
    const pack = (await res.json()) as { text: string; pictures: { n: number; url: string; ext: string }[] };
    expect(pack.text).toBe(postText(body));
    expect(pack.text).toBe("Oak, oiled by hand. Comment below.\n\n#oak #wood");
    expect(pack.pictures).toEqual([{ n: 1, url: `https://signed.example/${pic}`, ext: "png" }]);
    expect(await prisma.auditEvent.count({ where: { entityId: id, action: "content.package.download" } })).toBe(1);
  });

  it("zips text.txt and the pictures", async () => {
    const pic = key("jpg");
    const id = await approvedPost("X_POST", { photoKeys: [pic], caption: "Short. Save it.", hashtags: [] });
    const res = await get(id, true);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(files)).toEqual(["text.txt", "picture-1.jpg"]);
    expect(strFromU8(files["text.txt"]!)).toBe("Short. Save it.");
    expect(strFromU8(files["picture-1.jpg"]!)).toBe(`bytes of ${pic.split("/").pop()}`);
  });

  it("leaves out a picture key that isn't this brand's", async () => {
    const id = await approvedPost("LINKEDIN_POST", { photoKeys: [key("jpg", otherBrand)] });
    expect(((await (await get(id)).json()) as { pictures: unknown[] }).pictures).toEqual([]);
  });

  it("needs an approval that still holds", async () => {
    const waiting = await approvedPost("LINKEDIN_POST", {}, { status: "AWAITING_APPROVAL" });
    expect((await get(waiting)).status).toBe(409);
    const changed = await approvedPost("LINKEDIN_POST");
    await prisma.contentVersion.create({ data: { contentItemId: changed, version: 2, createdBy: staff.id, body: { ...body, caption: "Edited. Comment below." } } });
    const res = await get(changed);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code?: string }).code).toBe("package.notApproved");
  });

  it("is only for LinkedIn and X, this brand's, and people who can download", async () => {
    expect((await get(await approvedPost("INSTAGRAM_POST", { photoKeys: [key()] }))).status).toBe(404);
    expect((await get(await approvedPost("LINKEDIN_POST", {}, { brandId: otherBrand }))).status).toBe(404);
    who.userId = viewer.id;
    expect((await get(await approvedPost("LINKEDIN_POST"))).status).toBe(403);
  });

  it("allows 20 downloads a person an hour", async () => {
    const id = await approvedPost("X_POST", { caption: "Short. Save it.", hashtags: [] });
    await prisma.rateLimitBucket.deleteMany({ where: { key: `content-package:${staff.id}` } });
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) statuses.push((await get(id)).status);
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
  });
});
