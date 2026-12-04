import { z } from "zod";
import { problemResponse } from "@/server/api/http-error";
import { isTimeZone, wallTime } from "@/server/content/offer-checks";
import { prisma } from "@/server/db/prisma";
import { type BrandZoneDto, zoneCity } from "@/shared";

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

/** A zone as a text the server writes names it: "Kolkata time", or "UTC". */
export const zoneName = (timeZone: string) => (timeZone === "UTC" ? "UTC" : `${zoneCity(timeZone)} time`);

/** A time for a person to read in a text the server writes: "2026-12-05 20:00 Kolkata time", or "… UTC". */
export const zonedText = (at: Date, timeZone: string) => `${wallTime(at, timeZone)} ${zoneName(timeZone)}`;

const ZoneBody = z.object({ timeZone: z.string().trim().min(1).max(64).nullable() }).strict();

/**
 * PUT { timeZone: IANA name | null } for the brand's zone, the caller having checked the permission (the brand's own
 * time-zone route and the Campaigns one). Null clears it back to the UTC fallback. Audited as brand.timezone_set
 * [before, after]. Only the profile changes: stored instants never move (a post booked for 09:00 Paris stays that
 * instant and reads 13:30 after a switch to Kolkata; a 20:00 Paris campaign end shows as 14:00 in Montreal).
 */
export async function putBrandZone(scope: { workspaceId: string; brandId: string; userId: string }, request: Request): Promise<Response> {
  const body = ZoneBody.safeParse(await request.json().catch(() => null));
  if (!body.success || (body.data.timeZone !== null && !isTimeZone(body.data.timeZone))) {
    return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid timezone", status: 400, detail: "Pick a timezone like Europe/Paris." });
  }
  const { timeZone } = body.data;
  const where = { workspaceId: scope.workspaceId, brandId: scope.brandId };
  const before = await prisma.brandProfile.findFirst({ where, select: { timeZone: true } });
  await prisma.brandProfile.upsert({ where: { brandId: scope.brandId }, create: { ...where, timeZone }, update: { timeZone } });
  await prisma.auditEvent.create({
    data: { ...where, actorUserId: scope.userId, action: "brand.timezone_set", entityType: "Brand", entityId: scope.brandId, metadata: { timeZone: [before?.timeZone ?? null, timeZone] } },
  });
  return Response.json(resolveBrandZone(timeZone) satisfies BrandZoneDto);
}
