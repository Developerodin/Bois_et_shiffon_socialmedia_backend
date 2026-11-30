import type { Prisma, PrismaClient } from "@prisma/client";
import { groupKey, handleOf, productName } from "@/shared";

/**
 * The calendar's product filter (GET content?product=a,b) and the product names on its posts. Product ids are read in the
 * workspace + brand only: anything else is dropped, never trusted.
 */

type Scope = { workspaceId: string; brandId: string };
type Db = Pick<PrismaClient, "product"> | Prisma.TransactionClient;

/** The most products one filter takes. */
export const MAX_FILTER_PRODUCTS = 10;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** ?product= → the ids (trimmed, repeats dropped, in order), null for none, or "invalid" (not id-shaped, or too many). */
export function parseProductParam(raw: string | null): string[] | null | "invalid" {
  const ids = [...new Set((raw ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
  if (!ids.length) return null;
  return ids.length > MAX_FILTER_PRODUCTS || !ids.every((id) => ID.test(id)) ? "invalid" : ids;
}

export type FilterProduct = { id: string; name: string; imageUrl: string | null; sku: string | null };

/**
 * The picked ids that are the brand's products (archived ones too: a post may name one), as `chosen`, and the ids a
 * post may store for them (`ids`): each picked product's whole variant group (groupKey: the same source and
 * /products/<handle>), since a post stores its group's representative, not always the row the person picked.
 * Two reads: the picked rows, then the rows sharing their product pages (matched by link, then by groupKey, so
 * /products/oak never takes /products/oak-chair).
 * ponytail: the link match is a LIKE over the brand's products (its [workspaceId, brandId] index, then a filter); fine
 * for a few thousand rows. A stored handle column with an index is the upgrade.
 */
export async function productFilter(db: Db, scope: Scope, picked: string[]): Promise<{ ids: string[]; chosen: FilterProduct[] }> {
  const where = { workspaceId: scope.workspaceId, brandId: scope.brandId };
  const rows = await db.product.findMany({ where: { ...where, id: { in: picked } }, select: { id: true, title: true, imageUrl: true, sku: true, source: true, url: true } });
  const keys = new Set(rows.map(groupKey));
  const pages = rows.flatMap((r) => (r.source === "MANUAL" || !handleOf(r.url) ? [] : [{ source: r.source, url: { contains: `/products/${handleOf(r.url)}` } }]));
  const siblings = pages.length ? await db.product.findMany({ where: { ...where, OR: pages }, select: { id: true, source: true, url: true }, take: 500 }) : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  return {
    ids: [...new Set([...rows.map((r) => r.id), ...siblings.filter((s) => keys.has(groupKey(s))).map((s) => s.id)])],
    chosen: picked.flatMap((id) => {
      const r = byId.get(id);
      return r ? [{ id: r.id, name: productName(r.title), imageUrl: r.imageUrl, sku: r.sku }] : [];
    }),
  };
}

/** id → name for the brand's products among `ids` (one read; none for no ids). Ids of other brands or deleted rows have none. */
export async function productNames(db: Db, scope: Scope, ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const rows = await db.product.findMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, id: { in: unique } }, select: { id: true, title: true } });
  return new Map(rows.map((r) => [r.id, productName(r.title)]));
}

/** A post's products as its card names them: the ones with a name, each name once. */
export function namedProducts(productIds: readonly string[], names: ReadonlyMap<string, string>): { id: string; name: string }[] {
  const seen = new Set<string>();
  return productIds.flatMap((id) => {
    const name = names.get(id);
    if (!name || seen.has(name)) return [];
    seen.add(name);
    return [{ id, name }];
  });
}
