import { z } from "zod";
import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { AccessDeniedError } from "@/server/auth/errors";
import { prisma } from "@/server/db/prisma";
import { Prisma } from "@prisma/client";
import { parsePostingSlots, type PostingSlotsDto } from "@/shared";

/** Who may set them (Settings): the same as the brand's zone, which they are read in (context.edit or commercial.manage). */
const SETTERS = ["context.edit", "commercial.manage"] as const;
const Body = z.object({ postingSlots: z.unknown() }).strict();

/** The brand's preferred posting days and time (brand.read): `{ postingSlots }`, null when never set (shared/posting-slots.ts). */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    const row = await prisma.brandProfile.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { postingSlots: true } });
    return Response.json({ postingSlots: parsePostingSlots(row?.postingSlots) } satisfies PostingSlotsDto);
  } catch (error) {
    return fromAccessError(error);
  }
}

/**
 * Set them, `{ postingSlots: { days: [2, 4], time: "18:30" } }`, or clear them, `{ postingSlots: null }` (context.edit or
 * commercial.manage). The Planner dates the posts it plans from then on on these days at this brand-local time; posts
 * already dated keep their date. Audited as brand.posting_slots_set [before, after] in the same transaction.
 * ponytail: two PUTs at once may audit a stale "before" (as the zone's PUT); the stored value is the last write.
 */
export async function PUT(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    if (!SETTERS.some((p) => scope.perms.has(p))) throw new AccessDeniedError(`Missing permission ${SETTERS.join(" or ")}`);
    const body = Body.safeParse(await request.json().catch(() => null));
    const slots = body.success ? parsePostingSlots(body.data.postingSlots) : null;
    if (!body.success || (body.data.postingSlots !== null && !slots)) {
      return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid posting days", status: 400, detail: "Pick at least one day and a time like 09:00." });
    }
    const where = { workspaceId: scope.workspaceId, brandId: scope.brandId };
    const value = slots ?? Prisma.DbNull;
    await prisma.$transaction(async (tx) => {
      const before = parsePostingSlots((await tx.brandProfile.findFirst({ where, select: { postingSlots: true } }))?.postingSlots);
      if (JSON.stringify(before) === JSON.stringify(slots)) return;
      await tx.brandProfile.upsert({ where: { brandId: scope.brandId }, create: { ...where, postingSlots: value }, update: { postingSlots: value } });
      await tx.auditEvent.create({
        data: { ...where, actorUserId: scope.userId, action: "brand.posting_slots_set", entityType: "Brand", entityId: scope.brandId, metadata: { postingSlots: [before, slots] } },
      });
    });
    return Response.json({ postingSlots: slots } satisfies PostingSlotsDto);
  } catch (error) {
    return fromAccessError(error);
  }
}
