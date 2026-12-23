import sharp from "sharp";
import { beforeAll, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/storage/media", async (orig) => ({ ...(await orig<object>()), putMedia: vi.fn(async () => {}), signedMediaUrl: vi.fn(async (k: string) => `https://signed.example/${k}`) }));

import { GET, PATCH } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/assets/route";
import { POST } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/media/route";
import { loadBrandContext } from "@/server/agents/brand-context";
import { brandKnowledge, productPhotos } from "@/server/content/knowledge";
import { prisma } from "@/server/db/prisma";
import { BrandAssets, saveCollected } from "@/server/research/brand-assets";
import { listStorySources } from "@/server/stories/sources";
import type { BrandAssetsView } from "@/shared";

/** The tiny previews in a brand's photo JSON, on a real database: every writer keeps them, no prompt reads them. */
const GOOD = "data:image/webp;base64,UklGRg==";
let ws: string;
let brand: string;
const params = () => ({ params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
const read = async () => (await (await GET(new Request("http://x"), params())).json()) as BrandAssetsView;
const patch = (body: object) => PATCH(new Request("http://x", { method: "PATCH", body: JSON.stringify(body) }), params());
const stored = () => prisma.brandProfile.findUniqueOrThrow({ where: { brandId: brand } });

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-photo-blur" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "content.create", "context.edit"] } });
  who.userId = (await prisma.user.create({ data: { email: "o@blur.test", name: "O" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: who.userId, roleId: role.id } });
  const product = (n: number, blur?: unknown) => ({ title: `P${n}`, kind: null, url: `https://shop.example/${n}`, imageKey: `${ws}/${brand}/p${n}.jpg`, ...(blur === undefined ? {} : { blur }) });
  await prisma.brandProfile.create({
    data: {
      workspaceId: ws, brandId: brand,
      assets: { collectedAt: "a", logo: null, colors: [{ hex: "#AA5511", from: "site" }], fonts: [], products: [product(1, GOOD), product(2), product(3, "https://evil.example/x")] as never },
      uploads: [{ key: `${ws}/${brand}/old.jpg`, title: "Old", addedAt: "2026-01-01" }],
    },
  });
});

const upload = async (title: string) => {
  const form = new FormData();
  form.append("file", new File([new Uint8Array(await sharp({ create: { width: 300, height: 200, channels: 3, background: "#c84" } }).jpeg().toBuffer())], "a.jpg"));
  form.append("library", "1");
  form.append("title", title);
  const request = new Request("http://x", { method: "POST", body: form });
  request.headers.set("content-length", "5000");
  return POST(request, params());
};

it("two uploads at once both land with their previews, beside an older photo without one", async () => {
  expect((await Promise.all([upload("One"), upload("Two")])).map((r) => r.status)).toEqual([201, 201]);
  const view = await read();
  expect(view.uploads.map((u) => [u.title, u.image!.blur?.slice(0, 23)]).sort()).toEqual([["Old", undefined], ["One", "data:image/webp;base64,"], ["Two", "data:image/webp;base64,"]]);
  expect(view.assets!.products.map((p) => p.image!.blur)).toEqual([GOOD, undefined, undefined]);
});

it("removing a photo and editing colours leave the other photos' previews", async () => {
  expect((await patch({ removeUpload: `${ws}/${brand}/old.jpg` })).status).toBe(200);
  expect((await patch({ colors: ["#112233"] })).status).toBe(200);
  const view = await read();
  expect(view.uploads.map((u) => Boolean(u.image!.blur))).toEqual([true, true]);
  expect(view.assets!.products[0]!.image!.blur).toBe(GOOD);
  // Research writing again keeps the person's colours and the previews it was given.
  await saveCollected({ workspaceId: ws, brandId: brand }, BrandAssets.parse((await stored()).assets));
  const after = BrandAssets.parse((await stored()).assets);
  expect([after.colors[0]!.hex, after.products[0]!.blur]).toEqual(["#112233", GOOD]);
});

it("nothing the agents, reels or stories read holds a preview, nor does the activity log", async () => {
  expect(JSON.stringify(await stored())).toContain("data:image");
  const scope = { workspaceId: ws, brandId: brand, userId: who.userId };
  const given = [await loadBrandContext(ws, brand), await brandKnowledge(ws, brand), await productPhotos(ws, brand), await listStorySources(scope, { productIds: [] }), await prisma.auditEvent.findMany()];
  for (const g of given) expect(JSON.stringify(g)).not.toContain("data:image");
});
