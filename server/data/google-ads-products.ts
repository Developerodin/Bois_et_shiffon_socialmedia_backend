import { randomUUID } from "node:crypto";
import { Prisma, type DataSource } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { chargeGoogleAds } from "@/server/integrations/google-ads-budget";
import { googleAccess } from "@/server/integrations/google-ads";
import { claimRead } from "./ad-campaigns";
import { brandHostsOf, matchKeyOf, matchProducts, productCandidates, urlItemKey, type MatchKey } from "./ad-products-match";
import { adSettingsOf } from "./ad-sync";
import { fetchGoogleProducts, MAX_PRODUCT_KEY, type GoogleProductRow, type ProductFigures } from "./google-ads";

/**
 * The Google Ads products step (afterRun, after the campaign read): the products each live campaign of the account
 * advertised over the last 30 and 7 days, stored in AdCampaignProduct for the campaign panel (which reads only our
 * database). Never throws: a failure is logged and the old rows stay.
 *
 * Steps: throttle (productsTriedAt, PRODUCTS_EVERY_MS, stamped before the read) → the account's stored campaigns not
 * REMOVED (active and paused, N1; none: the replace runs with no rows, no call) → kinds (2 or 4 calls) → the account
 * currency → credentials, target and scope, all from the source row → the charge ("products", refused: old rows kept)
 * → the read (PRODUCTS_MAX_MS) → per campaign, Shopping rows if it has any, else its product page rows, sorted and
 * capped at PRODUCTS_PER_CAMPAIGN → the match → the replace.
 *
 * The replace is one array transaction: delete the account's rows, one unnest insert (left out when there are no
 * rows), and the guarded `productsReadAt` stamp. The stamp only counts while the source is still this account: one
 * switched during the read updates 0 rows, and the rows written for the old account are hidden by not_connected and
 * replaced at its next read (accepted). productsReadAt tells "not read yet" from "Google reported no products".
 * Concurrency: afterRun runs in the account's job (one per source); if two ever overlap, the last writer wins whole.
 * Logging: the brand id, the source id, the step, error.name and Prisma's code only; never error.message, a key, a
 * title or a URL. Counts are numbers only.
 * Ceiling (writes): about 250 B a row; 100 Shopping campaigns is ≤20k rows (about 5 MB of heap and WAL) replaced a day
 * per account; dead tuples equal rows replaced, which the autovacuum default handles below about 1M a day. Upgrade:
 * upsert only rows whose figures changed and delete the rest by key.
 */
export const PRODUCTS_EVERY_MS = 20 * 60 * 60_000;
/** The whole read's deadline (up to 4 calls of 60 s each, 1 retry): the sync's own deadline has passed by now. */
export const PRODUCTS_MAX_MS = 180_000;
/** Kept per campaign, by 30-day cost (owner answer 21, N7). */
export const PRODUCTS_PER_CAMPAIGN = 200;
/** Channel types whose products show in shopping_performance_view; any other type (and any but SHOPPING) reads landing pages. */
const SHOPPING_KINDS = new Set(["SHOPPING", "PERFORMANCE_MAX", "DEMAND_GEN", "DISPLAY", "VIDEO"]);

type Entry = { campaignId: string; source: GoogleProductRow["source"]; itemKey: string; title: string | null; last30: ProductFigures; last7: ProductFigures };
const dec = (s: string) => new Prisma.Decimal(s);
const plus = (a: ProductFigures, b: ProductFigures): ProductFigures => ({
  cost: dec(a.cost).plus(b.cost).toFixed(2), clicks: a.clicks + b.clicks, impressions: a.impressions + b.impressions,
  conversions: dec(a.conversions).plus(b.conversions).toFixed(2), conversionValue: dec(a.conversionValue).plus(b.conversionValue).toFixed(2),
});

/**
 * Per campaign: its Shopping rows if it has any, else its product page rows (never mixed, picked before the cap). Page
 * rows are keyed by urlItemKey (the handle on the brand's own host, `<host>/products/<handle>` elsewhere) and summed by
 * key; a key over MAX_PRODUCT_KEY is skipped. Sorted by 30-day cost, then 30-day impressions, then key; the first
 * PRODUCTS_PER_CAMPAIGN kept.
 */
export function pickPerCampaign(rows: GoogleProductRow[], brandHosts: Set<string>): Entry[] {
  const byCampaign = new Map<string, GoogleProductRow[]>();
  for (const r of rows) {
    const list = byCampaign.get(r.campaignId);
    if (list) list.push(r);
    else byCampaign.set(r.campaignId, [r]);
  }
  const out: Entry[] = [];
  for (const [campaignId, list] of byCampaign) {
    const shopping = list.filter((r) => r.source === "SHOPPING");
    const entries = new Map<string, Entry>();
    for (const r of shopping.length ? shopping : list) {
      const itemKey = r.source === "SHOPPING" ? r.key : urlItemKey({ host: r.host ?? "", handle: r.key }, brandHosts);
      if (itemKey.length > MAX_PRODUCT_KEY) continue;
      const held = entries.get(itemKey);
      entries.set(itemKey, held
        ? { ...held, last30: plus(held.last30, r.last30), last7: plus(held.last7, r.last7) }
        : { campaignId, source: r.source, itemKey, title: r.title, last30: r.last30, last7: r.last7 });
    }
    const sorted = [...entries.values()].sort((a, b) => dec(b.last30.cost).comparedTo(a.last30.cost) || b.last30.impressions - a.last30.impressions || (a.itemKey < b.itemKey ? -1 : a.itemKey > b.itemKey ? 1 : 0));
    out.push(...sorted.slice(0, PRODUCTS_PER_CAMPAIGN));
  }
  return out;
}

/** The replace: the account's rows deleted, the new ones inserted, and productsReadAt stamped, all or nothing. */
async function replace(source: DataSource, rows: (Entry & { productId: string | null })[], currency: string, now: Date) {
  const scope = { workspaceId: source.workspaceId, brandId: source.brandId };
  const col = <T>(f: (r: Entry & { productId: string | null }) => T) => rows.map(f);
  const at = now.toISOString();
  await prisma.$transaction([
    prisma.adCampaignProduct.deleteMany({ where: { ...scope, platform: "GOOGLE", accountId: source.externalId } }),
    ...(rows.length
      ? [prisma.$executeRaw`
          INSERT INTO "AdCampaignProduct" (id, "workspaceId", "brandId", platform, "accountId", "campaignId", source, "itemKey", title,
            "productId", currency, cost30, clicks30, impressions30, conversions30, "conversionValue30", cost7, clicks7, impressions7,
            conversions7, "conversionValue7", "readAt")
          SELECT u.id, ${scope.workspaceId}, ${scope.brandId}, 'GOOGLE'::"AdPlatform", ${source.externalId}, u.cid, u.src::"AdProductSource",
            u.k, u.t, u.pid, ${currency}, u.c30, u.k30, u.i30, u.v30, u.cv30, u.c7, u.k7, u.i7, u.v7, u.cv7, ${at}::timestamp(3)
          FROM unnest(
            ${rows.map(() => randomUUID())}::text[], ${col((r) => r.campaignId)}::text[], ${col((r) => r.source)}::text[],
            ${col((r) => r.itemKey)}::text[], ${col((r) => r.title)}::text[], ${col((r) => r.productId)}::text[],
            ${col((r) => r.last30.cost)}::text[]::numeric[], ${col((r) => r.last30.clicks)}::int[], ${col((r) => r.last30.impressions)}::int[],
            ${col((r) => r.last30.conversions)}::text[]::numeric[], ${col((r) => r.last30.conversionValue)}::text[]::numeric[],
            ${col((r) => r.last7.cost)}::text[]::numeric[], ${col((r) => r.last7.clicks)}::int[], ${col((r) => r.last7.impressions)}::int[],
            ${col((r) => r.last7.conversions)}::text[]::numeric[], ${col((r) => r.last7.conversionValue)}::text[]::numeric[]
          ) AS u(id, cid, src, k, t, pid, c30, k30, i30, v30, cv30, c7, k7, i7, v7, cv7)`]
      : []),
    prisma.$executeRaw`
      UPDATE "DataSource" SET "settings" = COALESCE("settings", '{}'::jsonb) || ${JSON.stringify({ productsReadAt: at })}::jsonb
      WHERE id = ${source.id} AND "workspaceId" = ${source.workspaceId} AND "brandId" = ${source.brandId} AND "externalId" = ${source.externalId}`,
  ]);
}

/** The afterRun step (see the header). `source` is the job's row: every id used comes from it, never from a request. */
export async function refreshCampaignProducts(source: DataSource, now = new Date()) {
  let step = "claim";
  try {
    if (!(await claimRead(source, "productsTriedAt", PRODUCTS_EVERY_MS, now))) return;
    step = "campaigns";
    const scope = { workspaceId: source.workspaceId, brandId: source.brandId };
    const campaigns = await prisma.adCampaign.findMany({
      where: { ...scope, platform: "GOOGLE", accountId: source.externalId, status: { not: "REMOVED" } },
      select: { campaignId: true, objective: true },
    });
    const settings = adSettingsOf(source);
    if (!campaigns.length) {
      step = "replace";
      await replace(source, [], settings.currency ?? "", now);
      return;
    }
    const kinds = { shopping: campaigns.some((c) => SHOPPING_KINDS.has(c.objective ?? "")), links: campaigns.some((c) => c.objective !== "SHOPPING") };
    const calls = (kinds.shopping ? 2 : 0) + (kinds.links ? 2 : 0);
    if (!settings.currency) {
      console.warn("[ads-products] no currency", source.brandId, source.id);
      return;
    }
    step = "access";
    const access = googleAccess({ id: source.connectionId!, workspaceId: source.workspaceId, brandId: source.brandId });
    await access.current(); // a login that needs reconnecting throws here, before anything is charged
    step = "charge";
    if (!(await chargeGoogleAds("products", calls, scope)).ok) {
      console.warn("[ads-products] products refused", source.brandId, source.id, calls);
      return;
    }
    step = "read";
    const got = await fetchGoogleProducts(access, { customerId: source.externalId, loginCustomerId: settings.loginCustomerId ?? null }, kinds, AbortSignal.timeout(PRODUCTS_MAX_MS));
    if (!got.rows) {
      console.warn("[ads-products] read stopped", source.brandId, source.id, got.stoppedReason);
      return;
    }
    step = "match";
    const live = new Set(campaigns.map((c) => c.campaignId));
    const kept = got.rows.filter((r) => live.has(r.campaignId));
    // The read binds the Shopping keys; page rows only ask for the brand's product pages (their keys aren't bound).
    const candidates = await productCandidates(scope, kept.map((r): MatchKey => ({ source: r.source, itemKey: r.key })));
    const picked = pickPerCampaign(kept, brandHostsOf(candidates));
    const { matches, ambiguous } = matchProducts(picked, candidates);
    const unmatched = [...matches.values()].filter((id) => id === null).length;
    if (ambiguous || unmatched) console.warn("[ads-products] not matched", source.brandId, source.id, unmatched, ambiguous);
    step = "replace";
    await replace(source, picked.map((e) => ({ ...e, productId: matches.get(matchKeyOf(e)) ?? null })), settings.currency, now);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    console.warn("[ads-products] failed", source.brandId, source.id, step, error instanceof Error ? error.name : null, typeof code === "string" ? code : null);
  }
}
