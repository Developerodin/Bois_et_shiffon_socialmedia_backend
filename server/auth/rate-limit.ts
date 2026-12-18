import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";

/**
 * Fixed-window rate limiting backed by Postgres (adapted from Cad's rate-limit
 * policy; Cad needs Redis for multi-instance — one atomic upsert here does the same).
 * ponytail: fixed window allows a 2x burst at window edges; switch to sliding
 * window if that matters. Old rows are harmless; prune in the daily sweep later.
 */
/**
 * `by`: how much this hit counts (default 1), e.g. one per AI call a request makes. `db`: a transaction to run in.
 * `whole`: a hit that would pass `limit` is refused and adds nothing (by default a refused hit is still counted), so
 * several callers can share one count under different limits without a refused one using up another's share. Its
 * refusal returns `count: limit`, not the stored count.
 */
export async function hitRateLimit(key: string, limit: number, windowMs: number, by = 1, db: Prisma.TransactionClient = prisma, whole = false) {
  if (whole && by > limit) return { allowed: false, count: limit }; // never fits: the INSERT below would still store it
  const expired = Prisma.sql`"RateLimitBucket"."windowStart" < now() - ${`${windowMs} milliseconds`}::interval`;
  const rows = await db.$queryRaw<{ count: number }[]>`
    INSERT INTO "RateLimitBucket" (key, count, "windowStart")
    VALUES (${key}, ${by}, now())
    ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN ${expired} THEN ${by} ELSE "RateLimitBucket".count + ${by} END,
      "windowStart" = CASE WHEN ${expired} THEN now() ELSE "RateLimitBucket"."windowStart" END
    ${whole ? Prisma.sql`WHERE ${expired} OR "RateLimitBucket".count + ${by} <= ${limit}` : Prisma.empty}
    RETURNING count`;
  // No row back: the `whole` hit didn't fit, and the count stayed as it was (somewhere above limit - by).
  if (!rows.length) return { allowed: false, count: limit };
  return { allowed: rows[0].count <= limit, count: rows[0].count };
}

/** Takes one hit back from each key, for work that was counted but never done. Never below 0. */
export async function giveBackHit(...keys: string[]) {
  await prisma.rateLimitBucket.updateMany({ where: { key: { in: keys }, count: { gt: 0 } }, data: { count: { decrement: 1 } } });
}

export async function resetRateLimit(key: string) {
  await prisma.rateLimitBucket.deleteMany({ where: { key } });
}

/** Never store raw emails/IPs as keys. */
export const limitKey = (kind: string, value: string) =>
  `${kind}:${createHash("sha256").update(value.trim().toLowerCase()).digest("hex").slice(0, 32)}`;

/**
 * Right-most X-Forwarded-For entry, else x-real-ip, else "unknown". We run behind one trusted
 * proxy hop (our ALB or nginx), which appends the real peer address; earlier entries are
 * client-supplied and spoofable. Adding a second proxy hop means revisiting this.
 */
export function clientIp(request: Request | undefined) {
  const forwarded = request?.headers.get("x-forwarded-for")?.split(",").map((s) => s.trim()).filter(Boolean).pop();
  return forwarded || request?.headers.get("x-real-ip")?.trim() || "unknown";
}

export const LOGIN_LIMITS = {
  perEmail: { limit: 5, windowMs: 15 * 60_000 }, // per email from one IP
  perEmailAnyIp: { limit: 50, windowMs: 15 * 60_000 },
  perIp: { limit: 30, windowMs: 15 * 60_000 },
};
