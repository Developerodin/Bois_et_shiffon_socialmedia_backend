import { isTimeZone } from "@/server/content/offer-checks";
import { prisma } from "@/server/db/prisma";
import type { BrandZoneDto } from "@/shared";

/** The zone used when a brand never set one (or its stored zone isn't one the runtime knows). */
export const DEFAULT_TIME_ZONE = "UTC";

/** A stored BrandProfile.timeZone → the effective zone and whether the brand set it (shared/brand-zone.ts). */
export const resolveBrandZone = (stored: string | null | undefined): BrandZoneDto =>
  stored && isTimeZone(stored) ? { timeZone: stored, timeZoneSet: true } : { timeZone: DEFAULT_TIME_ZONE, timeZoneSet: false };

/** The brand's effective zone, from one read of its profile. */
export async function brandZone(scope: { workspaceId: string; brandId: string }): Promise<BrandZoneDto> {
  const profile = await prisma.brandProfile.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { timeZone: true } });
  return resolveBrandZone(profile?.timeZone);
}
