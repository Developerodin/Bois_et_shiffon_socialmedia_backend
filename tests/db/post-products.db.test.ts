import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: vi.fn(async () => who.userId) }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn(), kickIfDue: vi.fn(async () => {}) }));
vi.mock("@/server/agents/engine", async (orig) => ({ ...(await orig<object>()), startAgentRun: vi.fn(async () => ({ id: "run" })) }));

import type { ContentStatus } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { startAgentRun } from "@/server/agents/engine";
import { POST as act, GET as view } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/[contentId]/route";
import { currentApproval, packageHash } from "@/server/services/publishing";

/**
 * One source of truth for a post's products (PR-5): an edit may change the version's productIds, checked against this
 * brand's live catalogue and capped at 10; the item's own list follows in the same transaction; the release state names
 * the products in every status; and the backfill migration copies the latest version's list onto the item, re-runnably.
 */
let ws: string;
let brand: string;
let otherBrand: string;
const users: Record<string, string> = {};
const ids: Record<string, string> = {};

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-post-products" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  otherBrand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "o", displayName: "O" } })).id;
  const role = await prisma.role.create({ data: { workspaceId: ws, slug: "editor", name: "editor", permissions: ["brand.read", "content.create", "content.approve"] } });
  const u = await prisma.user.create({ data: { email: "editor@post-products.test", name: "Editor" } });
  await prisma.workspaceMember.create({ data: { workspaceId: ws, userId: u.id, roleId: role.id } });
  users.editor = u.id;
  const product = (data: { source: "MANUAL" | "WEBSITE"; title: string; externalId?: string; url?: string; brandId?: string; archivedAt?: Date; sku?: string; price?: string; currency?: string; inStock?: boolean; imageUrl?: string }) =>
    prisma.product.create({ data: { workspaceId: ws, brandId: data.brandId ?? brand, ...data } }).then((p) => p.id);
  ids.oak = await product({ source: "MANUAL", title: "Oak chair", sku: "OAK", price: "120.00", currency: "EUR", inStock: true, imageUrl: "https://cdn.test/oak.jpg", url: "https://shop.test/oak" });
  ids.elm = await product({ source: "MANUAL", title: "Elm table" });
  ids.ash = await product({ source: "MANUAL", title: "Ash stool" });
  ids.gone = await product({ source: "MANUAL", title: "Old bench", archivedAt: new Date() });
  ids.foreign = await product({ source: "MANUAL", title: "Their chair", brandId: otherBrand });
  // An archived variant with a live sibling of the same page: storedProductIds maps it to the live one.
  ids.walnutOld = await product({ source: "WEBSITE", externalId: "w1", title: "Walnut chair — Old", url: "https://shop.test/products/walnut-chair?variant=1", archivedAt: new Date() });
  ids.walnut = await product({ source: "WEBSITE", externalId: "w2", title: "Walnut chair — New", url: "https://shop.test/products/walnut-chair?variant=2" });
  for (let i = 0; i < 11; i++) ids[`p${i}`] = await product({ source: "MANUAL", title: `Product ${i}` });
});
beforeEach(() => {
  vi.mocked(startAgentRun).mockClear();
});

const as = (slug: string) => (who.userId = users[slug]!);
const params = (id: string) => ({ params: Promise.resolve({ workspaceId: ws, brandId: brand, contentId: id }) });
const base = { hook: "", caption: "Oak.", hashtags: [], slides: [], script: [], pinTitle: "", altText: "" };
async function edit(id: string, version: number, body: object) {
  const res = await act(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content/${id}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "edit", version, body: { ...base, ...body } }),
  }), params(id));
  return { status: res.status, body: (await res.json()) as { code?: string; title?: string; products?: { id: string; name: string; sku: string | null; price: string | null; currency: string | null; inStock: boolean | null; imageUrl: string | null; url: string | null; state: string }[] } };
}
async function state(id: string) {
  const res = await view(new Request(`http://x/api/v1/workspaces/${ws}/brands/${brand}/content/${id}`), params(id));
  return (await res.json()) as { products: { id: string; name: string; gone: boolean; stockQuantity: number | null; sku: string | null; price: string | null; currency: string | null; inStock: boolean | null; imageUrl: string | null; url: string | null; state: string }[] };
}

/** A post with v1 linking `productIds`, a passing check and, when `approved`, an approval of v1. */
async function post(productIds: string[], opts: { status?: ContentStatus; approved?: boolean; needsConfirmation?: unknown } = {}) {
  const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST", channel: "FACEBOOK_POST", status: opts.status ?? "AWAITING_APPROVAL", productIds } });
  const version = await prisma.contentVersion.create({
    data: { contentItemId: item.id, version: 1, createdBy: "agent", body: { ...base, photoKeys: [], productIds, ...(opts.needsConfirmation ? { needsConfirmation: opts.needsConfirmation } : {}) } },
  });
  await prisma.qualityCheck.create({ data: { contentVersionId: version.id, overall: "PASS", results: [] } });
  if (opts.approved) {
    await prisma.approvalDecision.create({ data: { workspaceId: ws, brandId: brand, contentItemId: item.id, contentVersionId: version.id, verdict: "APPROVED", userId: users.editor!, packageHash: packageHash(item, version) } });
  }
  return item.id;
}
const latestBody = async (id: string) =>
  (await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id }, orderBy: { version: "desc" } })).body as { productIds?: string[]; needsConfirmation?: unknown; caption: string };
const itemOf = (id: string) => prisma.contentItem.findUniqueOrThrow({ where: { id }, select: { productIds: true, status: true } });
const versions = (id: string) => prisma.contentVersion.count({ where: { contentItemId: id } });

describe("edit changes the post's products", () => {
  it("a changed list makes a new version, moves the item's list, drops the approval and queues Quality; the claims to confirm stay", async () => {
    as("editor");
    const id = await post([ids.oak!], { status: "APPROVED", approved: true, needsConfirmation: ["Made in France"] });
    const res = await edit(id, 1, { productIds: [ids.oak!, ids.elm!] });
    expect(res.status).toBe(200);
    expect((await latestBody(id)).productIds).toEqual([ids.oak, ids.elm]);
    // Only the products changed, not the text: the Creator's claims to confirm are still the person's to settle.
    expect((await latestBody(id)).needsConfirmation).toEqual(["Made in France"]);
    expect(await itemOf(id)).toEqual({ productIds: [ids.oak, ids.elm], status: "DRAFT_REVIEW" });
    const item = await prisma.contentItem.findUniqueOrThrow({ where: { id } });
    const latest = await prisma.contentVersion.findFirstOrThrow({ where: { contentItemId: id }, orderBy: { version: "desc" } });
    expect(await currentApproval(id, latest, item.channel)).toBeNull();
    expect(startAgentRun).toHaveBeenCalledWith(expect.objectContaining({ agentKey: "quality", input: { itemId: id, version: 2 } }));
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { entityId: id, action: "content.edit" } });
    expect(audit.metadata).toMatchObject({ version: 2, products: { from: [ids.oak], to: [ids.oak, ids.elm] } });
  });

  it("removing every product is a change too", async () => {
    as("editor");
    const id = await post([ids.oak!]);
    expect((await edit(id, 1, { productIds: [] })).status).toBe(200);
    expect(await itemOf(id)).toEqual({ productIds: [], status: "DRAFT_REVIEW" });
  });

  it("refuses an unknown, another brand's or an archived id with no live successor, and saves nothing", async () => {
    as("editor");
    for (const bad of ["no-such-product", ids.foreign!, ids.gone!]) {
      const id = await post([ids.oak!]);
      const res = await edit(id, 1, { productIds: [ids.oak!, bad] });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("product.unknown");
      expect(await versions(id)).toBe(1);
      expect((await itemOf(id)).productIds).toEqual([ids.oak]);
    }
  });

  it("an added archived variant with a live sibling is stored as the live one", async () => {
    as("editor");
    const id = await post([]);
    expect((await edit(id, 1, { productIds: [ids.walnutOld!] })).status).toBe(200);
    expect((await latestBody(id)).productIds).toEqual([ids.walnut]);
  });

  it("an unchanged list (the phone sends the whole body back) passes with an archived id kept, and isn't checked again", async () => {
    as("editor");
    const id = await post([ids.oak!, ids.gone!]);
    const res = await edit(id, 1, { caption: "Oak, again.", productIds: [ids.gone!, ids.oak!] });
    expect(res.status).toBe(200);
    expect((await latestBody(id)).productIds).toEqual([ids.oak, ids.gone]);
    // A kept archived id doesn't block adding another product either.
    expect((await edit(id, 2, { caption: "Oak, again.", productIds: [ids.oak!, ids.gone!, ids.elm!] })).status).toBe(200);
    expect((await itemOf(id)).productIds).toEqual([ids.oak, ids.gone, ids.elm]);
  });

  it("the same list and text is still Nothing changed; a products-only change is not", async () => {
    as("editor");
    const id = await post([ids.oak!]);
    expect((await edit(id, 1, { productIds: [ids.oak!] })).status).toBe(400);
    expect((await edit(id, 1, { productIds: [ids.ash!] })).status).toBe(200);
  });

  it("caps a changed list at 10; a legacy list over 10 sent back unchanged still saves", async () => {
    as("editor");
    const eleven = Array.from({ length: 11 }, (_, i) => ids[`p${i}`]!);
    const id = await post([]);
    const res = await edit(id, 1, { productIds: eleven });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("product.tooMany");
    expect((await edit(id, 1, { productIds: eleven.slice(0, 10) })).status).toBe(200);
    const legacy = await post(eleven);
    expect((await edit(legacy, 1, { caption: "New text.", productIds: eleven })).status).toBe(200);
    expect((await latestBody(legacy)).productIds).toHaveLength(11);
  });

  it("a list that maps back to the one it had is Nothing changed: a variant of a linked product, a legacy duplicate list sent deduped", async () => {
    as("editor");
    // The live walnut is linked; sending its archived sibling as well maps back to the same list.
    const variant = await post([ids.walnut!], { status: "APPROVED", approved: true });
    expect((await edit(variant, 1, { productIds: [ids.walnut!, ids.walnutOld!] })).status).toBe(400);
    expect(await versions(variant)).toBe(1);
    expect((await itemOf(variant)).status).toBe("APPROVED");
    const legacy = await post([ids.oak!, ids.oak!, ids.elm!], { status: "APPROVED", approved: true });
    expect((await edit(legacy, 1, { productIds: [ids.elm!, ids.oak!] })).status).toBe(400);
    expect(await versions(legacy)).toBe(1);
  });

  it("leaving productIds out keeps the version's list", async () => {
    as("editor");
    const id = await post([ids.oak!]);
    expect((await edit(id, 1, { caption: "Only the text." })).status).toBe(200);
    expect((await latestBody(id)).productIds).toEqual([ids.oak]);
    expect((await itemOf(id)).productIds).toEqual([ids.oak]);
  });
});

describe("the release state names the products", () => {
  it("in every status, with the catalogue's facts, and a gone one by its archived name", async () => {
    for (const status of ["DRAFT_REVIEW", "AWAITING_APPROVAL", "PUBLISHED"] as const) {
      const id = await post([ids.oak!, ids.gone!], { status });
      const { products } = await state(id);
      // The review drawer's product cards' shape (releaseState): gone and stockQuantity, gone ones kept, not dropped.
      expect(products).toEqual([
        { id: ids.oak, name: "Oak chair", gone: false, sku: "OAK", url: "https://shop.test/oak", imageUrl: "https://cdn.test/oak.jpg", price: "120", currency: "EUR", inStock: true, stockQuantity: null, state: expect.any(String) },
        { id: ids.gone, name: "Old bench", gone: true, sku: null, url: null, imageUrl: null, price: null, currency: null, inStock: null, stockQuantity: null, state: "gone" },
      ]);
    }
  });

  it("a planned post with no draft yet shows its planned products", async () => {
    const item = await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST planned", channel: "FACEBOOK_POST", status: "PLANNED", productIds: [ids.elm!] } });
    expect((await state(item.id)).products.map((p) => p.name)).toEqual(["Elm table"]);
  });

  it("names at most 10 (a legacy list over 10 shows its first 10)", async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => ids[`p${i}`]!);
    const id = await post(eleven, { status: "DRAFT_REVIEW" });
    expect((await state(id)).products.map((p) => p.id)).toEqual(eleven.slice(0, 10));
  });
});

describe("backfill: the item's list from its latest version", () => {
  const sql = () => {
    const dir = join(__dirname, "../../prisma/migrations");
    return readFileSync(join(dir, readdirSync(dir).find((d) => d.endsWith("_content_item_product_ids_backfill"))!, "migration.sql"), "utf8");
  };

  it("copies the latest version's productIds, leaves bodies without a list or with an empty one alone, and is re-runnable", async () => {
    const drifted = await post([ids.oak!]);
    await prisma.contentVersion.create({ data: { contentItemId: drifted, version: 2, createdBy: "agent", body: { ...base, productIds: [ids.elm!, ids.ash!] } } });
    const noList = (await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "TEST studio", channel: "INSTAGRAM_REEL", status: "DRAFT_REVIEW", productIds: [ids.oak!] } })).id;
    await prisma.contentVersion.create({ data: { contentItemId: noList, version: 1, createdBy: "agent", body: { ...base, scenes: [] } } });
    const emptied = await post([]);
    await prisma.contentItem.update({ where: { id: emptied }, data: { productIds: [ids.oak!] } });

    // eslint-disable-next-line no-restricted-syntax -- the migration file itself, run as deploy runs it; no values in it
    await prisma.$executeRawUnsafe(sql());
    expect((await itemOf(drifted)).productIds).toEqual([ids.elm, ids.ash]);
    expect((await itemOf(noList)).productIds).toEqual([ids.oak]);
    // An empty latest list (a switch that found nothing in stock) leaves the item's planned products.
    expect((await itemOf(emptied)).productIds).toEqual([ids.oak]);
    const before = await prisma.contentItem.findMany({ where: { workspaceId: ws }, select: { id: true, productIds: true, updatedAt: true }, orderBy: { id: "asc" } });
    // eslint-disable-next-line no-restricted-syntax -- the migration file itself, run as deploy runs it; no values in it
    await prisma.$executeRawUnsafe(sql());
    expect(await prisma.contentItem.findMany({ where: { workspaceId: ws }, select: { id: true, productIds: true, updatedAt: true }, orderBy: { id: "asc" } })).toEqual(before);
  });
});
