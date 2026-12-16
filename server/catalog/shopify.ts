import { setTimeout as sleep } from "node:timers/promises";
import { ReconnectNeeded } from "@/server/services/connections";
import { KnownFailure } from "@/server/services/reconnect-needed";
import type { AccountProblemId } from "@/shared";

/**
 * Shopify Admin GraphQL for the product catalogue: a custom-app Admin API access token, pasted by the owner
 * (scopes read_products + read_inventory). Not OAuth, so it has no adapter in integrations/providers.ts.
 * ponytail: written against the 2025-07 docs and not yet run against a live store (owner tests it later);
 * the query shape, cost and Money fields are the first things to check if the first live sync fails.
 */
export const SHOPIFY_API_VERSION = "2025-07";
export const SHOPIFY_SCOPES = ["read_products", "read_inventory"];
/** Needed on top of SHOPIFY_SCOPES for the Sales tab (orders sync). */
export const SHOPIFY_ORDER_SCOPES = ["read_orders"];
/** Orders older than 60 days (Shopify approves it per app); without it the history stays at 60 days. */
export const SHOPIFY_HISTORY_SCOPE = "read_all_orders";
export const SHOPIFY_REFUSED = "Shopify refused the access token. Reconnect with a new token.";

const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

/** "My-Store", "my-store.myshopify.com" or "https://my-store.myshopify.com/" → "my-store.myshopify.com"; anything else → null. */
export function shopDomain(raw: string): string | null {
  let s = raw.trim().toLowerCase().replace(/^https:\/\//, "").replace(/\/$/, "");
  if (/^[a-z0-9][a-z0-9-]*$/.test(s)) s = `${s}.myshopify.com`;
  return s.length <= 100 && SHOP_DOMAIN.test(s) ? s : null;
}

type Cost = { requestedQueryCost: number; actualQueryCost: number | null; throttleStatus: { currentlyAvailable: number; restoreRate: number } };

/** How long until the cost bucket holds `requestedQueryCost` again (Shopify restores `restoreRate` points a second). */
export function throttleWaitMs(cost: Cost | undefined) {
  if (!cost) return 1000;
  const { currentlyAvailable, restoreRate } = cost.throttleStatus;
  return Math.min(60_000, Math.max(0, ((cost.requestedQueryCost - currentlyAvailable) / restoreRate) * 1000));
}

export const THROTTLE_RETRIES = 5;

/**
 * What a refused status says about the store (shopify.dev/docs/api/usage/response-codes; none met on a real sync yet).
 * A 403 on GraphQL means the store was flagged as fraudulent: the token itself is refused with a 401.
 */
const STATUS_PROBLEMS: Record<number, AccountProblemId> = { 402: "shopify-frozen", 403: "shopify-locked", 404: "shopify-not-found", 423: "shopify-locked", 429: "provider-busy" };
/** An approval the app lacks rather than a scope. Shopify's message links its protected-customer-data page (from its docs; check live). */
const CUSTOMER_DATA = /protected[- ]customer[- ]data/i;

/**
 * One Admin GraphQL call. The shop is re-validated here so the token can only ever go to *.myshopify.com, and
 * redirects are refused: fetch keeps custom headers (the token) on a cross-origin redirect.
 * A refused token (401) throws ReconnectNeeded, and so do a blocked store (403) and a missing permission (ACCESS_DENIED),
 * with the `problem` that says it isn't the token. THROTTLED waits for the bucket and retries. Any other failure throws an
 * error, a KnownFailure when the status or code says why.
 * Error text carries the status and Shopify's error codes only, never the token or the request.
 */
export async function shopifyQuery<T>(
  shop: string,
  accessToken: string,
  query: string,
  variables: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<{ data: T; cost: Cost | undefined }> {
  if (!SHOP_DOMAIN.test(shop)) throw new Error("Invalid Shopify shop domain");
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://${shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", accept: "application/json", "x-shopify-access-token": accessToken },
      body: JSON.stringify({ query, variables }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    });
    if (res.status === 401 || res.status === 403) throw new ReconnectNeeded(`Shopify ${res.status}`, STATUS_PROBLEMS[res.status]);
    const body = (await res.json().catch(() => null)) as {
      data?: T;
      /** A plain string on some refused statuses. */
      errors?: { message?: string; extensions?: { code?: string } }[] | string;
      extensions?: { cost?: Cost };
    } | null;
    // A message can echo the request, token included: scrub it before it reaches any error text.
    const errors = Array.isArray(body?.errors) ? body.errors : [];
    const codes = errors.map((e) => (e.extensions?.code ?? e.message ?? "").split(accessToken).join("[token]"));
    const customerData = errors.some((e) => CUSTOMER_DATA.test(e.message ?? ""));
    if (codes.includes("ACCESS_DENIED")) throw new ReconnectNeeded("Shopify ACCESS_DENIED", customerData ? "shopify-customer-data" : "shopify-permission");
    const cost = body?.extensions?.cost;
    if (codes.includes("THROTTLED") && attempt < THROTTLE_RETRIES) {
      await sleep(throttleWaitMs(cost), undefined, { signal });
      continue;
    }
    if (!res.ok || !body?.data || codes.length) {
      const said = `Shopify ${res.status}${codes.length ? `: ${codes.join(", ").slice(0, 300)}` : ""}`;
      const problem = customerData ? "shopify-customer-data" : codes.includes("THROTTLED") ? "provider-busy" : STATUS_PROBLEMS[res.status] ?? (res.status >= 500 ? "provider-down" : undefined);
      throw problem ? new KnownFailure(said, problem) : new Error(said);
    }
    return { data: body.data, cost };
  }
}

/** The shop's name and the scopes its app holds now (a write_ scope includes its read_ one). Throws like shopifyQuery. */
export async function grantedScopes(shop: string, accessToken: string, signal?: AbortSignal): Promise<{ name: string; scopes: string[] }> {
  const { data } = await shopifyQuery<{ shop: { name: string }; currentAppInstallation: { accessScopes: { handle: string }[] } }>(
    shop,
    accessToken,
    "{ shop { name } currentAppInstallation { accessScopes { handle } } }",
    {},
    signal,
  );
  const scopes = new Set(data.currentAppInstallation.accessScopes.map((s) => s.handle.replace(/^write_/, "read_")));
  return { name: data.shop.name.slice(0, 200), scopes: [...scopes].sort() };
}

export type ShopifyVariant = {
  id: string;
  sku: string | null;
  title: string;
  price: string | null;
  compareAtPrice: string | null;
  inventoryQuantity: number | null;
  availableForSale: boolean;
  product: {
    title: string;
    handle: string;
    onlineStoreUrl: string | null;
    productType: string;
    description: string;
    status: string;
    featuredMedia: { preview?: { image?: { url: string } | null } | null } | null;
    /** AskCart only (askCartVariants), and only when sent; untrusted, cleaned by shopifyRows. */
    vendor?: unknown;
    tags?: unknown;
    collections?: unknown;
  };
};

const VARIANTS = `query Variants($after: String) {
  shop { currencyCode }
  productVariants(first: 100, after: $after, query: "product_status:active") {
    pageInfo { hasNextPage endCursor }
    nodes {
      id sku title price compareAtPrice inventoryQuantity availableForSale
      product { title handle onlineStoreUrl productType description status featuredMedia { preview { image { url } } } }
    }
  }
}`;

const MAX_PAGES = 50;

/**
 * Every variant of the store's ACTIVE products. `complete` is false when the page cap stopped it early.
 * 100 variants a page keeps a page's requested cost well under the 1,000-point query limit; before the next page
 * it waits while the bucket holds less than the last page asked for.
 * ponytail: 50 pages × 100 = 5,000 variants and one request at a time; a bigger store stays incomplete
 * (nothing archived) until this moves to a bulk operation (bulkOperationRunQuery).
 */
export async function shopifyVariants(shop: string, accessToken: string, signal?: AbortSignal) {
  const variants: ShopifyVariant[] = [];
  let currency: string | null = null;
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, cost }: {
      data: {
        shop: { currencyCode: string };
        productVariants: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: ShopifyVariant[] };
      };
      cost: Cost | undefined;
    } = await shopifyQuery(shop, accessToken, VARIANTS, { after }, signal);
    currency = data.shop.currencyCode;
    variants.push(...data.productVariants.nodes.filter((v) => v.product?.status === "ACTIVE"));
    if (!data.productVariants.pageInfo.hasNextPage) return { variants, currency, complete: true };
    after = data.productVariants.pageInfo.endCursor;
    if (cost && cost.throttleStatus.currentlyAvailable < cost.requestedQueryCost) await sleep(throttleWaitMs(cost), undefined, { signal });
  }
  return { variants, currency, complete: false };
}
