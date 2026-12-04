import { z } from "zod";
import { problemResponse } from "@/server/api/http-error";
import { wallTime } from "@/server/content/offer-checks";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { type BrandZoneDto, modernZoneName, zoneCity } from "@/shared";

/** The zone used when a brand never set one (or its stored zone isn't one the runtime knows). */
export const DEFAULT_TIME_ZONE = "UTC";

/** The IANA region names this runtime knows (its canonical spellings; "UTC" isn't listed). */
const REGION_ZONES = new Set(Intl.supportedValuesOf("timeZone"));

/**
 * An IANA region name in any case, or an alias of one → its canonical spelling by today's IANA name ("europe/paris" →
 * "Europe/Paris", "Asia/Calcutta" → "Asia/Kolkata", "Etc/UTC" → "UTC"); null for anything else. Offsets ("+05:30")
 * and Etc/GMT±N are refused: Intl accepts them, but Postgres reads a POSIX offset with the sign reversed ('+05:30' is
 * UTC−05:30), so the JS and SQL days would disagree. Node 22 and 24 canonicalise to CLDR's older names (Asia/Kolkata →
 * Asia/Calcutta), mapped back to today's by modernZoneName (shared/brand-zone.ts). Every name returned must be in
 * Postgres's pg_timezone_names (tests/db/brand-zone-pg.db.test.ts checks them all against the local tzdata).
 */
export function canonicalZone(name: string): string | null {
  let resolved: string;
  try {
    resolved = new Intl.DateTimeFormat("en", { timeZone: name }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
  return resolved === "UTC" || REGION_ZONES.has(resolved) ? modernZoneName(resolved) : null;
}

/**
 * A stored BrandProfile.timeZone → the effective zone and whether the brand set it (shared/brand-zone.ts). The one
 * resolver: a stored value canonicalZone refuses (an offset saved before it was checked, a name the runtime dropped)
 * reads as UTC, not set, in JS and in the SQL that takes the resolved zone as a parameter. A valid one is returned in
 * its canonical spelling, so a zone saved before canonicalZone ran ("Asia/Calcutta", "europe/paris") reads by today's
 * name everywhere.
 */
export function resolveBrandZone(stored: string | null | undefined): BrandZoneDto {
  const zone = stored ? canonicalZone(stored) : null;
  return zone ? { timeZone: zone, timeZoneSet: true } : { timeZone: DEFAULT_TIME_ZONE, timeZoneSet: false };
}

/**
 * The brand's effective zone, from one read of its profile: the one zone reader (brandTimeZone is its `.timeZone`).
 * `db`: the caller's transaction, when it reads under one.
 */
export async function brandZone(scope: { workspaceId: string; brandId: string }, db: Pick<Prisma.TransactionClient, "brandProfile"> = prisma): Promise<BrandZoneDto> {
  const profile = await db.brandProfile.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { timeZone: true } });
  return resolveBrandZone(profile?.timeZone);
}

/** A zone as a text the server writes names it: "Kolkata time", or "UTC". */
export const zoneName = (timeZone: string) => (timeZone === "UTC" ? "UTC" : `${zoneCity(timeZone)} time`);

/** A time for a person to read in a text the server writes: "2026-12-05 20:00 Kolkata time", or "… UTC". */
export const zonedText = (at: Date, timeZone: string) => `${wallTime(at, timeZone)} ${zoneName(timeZone)}`;

const ZoneBody = z.object({ timeZone: z.string().trim().min(1).max(64).nullable() }).strict();

/**
 * PUT { timeZone: IANA name | null } for the brand's zone, the caller having checked the permission (the brand's own
 * time-zone route and the Campaigns one). Stored in its canonical spelling (canonicalZone); an offset gets a 400. Null
 * clears it back to the UTC fallback. Audited as brand.timezone_set [before, after], in the same transaction as the
 * write; a PUT that changes nothing writes nothing. Only the profile changes: stored instants never move (a post
 * booked for 09:00 Paris stays that instant and reads 13:30 after a switch to Kolkata; a 20:00 Paris campaign end
 * shows as 14:00 in Montreal).
 * ponytail: two PUTs at once can both read the same "before", so one audit row may name a stale before value; the
 * stored zone is still the last write. Lock the profile row (SELECT … FOR UPDATE) if the audit trail must be exact.
 */
export async function putBrandZone(scope: { workspaceId: string; brandId: string; userId: string }, request: Request): Promise<Response> {
  const body = ZoneBody.safeParse(await request.json().catch(() => null));
  const timeZone = body.success && body.data.timeZone !== null ? canonicalZone(body.data.timeZone) : null;
  if (!body.success || (body.data.timeZone !== null && !timeZone)) {
    return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid timezone", status: 400, detail: "Pick a timezone like Europe/Paris." });
  }
  const where = { workspaceId: scope.workspaceId, brandId: scope.brandId };
  await prisma.$transaction(async (tx) => {
    const before = (await tx.brandProfile.findFirst({ where, select: { timeZone: true } }))?.timeZone ?? null;
    if (before === timeZone) return;
    await tx.brandProfile.upsert({ where: { brandId: scope.brandId }, create: { ...where, timeZone }, update: { timeZone } });
    await tx.auditEvent.create({
      data: { ...where, actorUserId: scope.userId, action: "brand.timezone_set", entityType: "Brand", entityId: scope.brandId, metadata: { timeZone: [before, timeZone] } },
    });
  });
  return Response.json(resolveBrandZone(timeZone) satisfies BrandZoneDto);
}
