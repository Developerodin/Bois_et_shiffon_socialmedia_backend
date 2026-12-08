import { fromAccessError } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { AccessDeniedError } from "@/server/auth/errors";
import { prisma } from "@/server/db/prisma";
import { CONNECTIONS_READ, type CatalogSync } from "@/shared";
import { listConnections, listProviders, toConnectionDto } from "@/server/services/connections";

/**
 * Which channels can be connected (keys present) and what this brand has connected. For the people who answer
 * customers (inbox.read), publish (they pick the account) or manage the accounts; not a client reviewer.
 * Meta Ads and Shopify rows (ad account names, shop domains) only for integrations.manage: nobody else acts on them.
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
    // Shopify rows carry the last product sync (from the brand's catalogue sync when it read Shopify): only its time and
    // whether it worked, never the object. One read, and only when a Shopify row is shown.
    if (connections.some((c) => c.provider === "SHOPIFY")) {
      const profile = await prisma.brandProfile.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { catalogSync: true } });
      const sync = (profile?.catalogSync ?? null) as CatalogSync | null;
      if (sync?.source === "SHOPIFY") {
        return Response.json({
          providers: listProviders(),
          connections: connections.map((c) => (c.provider === "SHOPIFY" ? { ...c, lastSyncAt: sync.at, lastSyncOk: sync.error === null } : c)),
        });
      }
    }
    return Response.json({ providers: listProviders(), connections });
  } catch (error) {
    return fromAccessError(error);
  }
}
