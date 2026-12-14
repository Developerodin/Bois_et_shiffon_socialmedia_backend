import type { Prisma, PrismaClient } from "@prisma/client";
import { sameLink, siteLink, variantNumericId } from "@/server/catalog/sync";
import {
  REMOVED_PRODUCT_NAME, byExternalId, groupKey, handleOf, productName, stockState, type LinkedProduct, type ProductRow,
} from "@/server/content/product-checks";

type Scope = { workspaceId: string; brandId: string };
type Db = Pick<PrismaClient, "product"> | Prisma.TransactionClient;

/** The live row of the other synced source holding the same Shopify variant (WEBSITE "123" ↔ SHOPIFY gid). */
function otherSourceId(row: ProductRow) {
  if (!row.externalId) return null;
  if (row.source === "SHOPIFY") {
    const n = variantNumericId(row.externalId);
    return n ? { source: "WEBSITE" as const, externalId: n } : null;
  }
  return row.source === "WEBSITE" ? { source: "SHOPIFY" as const, externalId: `gid://shopify/ProductVariant/${row.externalId}` } : null;
}

/**
 * The automatic sources that read the same products as `source` under other keys: SITE rows (product pages) and the
 * WEBSITE/SHOPIFY rows (feed, store) share no externalId, so a link crosses between them by product link, then SKU.
 * SITE also to SITE: a page that changes a product's key (a SKU added) archives the old row and makes a new one.
 */
const acrossSite = (source: string): ("WEBSITE" | "SHOPIFY" | "SITE")[] =>
  source === "SITE" ? ["SHOPIFY", "WEBSITE", "SITE"] : source === "SHOPIFY" || source === "WEBSITE" ? ["SITE"] : [];
/** Rows read here carry their SKU (only `description` is left out); ProductRow doesn't name it. */
const skuOf = (row: ProductRow) => (row as ProductRow & { sku?: string | null }).sku ?? null;
/** The stored spellings of one link ("…/chair", "…/chair/", as written): the query matches them exactly. */
const linkForms = (url: string) => {
  const same = sameLink(url);
  const hosts = [same, same.replace(/^(https?:\/\/)www\./i, "$1"), same.replace(/^(https?:\/\/)(?!www\.)/i, "$1www.")];
  return [...new Set([url, ...hosts.flatMap((h) => [h, ...(h.includes("?") ? [] : [`${h}/`])])])];
};
/**
 * The live catalogue rows whose page is one of `urls` (each looked up in its stored spellings, `linkForms`): what
 * Quality's product link row compares a post's links with. One read; none when there are no links.
 */
export async function productsAtLinks(db: Db, scope: Scope, urls: string[]) {
  const forms = [...new Set(urls.flatMap(linkForms))];
  if (!forms.length) return [];
  const rows = await db.product.findMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, archivedAt: null, url: { in: forms } }, select: { id: true, url: true, title: true } });
  return rows.map((r) => ({ id: r.id, url: r.url!, name: productName(r.title) }));
}

/** Where an archived row's product may live on now, across the SITE switch (`acrossSite`). */
function acrossWhere(row: ProductRow): Prisma.ProductWhereInput[] {
  const sku = skuOf(row);
  const across = acrossSite(row.source);
  if (!across.length) return [];
  return [
    ...(row.url ? [{ source: { in: across }, url: { in: linkForms(row.url) } }] : []),
    ...(sku ? [{ source: { in: across }, sku }] : []),
  ];
}

/**
 * linkedProducts(db, scope, ids) → one LinkedProduct per distinct id, in order: the live row the link reads (null =
 * gone), its variant group (live rows), its name and its stockState. The only way content code reads products.
 * Ids outside the workspace + brand are gone. An archived id maps to the other synced source's live row of the
 * same variant, else (across the SITE switch) to the first live row with the same link, then the same SKU, else to
 * the first live row (by externalId) of its own source with the same /products/<handle>.
 * A gone link is named from its archived row, or "a removed product" when the row was deleted.
 * Queries: the ids, then the live rows they map to and their groups (a third only when a store switch lands on
 * a handle the first two didn't ask for). `db` may be a transaction.
 */
export async function linkedProducts(db: Db, scope: Scope, ids: string[], now = new Date()): Promise<LinkedProduct[]> {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  const where = { workspaceId: scope.workspaceId, brandId: scope.brandId };
  const own = new Map((await db.product.findMany({ where: { ...where, id: { in: unique } }, omit: { description: true } })).map((r) => [r.id, r]));

  const live: ProductRow[] = [];
  const fetchLive = async (handles: string[], others: Prisma.ProductWhereInput[]) => {
    const or = [...handles.map((h) => ({ url: { contains: `/products/${h}`, mode: "insensitive" as const } })), ...others];
    if (or.length) live.push(...(await db.product.findMany({ where: { ...where, archivedAt: null, OR: or }, omit: { description: true } })));
  };
  const handles = (rows: ProductRow[]) => [...new Set(rows.flatMap((r) => (r.source === "MANUAL" ? [] : handleOf(r.url) ?? [])))];
  const rows = [...own.values()];
  await fetchLive(handles(rows), rows.flatMap((r) => (r.archivedAt ? [...[otherSourceId(r) ?? []].flat(), ...acrossWhere(r)] : [])));

  const resolve = (row: ProductRow): ProductRow | null => {
    if (!row.archivedAt) return row;
    const other = otherSourceId(row);
    const switched = other && live.find((r) => r.source === other.source && r.externalId === other.externalId);
    if (switched) return switched;
    const across = acrossSite(row.source);
    if (across.length) {
      const candidates = live.filter((r) => across.some((s) => s === r.source)).sort(byExternalId);
      const link = row.url && siteLink(row.url);
      const sku = skuOf(row);
      const moved = (link && candidates.find((r) => r.url && siteLink(r.url) === link)) || (sku && candidates.find((r) => skuOf(r) === sku));
      if (moved) return moved;
    }
    const key = groupKey(row);
    return key.startsWith("id:") ? null : live.filter((r) => groupKey(r) === key).sort(byExternalId)[0] ?? null;
  };
  const resolved = new Map(rows.map((r) => [r.id, resolve(r)]));
  const asked = new Set(handles(rows));
  const missing = handles([...resolved.values()].flatMap((r) => r ?? [])).filter((h) => !asked.has(h));
  await fetchLive(missing, []);

  // The live rows by group, built once: a per-id filter over every live row was O(ids × rows), which the campaign
  // panel's 200 products (server/services/ads-products.ts) on a 5,000-row catalogue made slow.
  const byGroup = new Map<string, ProductRow[]>();
  for (const r of live) {
    const k = groupKey(r);
    const list = byGroup.get(k);
    if (list) list.push(r);
    else byGroup.set(k, [r]);
  }
  return unique.map((id) => {
    const mine = own.get(id);
    const row = mine ? resolved.get(id) ?? null : null;
    const key = row && groupKey(row);
    const group = !row ? [] : key!.startsWith("id:") ? [row] : [...new Map([row, ...(byGroup.get(key!) ?? [])].map((r) => [r.id, r])).values()];
    return { id, row, group, name: row ? productName(row.title) : mine ? productName(mine.title) : REMOVED_PRODUCT_NAME, state: stockState(group, now) };
  });
}

/**
 * The id a post stores for a linked product: its variant group's first row (by externalId), as the campaign picker
 * stores it, so two variants of one product picked from the paged list are one product. null: no live row.
 */
export const representativeId = (l: LinkedProduct): string | null => (l.row ? ([...l.group].sort(byExternalId)[0] ?? l.row).id : null);

/**
 * Products as a client sent them, each mapped to the id posts store (representativeId; an archived id with a live
 * successor stores the successor) and deduped, in order. null when one has no live row in this workspace + brand: a
 * stale list or a forged request, which callers refuse rather than drop. `db` may be the caller's transaction.
 */
export async function storedProductIds(db: Db, scope: Scope, ids: string[]): Promise<string[] | null> {
  const stored = (await linkedProducts(db, scope, ids)).map(representativeId);
  return stored.some((s) => !s) ? null : [...new Set(stored as string[])];
}
