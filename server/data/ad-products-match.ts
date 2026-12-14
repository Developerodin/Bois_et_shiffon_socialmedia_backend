import { prisma } from "@/server/db/prisma";
import { byExternalId, groupKey } from "@/shared";
import { productPage } from "./google-ads";

/**
 * Matches the products a campaign advertised (AdCampaignProduct keys) to the brand's live catalogue, once a day in the
 * Google Ads products step (google-ads-products.ts). Never guesses: an unknown format, an ambiguous SKU or a foreign
 * host stays unmatched (productId null).
 *
 * - The read (productCandidates): one tagged $queryRaw scoped by the source row's workspace and brand, live rows only.
 *   Every key list is bound as one array parameter; the only pattern is a constant ('%/products/%'), a prefilter for
 *   the page rule. No $queryRawUnsafe, no Prisma.raw from keys, no LIKE with a key.
 * - The rules (matchProducts, pure): see below. One handle definition for both sides (productPage).
 * Documented gaps: Shopify products without onlineStoreUrl have no URL (they still match by variant id); country
 * domains (Markets) other than the catalogue's host stay unmatched.
 * Ceiling: the page prefilter reads every live product page row of the brand (MAX_ROWS 5,000 per automatic source,
 * plus IMPORT and MANUAL rows): about 15k narrow rows once a day per account with link campaigns.
 */

export type MatchKey = { source: "SHOPPING" | "URL"; itemKey: string };
export type CandidateRow = { id: string; source: "WEBSITE" | "SHOPIFY" | "MANUAL" | "IMPORT" | "SITE"; externalId: string | null; sku: string | null; url: string | null };
type Scope = { workspaceId: string; brandId: string };

const CHANNEL_ID = /^shopify_[a-z0-9]{2,}_(\d+)_(\d+)$/;
const BARE_DIGITS = /^\d{6,}$/;
/** Candidates are taken from the automatic sources first; IMPORT only when none matches, then MANUAL. */
const TIERS: CandidateRow["source"][][] = [["SHOPIFY", "WEBSITE", "SITE"], ["IMPORT"], ["MANUAL"]];
const gid = (v: string) => `gid://shopify/ProductVariant/${v}`;
/** The variant id a SHOPPING key may name: a Shopify channel id's last group, or the key itself when bare digits. */
const variantOf = (key: string) => CHANNEL_ID.exec(key)?.[2] ?? (BARE_DIGITS.test(key) ? key : null);
export const matchKeyOf = (k: MatchKey) => `${k.source}\u0000${k.itemKey}`;

/** What the one read binds: variant ids in both spellings, SKUs (lowercased; bare digits too, channel ids never), and whether the page rule needs rows. */
export function candidateKeys(keys: MatchKey[]) {
  const variantKeys: string[] = [];
  const skus: string[] = [];
  for (const k of keys) {
    if (k.source !== "SHOPPING") continue;
    const v = variantOf(k.itemKey);
    if (v) variantKeys.push(gid(v), v);
    if (!CHANNEL_ID.test(k.itemKey)) skus.push(k.itemKey.toLowerCase());
  }
  return { variantKeys: [...new Set(variantKeys)], skus: [...new Set(skus)], pages: keys.some((k) => k.source === "URL") };
}

/** The brand's live rows that may match `keys`: one read, scoped by the source row (never a request value). */
export async function productCandidates(scope: Scope, keys: MatchKey[]): Promise<CandidateRow[]> {
  const { variantKeys, skus, pages } = candidateKeys(keys);
  if (!variantKeys.length && !skus.length && !pages) return [];
  return prisma.$queryRaw<CandidateRow[]>`
    SELECT id, source::text AS source, "externalId", sku, url FROM "Product"
    WHERE "workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId} AND "archivedAt" IS NULL
      AND ((source IN ('SHOPIFY', 'WEBSITE') AND "externalId" = ANY(${variantKeys}::text[]))
        OR lower(sku) = ANY(${skus}::text[])
        OR (${pages} AND url ILIKE '%/products/%'))`;
}

/** The brand's own hosts (no www): the hosts of its live product pages. */
export function brandHostsOf(rows: Pick<CandidateRow, "url">[]): Set<string> {
  return new Set(rows.flatMap((r) => productPage(r.url)?.host ?? []));
}

/** A URL row's key: the handle on the brand's own host, `<host>/products/<handle>` elsewhere (which never matches). */
export const urlItemKey = (page: { host: string; handle: string }, brandHosts: Set<string>) => (brandHosts.has(page.host) ? page.handle : `${page.host}/products/${page.handle}`);

/**
 * Each key's catalogue row id, or null. Rules per key, in order:
 * 1. A Shopify channel id (shopify_<country>_<product>_<variant>): the SHOPIFY variant gid or WEBSITE numeric id; no
 *    such row is unmatched (the channel id is never tried as a SKU).
 * 2. Bare digits (6 or more): as a variant id like 1; no variant row falls through to 3 with the same key.
 * 3. SKU, case-blind, in the first tier with a match: one row, that row; several in one variant group (groupKey), the
 *    group's first by externalId; several groups, unmatched (counted as ambiguous, never guessed).
 * 4. URL: an own-host key (a handle, no "/") matches rows whose page has that handle; the first of the tier by
 *    externalId wins. A foreign key never matches.
 */
export function matchProducts(keys: MatchKey[], rows: CandidateRow[]): { matches: Map<string, string | null>; ambiguous: number } {
  const matches = new Map<string, string | null>();
  let ambiguous = 0;
  const variants = new Map<string, CandidateRow[]>();
  const bySku = new Map<string, CandidateRow[]>();
  const byHandle = new Map<string, CandidateRow[]>();
  const push = (m: Map<string, CandidateRow[]>, k: string, r: CandidateRow) => {
    const list = m.get(k);
    if (list) list.push(r);
    else m.set(k, [r]);
  };
  for (const r of rows) {
    if (r.externalId && (r.source === "SHOPIFY" || r.source === "WEBSITE")) push(variants, r.externalId, r);
    if (r.sku) push(bySku, r.sku.toLowerCase(), r);
    const page = productPage(r.url);
    if (page) push(byHandle, page.handle, r);
  }
  const inFirstTier = (list: CandidateRow[]) => {
    for (const tier of TIERS) {
      const hit = list.filter((r) => tier.includes(r.source));
      if (hit.length) return hit;
    }
    return [];
  };
  for (const k of keys) {
    let id: string | null = null;
    if (k.source === "SHOPPING") {
      const v = variantOf(k.itemKey);
      const variant = v ? [...(variants.get(gid(v)) ?? []), ...(variants.get(v) ?? [])].sort(byExternalId)[0] : undefined;
      if (variant) id = variant.id;
      else if (!CHANNEL_ID.test(k.itemKey)) {
        const hit = inFirstTier(bySku.get(k.itemKey.toLowerCase()) ?? []);
        if (hit.length === 1) id = hit[0]!.id;
        else if (hit.length > 1) {
          if (new Set(hit.map(groupKey)).size === 1) id = [...hit].sort(byExternalId)[0]!.id;
          else ambiguous++;
        }
      }
    } else if (!k.itemKey.includes("/")) {
      id = [...inFirstTier(byHandle.get(k.itemKey) ?? [])].sort(byExternalId)[0]?.id ?? null;
    }
    matches.set(matchKeyOf(k), id);
  }
  return { matches, ambiguous };
}
