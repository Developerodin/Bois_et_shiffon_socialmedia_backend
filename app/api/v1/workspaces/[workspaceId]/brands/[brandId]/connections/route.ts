import { fromAccessError } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { AccessDeniedError } from "@/server/auth/errors";
import { prisma } from "@/server/db/prisma";
import { CONNECTIONS_READ, type CatalogSync } from "@/shared";
import { catalogSource, catalogSyncRunning, syncState } from "@/server/catalog/sync";
import { shownMetaAdAccount } from "@/server/integrations/meta-ads";
import { linkedinConnectScopes } from "@/server/integrations/linkedin-open";
import { kickIfDue } from "@/server/jobs/runner";
import { listConnections, listProviders, stoppedConnections, toConnectionDto } from "@/server/services/connections";
import { channelsOff } from "@/server/services/x-allowed";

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
    const [all, linkedinScopes, off] = await Promise.all([
      listConnections(scope.workspaceId, scope.brandId),
      linkedinConnectScopes(),
      channelsOff(scope.workspaceId),
      // Connections polls this while a product sync runs: start the queue if it stalled (as the other polled routes do).
      kickIfDue().catch(() => {}),
    ]);
    const manage = scope.perms.has("integrations.manage");
    const stopped = manage ? (await stoppedConnections(scope.workspaceId, scope.brandId, off)).map((r) => toConnectionDto(r)) : [];
    const apart = stopped.length ? { stopped } : {};
    const rows = all.filter((r) => manage || !MANAGE_ONLY.has(r.provider));
    const dtos = rows.map((r) => toConnectionDto(r));
    const [shown, shopify] = await Promise.all([
      // Which of the Meta ad accounts Analytics shows (one per brand).
      rows.some((r) => r.provider === "META_ADS") ? shownMetaAdAccount(scope) : null,
      // The product sync's three reads, only when a Shopify row is shown.
      dtos.some((c) => c.provider === "SHOPIFY")
        ? Promise.all([
            catalogSource(scope),
            prisma.brandProfile.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { catalogSync: true } }),
            catalogSyncRunning(scope),
          ])
        : null,
    ]);
    const connections = dtos.map((c) => ({ ...c, ...(shown?.connectionId === c.id && { inAnalytics: true as const }) }));
    // The same set for the providers list: someone who can't manage connections isn't told Shopify or an ad platform
    // "isn't connected" when its accounts are only hidden from them.
    const providers = listProviders(linkedinScopes !== null, off).filter((p) => manage || !MANAGE_ONLY.has(p.provider));
    if (!shopify) return Response.json({ providers, connections, ...apart });
    // The product sync is one per business, so its status goes on one Shopify row: the store products are read from
    // (catalogSource: the newest working one). Only its time, a small state and "running" are sent, never the object.
    const [picked, profile, running] = shopify;
    const shop = picked.source === "SHOPIFY" ? picked.shop : null;
    const sync = (profile?.catalogSync ?? null) as (CatalogSync & { connectionId?: string }) | null;
    // The result is this row's only when the sync read this store: a Shopify sync records the connection it read
    // (connectionId). A record from before that was kept has only its time: it counts when it is no older than the
    // connection and this is the business's only Shopify row; with several stores nobody can tell whose it was, so no
    // line shows until the next sync (at most a day).
    const read = (store: { id: string; createdAt: Date }, s: NonNullable<typeof sync>) =>
      s.connectionId ? s.connectionId === store.id : new Date(s.at) >= store.createdAt && connections.filter((c) => c.provider === "SHOPIFY").length === 1;
    const last = shop && sync?.source === "SHOPIFY" && read(shop, sync) ? { lastSyncAt: sync.at, lastSyncState: syncState(sync) } : null;
    return Response.json({
      providers,
      ...apart,
      // "Running" doesn't wait for a first sync: a store connected a minute ago has no Shopify sync on record yet.
      connections: connections.map((c) => (c.id === shop?.id ? { ...c, ...last, ...(running && { syncRunning: true as const }) } : c)),
    });
  } catch (error) {
    return fromAccessError(error);
  }
}
