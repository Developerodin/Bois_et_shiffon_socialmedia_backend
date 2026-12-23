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
import { smallKeyOf } from "@/server/storage/blur";
import { listStorySources, resolveSource } from "@/server/stories/sources";
import type { BrandAssetsView } from "@/shared";

/** The small copies' keys in a brand's photo JSON, on a real database: every writer keeps them, no prompt or post reads them. */
let ws: string;
let brand: string;
const params = () => ({ params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
const read = async () => (await (await GET(new Request("http://x"), params())).json()) as BrandAssetsView;
const patch = (body: object) => PATCH(new Request("http://x", { method: "PATCH", body: JSON.stringify(body) }), params());
const stored = () => prisma.brandProfile.findUniqueOrThrow({ where: { brandId: brand } });
const signed = (key: string) => `https://signed.example/${smallKeyOf(key)}`;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-photo-small" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "owner", name: "owner", permissions: ["brand.read", "content.create", "context.edit"] } });
  who.userId = (await prisma.user.create({ data: { email: "o@small.test", name: "O" } })).id;
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: who.userId, roleId: role.id } });
  const product = (n: number, smallKey?: string) => ({ title: `P${n}`, kind: null, url: `https://shop.example/${n}`, imageKey: `${ws}/${brand}/p${n}.jpg`, ...(smallKey ? { smallKey } : {}) });
  await prisma.brandProfile.create({
    data: {
      workspaceId: ws, brandId: brand,
      assets: { collectedAt: "a", logo: null, colors: [{ hex: "#AA5511", from: "site" }], fonts: [], products: [product(1, `${ws}/${brand}/p1-small.webp`), product(2), product(3, "other/brand/p3-small.webp")] as never },
      uploads: [{ key: `${ws}/${brand}/old.jpg`, title: "Old", addedAt: "2026-01-01" }],
    },
  });
});

const upload = async (title: string) => {
  const form = new FormData();
  const photo = await sharp({ create: { width: 1200, height: 900, channels: 3, background: "#888", noise: { type: "gaussian", mean: 128, sigma: 30 } } }).jpeg().toBuffer();
  form.append("file", new File([new Uint8Array(photo)], "a.jpg"));
  form.append("library", "1");
  form.append("title", title);
  const request = new Request("http://x", { method: "POST", body: form });
  request.headers.set("content-length", String(photo.length + 500));
  return POST(request, params());
};

it("two uploads at once both land with their own copies, beside older photos without one", async () => {
  expect((await Promise.all([upload("One"), upload("Two")])).map((r) => r.status)).toEqual([201, 201]);
  const view = await read();
  const byTitle = new Map(view.uploads.map((u) => [u.title, u.image!]));
  expect(byTitle.get("Old")!.smallUrl).toBeUndefined();
  for (const t of ["One", "Two"]) expect(byTitle.get(t)!.smallUrl).toBe(signed(byTitle.get(t)!.key));
  expect(view.assets!.products.map((p) => p.image!.smallUrl)).toEqual([signed(`${ws}/${brand}/p1.jpg`), undefined, undefined]);
});

it("removing a photo and editing colours leave the other photos' copies", async () => {
  expect((await patch({ removeUpload: `${ws}/${brand}/old.jpg` })).status).toBe(200);
  expect((await patch({ colors: ["#112233"] })).status).toBe(200);
  await saveCollected({ workspaceId: ws, brandId: brand }, BrandAssets.parse((await stored()).assets));
  const view = await read();
  expect(view.uploads.map((u) => Boolean(u.image!.smallUrl))).toEqual([true, true]);
  expect(view.assets!.products[0]!.image!.smallUrl).toBe(signed(`${ws}/${brand}/p1.jpg`));
});

it("nothing the agents, reels or stories read names a copy, nor does the activity log, and a story can't take one", async () => {
  expect(JSON.stringify(await stored())).toContain("-small.webp");
  const scope = { workspaceId: ws, brandId: brand, userId: who.userId };
  const given = [await loadBrandContext(ws, brand), await brandKnowledge(ws, brand), await productPhotos(ws, brand), await listStorySources(scope, { productIds: [] }), await prisma.auditEvent.findMany()];
  for (const g of given) expect(JSON.stringify(g)).not.toContain("small");
  const { key } = (await read()).uploads[0]!.image!;
  expect((await resolveSource(scope, { kind: "library", id: key })).mediaKey).toBe(key);
  await expect(resolveSource(scope, { kind: "library", id: smallKeyOf(key) })).rejects.toThrow();
});
