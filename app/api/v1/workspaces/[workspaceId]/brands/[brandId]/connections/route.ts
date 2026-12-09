import { fromAccessError } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { AccessDeniedError } from "@/server/auth/errors";
import { prisma } from "@/server/db/prisma";
import { CONNECTIONS_READ, type CatalogSync } from "@/shared";
import { catalogSource, catalogSyncRunning, syncState } from "@/server/catalog/sync";
import { listConnections, listProviders, toConnectionDto } from "@/server/services/connections";

/**
 * Which channels can be connected (keys present) and what this brand has connected. For the people who answer
 * customers (inbox.read), publish (they pick the account) or manage the accounts; not a client reviewer.
 * Meta Ads, Google Ads and Shopify (their rows: ad account names, shop domains; and their providers) only for
 * integrations.manage: nobody else acts on them.
 */
const MANAGE_ONLY = new Set<string>(["META_ADS", "GOOGLE_ADS", "SHOPIFY"]);

export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    if (!CONNECTIONS_READ.some((k) => scope.perms.has(k))) throw new AccessDeniedError(`Missing one of ${CONNECTIONS_READ.join(", ")}`);
    const manage = scope.perms.has("integrations.manage");
    const rows = (await listConnections(scope.workspaceId, scope.brandId)).filter((r) => manage || !MANAGE_ONLY.has(r.provider));
    const connections = rows.map(toConnectionDto);
    // The same set for the providers list: someone who can't manage connections isn't told Shopify or an ad platform
    // "isn't connected" when its accounts are only hidden from them.
    const providers = listProviders().filter((p) => manage || !MANAGE_ONLY.has(p.provider));
    if (!connections.some((c) => c.provider === "SHOPIFY")) return Response.json({ providers, connections });
    // The product sync is one per business, so its status goes on one Shopify row: the store products are read from
    // (catalogSource: the newest working one). Only its time, a small state and "running" are sent, never the object.
    // Three reads at once, and only when a Shopify row is shown.
    const [picked, profile, running] = await Promise.all([
      catalogSource(scope),
      prisma.brandProfile.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { catalogSync: true } }),
      catalogSyncRunning(scope),
    ]);
    const shop = picked.source === "SHOPIFY" ? picked.shop : null;
    const sync = (profile?.catalogSync ?? null) as CatalogSync | null;
    // A sync from before this store was connected read another store (or the website): not this row's status.
    // ponytail: a sync is tied to its store by time only; if stores are swapped back and forth, the first sync after
    // the swap settles it. Upgrade path: keep the connection id in catalogSync.
    const last = shop && sync?.source === "SHOPIFY" && new Date(sync.at) >= shop.createdAt ? { lastSyncAt: sync.at, lastSyncState: syncState(sync) } : null;
    return Response.json({
      providers,
      // "Running" doesn't wait for a first sync: a store connected a minute ago has no Shopify sync on record yet.
      connections: connections.map((c) => (c.id === shop?.id ? { ...c, ...last, ...(running && { syncRunning: true as const }) } : c)),
    });
  } catch (error) {
    return fromAccessError(error);
  }
}
