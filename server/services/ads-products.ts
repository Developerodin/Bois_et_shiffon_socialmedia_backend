import { Prisma } from "@prisma/client";
import type { AdsCampaignRef } from "@/server/data/ads-read";
import { adSettingsOf } from "@/server/data/ad-sync";
import { linkedProducts, representativeId } from "@/server/catalog/linked";
import { byExternalId, productName, REMOVED_PRODUCT_NAME, stockFresh } from "@/server/content/product-checks";
import { prisma } from "@/server/db/prisma";
import { AdsPickerError } from "@/server/integrations/ads-picker";
import { cleanText, cleanTitle } from "@/server/text";
import type { AdsCampaignProduct, AdsCampaignProductsDto, AdsProductTotals } from "@/shared";
import { ownedAdCampaign } from "./ads-targeting";

type Sum = { cost: Prisma.Decimal; clicks: number; conversions: Prisma.Decimal };
const zero = (): Sum => ({ cost: new Prisma.Decimal(0), clicks: 0, conversions: new Prisma.Decimal(0) });
const totals = (s: Sum): AdsProductTotals => ({ cost: s.cost.toFixed(2), clicks: s.clicks, conversions: s.conversions.toFixed(2) });

/**
 * The products one Google campaign advertised (GET ads/products), from AdCampaignProduct only: no platform call.
 * - A Meta ref is a 404 (release 1 is Google only). Then ownedAdCampaign: 404 for a campaign the brand doesn't have
 *   (or Google switched off), "removed", "not_connected".
 * - No rows: "not_read_yet" until the account's first complete products read (productsReadAt), then "no_products".
 * - Names, pictures and stock through linkedProducts (archived ids map to their live successor). Matched rows roll up
 *   by their variant group's representative (figures summed, variants counted); a matched id whose row is gone stays
 *   one entry, "a removed product", not counted as unmatched; unmatched rows stay one per key, named by Google's title
 *   (cleaned) or their page's handle.
 * - Stock (N11): "out" only when the group's state is out and one of its reporting rows is fresh (stockFresh); per
 *   product, so one sold-out variant beside in-stock siblings shows nothing.
 * - Ordered by 30-day cost; every entry (at most 200 a campaign) with both windows.
 * Ceiling: linkedProducts was built for a few post links. 200 ids on a 5,000-row catalogue is timed in the DB tests:
 * about 350 ms on the local test DB once linkedProducts builds its group lookup once; most of it is its handle query
 * (one ILIKE pattern per handle over the catalogue). Upgrade: one array-bound handle match in that query.
 */
export async function adsCampaignProducts(scope: { workspaceId: string; brandId: string }, ref: AdsCampaignRef): Promise<AdsCampaignProductsDto> {
  if (ref.platform !== "GOOGLE") throw new AdsPickerError("Not found", 404);
  const owned = await ownedAdCampaign(scope, ref);
  if ("reason" in owned) return { products: null, reason: owned.reason };
  const { row, source } = owned;
  const rows = await prisma.adCampaignProduct.findMany({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, platform: "GOOGLE", accountId: row.accountId, campaignId: row.campaignId },
  });
  const settings = adSettingsOf(source);
  if (!rows.length) return { products: null, reason: settings.productsReadAt ? "no_products" : "not_read_yet" };

  const now = new Date();
  const links = new Map((await linkedProducts(prisma, scope, rows.flatMap((r) => r.productId ?? []), now)).map((l) => [l.id, l]));
  type Acc = { entry: Omit<AdsCampaignProduct, "last7" | "last30">; w30: Sum; w7: Sum };
  const entries = new Map<string, Acc>();
  for (const r of rows) {
    const link = r.productId ? links.get(r.productId) : undefined;
    const rep = link ? representativeId(link) : null;
    let key: string;
    let entry: Acc["entry"];
    if (link && rep) {
      key = `p:${rep}`;
      const group = [...link.group].sort(byExternalId);
      const first = group.find((g) => g.id === rep) ?? link.row!;
      const reported = group.filter((g) => g.inStock !== null || g.stockQuantity !== null);
      entry = {
        productId: rep, name: productName(first.title), imageUrl: first.imageUrl ?? group.find((g) => g.imageUrl)?.imageUrl ?? null, variants: 0,
        stock: link.state === "out" && reported.some((g) => stockFresh(g, now)) ? "out" : null, removed: false,
      };
    } else if (r.productId) {
      key = `gone:${r.productId}`;
      entry = { productId: null, name: REMOVED_PRODUCT_NAME, imageUrl: null, variants: 0, stock: null, removed: true };
    } else {
      key = `k:${r.source}:${r.itemKey}`;
      const name = r.source === "SHOPPING"
        // Titles come from the 30-day read only; a key seen only in the 7-day read has none, so its item id stands in.
        ? (r.title ? cleanTitle(r.title) : cleanText(`Item ${r.itemKey}`, 200))
        : `Product page /products/${cleanText(r.itemKey.includes("/products/") ? r.itemKey.slice(r.itemKey.indexOf("/products/") + "/products/".length) : r.itemKey, 200)}`;
      entry = { productId: null, name, imageUrl: null, variants: 0, stock: null, removed: false };
    }
    const acc = entries.get(key) ?? { entry, w30: zero(), w7: zero() };
    acc.entry.variants++;
    acc.w30 = { cost: acc.w30.cost.plus(r.cost30), clicks: acc.w30.clicks + r.clicks30, conversions: acc.w30.conversions.plus(r.conversions30) };
    acc.w7 = { cost: acc.w7.cost.plus(r.cost7), clicks: acc.w7.clicks + r.clicks7, conversions: acc.w7.conversions.plus(r.conversions7) };
    entries.set(key, acc);
  }
  const list = [...entries.values()]
    .sort((a, b) => b.w30.cost.comparedTo(a.w30.cost) || a.entry.name.localeCompare(b.entry.name))
    .map((a) => ({ ...a.entry, last7: totals(a.w7), last30: totals(a.w30) }));
  return {
    products: {
      readAt: rows[0]!.readAt.toISOString(), currency: rows[0]!.currency, timeZone: settings.reportsIn ?? null, source: rows[0]!.source,
      list, unmatched: list.filter((p) => p.productId === null && !p.removed).length,
    },
  };
}
