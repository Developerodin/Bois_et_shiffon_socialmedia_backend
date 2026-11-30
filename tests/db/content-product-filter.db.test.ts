import { beforeAll, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));

import { prisma } from "@/server/db/prisma";
import { GET as list } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";

/** GET content?product=: the calendar's product filter through the real brand guard, and the product labels on each post. */
let ws: string;
let brand: string;
const ids: Record<string, string> = {};
const DAY = 86_400_000;

type Answer = { items: { id: string; products?: { id: string; name: string }[] }[]; filterProducts?: { id: string; name: string; imageUrl: string | null; sku: string | null }[] };

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-product-filter" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  const other = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b2", displayName: "B2" } })).id;
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "viewer", name: "viewer", permissions: ["brand.read"] } });
  const u = await prisma.user.create({ data: { email: "viewer@product-filter.test", name: "viewer" } });
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId: role.id } });
  who.userId = u.id;

  const product = (data: { brandId?: string; source: "WEBSITE" | "MANUAL"; externalId?: string; title: string; url?: string; archivedAt?: Date; imageUrl?: string; sku?: string }) =>
    prisma.product.create({ data: { workspaceId: ws, brandId: data.brandId ?? brand, ...data } }).then((p) => p.id);
  // Two variants of one product page (one group), a manual product, an archived one, another brand's.
  ids.oak1 = await product({ source: "WEBSITE", externalId: "1", title: "Oak chair — Natural", url: "https://shop.test/products/oak-chair?variant=1", imageUrl: "https://cdn.test/oak.jpg", sku: "OAK-N" });
  ids.oak2 = await product({ source: "WEBSITE", externalId: "2", title: "Oak chair — Black", url: "https://shop.test/products/oak-chair?variant=2" });
  ids.oakTable = await product({ source: "WEBSITE", externalId: "3", title: "Oak chair table", url: "https://shop.test/products/oak-chair-table" });
  ids.lamp = await product({ source: "MANUAL", title: "Linen lamp" });
  ids.old = await product({ source: "MANUAL", title: "Old vase", archivedAt: new Date() });
  ids.foreign = await product({ brandId: other, source: "MANUAL", title: "Their sofa" });

  const post = (title: string, productIds: string[], extra: { status?: "APPROVED" | "CANCELLED" | "PUBLISHED"; scheduledFor?: Date; brandId?: string } = {}) =>
    prisma.contentItem
      .create({ data: { workspaceId: ws, brandId: extra.brandId ?? brand, title, channel: "INSTAGRAM_POST", status: extra.status ?? "APPROVED", scheduledFor: extra.scheduledFor ?? new Date(Date.now() + 2 * DAY), productIds } })
      .then((p) => p.id);
  ids.pBlack = await post("Black oak", [ids.oak2]); // stores the sibling variant
  ids.pLamp = await post("Lamp", [ids.lamp, "gone-id", ids.foreign]);
  ids.pTable = await post("Table", [ids.oakTable]);
  ids.pNone = await post("Brand story", []);
  ids.pOld = await post("Vase", [ids.old]);
  ids.pCancelled = await post("Cancelled oak", [ids.oak1], { status: "CANCELLED" });
  // Published 50 days ago and not changed since: outside the window, inside a ?from&to range.
  ids.pPast = await post("Past oak", [ids.oak1], { status: "PUBLISHED", scheduledFor: new Date(Date.now() - 50 * DAY) });
  await prisma.contentItem.update({ where: { id: ids.pPast }, data: { updatedAt: new Date(Date.now() - 50 * DAY) } });
  await prisma.contentItem.create({ data: { workspaceId: ws, brandId: other, title: "Their oak", channel: "INSTAGRAM_POST", status: "APPROVED", productIds: [ids.oak1] } });
});

const get = async (query = "") => {
  const res = await list(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content${query}`), { params: Promise.resolve({ workspaceId: ws, brandId: brand }) });
  return { status: res.status, body: (await res.json()) as Answer };
};
const titles = (a: Answer) => a.items.map((i) => i.id).map((id) => Object.entries(ids).find(([, v]) => v === id)?.[0]).sort();

describe("GET content?product=", () => {
  it("a picked variant finds posts that store any variant of its product page, not a page whose handle only starts the same", async () => {
    const { status, body } = await get(`?product=${ids.oak1}`);
    expect(status).toBe(200);
    expect(titles(body)).toEqual(["pBlack"]);
    expect(body.filterProducts).toEqual([{ id: ids.oak1, name: "Oak chair", imageUrl: "https://cdn.test/oak.jpg", sku: "OAK-N" }]);
  });

  it("several products: posts with any of them; an archived product still finds its posts", async () => {
    expect(titles((await get(`?product=${ids.lamp},${ids.old}`)).body)).toEqual(["pLamp", "pOld"]);
  });

  it("another brand's or an unknown id is dropped; none left gives no posts, never the whole calendar", async () => {
    const foreign = await get(`?product=${ids.foreign}`);
    expect(foreign.status).toBe(200);
    expect(foreign.body).toEqual({ items: [], filterProducts: [] });
    expect((await get("?product=nope")).body.items).toEqual([]);
    const mixed = await get(`?product=${ids.lamp},${ids.foreign}`);
    expect(titles(mixed.body)).toEqual(["pLamp"]);
    expect(mixed.body.filterProducts?.map((p) => p.id)).toEqual([ids.lamp]);
  });

  it("refuses ids that aren't id-shaped and too many ids", async () => {
    expect((await get("?product=a%20b")).status).toBe(400);
    expect((await get(`?product=${Array.from({ length: 11 }, (_, i) => `p${i}`).join(",")}`)).status).toBe(400);
  });

  it("filters a ?from&to range too; ?id= ignores it", async () => {
    const from = new Date(Date.now() - 55 * DAY).toISOString(), to = new Date(Date.now() - 1 * DAY).toISOString();
    expect(titles((await get(`?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&product=${ids.oak2}`)).body)).toEqual(["pPast"]);
    expect(titles((await get(`?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&product=${ids.lamp}`)).body)).toEqual([]);
    expect(titles((await get(`?id=${ids.pNone}&product=${ids.lamp}`)).body)).toEqual(["pNone"]);
  });

  it("without the filter nothing changes, and each post names its products (the brand's own, once each)", async () => {
    const { body } = await get();
    expect(titles(body)).toEqual(["pBlack", "pLamp", "pNone", "pOld", "pTable"]);
    expect(body.filterProducts).toBeUndefined();
    const of = (k: string) => body.items.find((i) => i.id === ids[k])?.products;
    expect(of("pBlack")).toEqual([{ id: ids.oak2, name: "Oak chair" }]);
    expect(of("pLamp")).toEqual([{ id: ids.lamp, name: "Linen lamp" }]);
    expect(of("pOld")).toEqual([{ id: ids.old, name: "Old vase" }]);
    expect(of("pNone")).toEqual([]);
  });
});
