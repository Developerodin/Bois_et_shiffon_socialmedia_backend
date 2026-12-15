import { Prisma } from "@prisma/client";
import type { DateRange } from "@/shared";
import { dayOf } from "@/server/data/sources";
import { prisma } from "@/server/db/prisma";
import { hasUnlimitedCredits } from "@/server/services/credits";
import { createdWithin, daysOf } from "@/server/services/platform-admin";

/**
 * The console's view of the credit ledger (CreditEntry): what was added and what was used over a period. A refunded
 * charge counts as never made, as in planUse, so a refund that comes later changes a past period's figures.
 * ponytail: without a workspace it reads every row of the ledger and keeps the period's, fine to a few million rows;
 * past that, an index on "createdAt", or the daily table named in platform-overview.ts.
 */
export type CreditScope = { range: DateRange | null; workspaceId?: string };

/** Each counted row of the scope: what it added, what it used, and whether it is a charge (0 for an unlimited workspace). */
const rowsOf = ({ range, workspaceId }: CreditScope) => Prisma.sql`(
  SELECT e."workspaceId", e.reason, e."createdAt", GREATEST(e.delta, 0) AS added, -LEAST(e.delta, 0) AS used, (e.delta <= 0)::int AS uses
  FROM "CreditEntry" e
  WHERE e.reason <> 'refund' ${createdWithin(range)} ${workspaceId ? Prisma.sql`AND e."workspaceId" = ${workspaceId}` : Prisma.empty}
    AND NOT (e.delta < 0 AND EXISTS (SELECT 1 FROM "CreditEntry" r WHERE r."workspaceId" = e."workspaceId" AND r.reason = 'refund' AND r."refId" = e."refId"))
) x`;

/** A scope's totals only, to compare a period with the one before it. */
export async function creditTotals(scope: CreditScope) {
  const [t] = await prisma.$queryRaw<{ added: number; used: number }[]>`SELECT COALESCE(SUM(added), 0)::int AS added, COALESCE(SUM(used), 0)::int AS used FROM ${rowsOf(scope)}`;
  return t!;
}

export async function creditBreakdown(scope: CreditScope) {
  const rows = rowsOf(scope);
  type Sums = { added: number; used: number; uses: number };
  const [reasons, byDay, top] = await Promise.all([
    prisma.$queryRaw<(Sums & { reason: string })[]>`
      SELECT reason, SUM(added)::int AS added, SUM(used)::int AS used, SUM(uses)::int AS uses FROM ${rows} GROUP BY 1 ORDER BY used DESC, uses DESC, added DESC, 1`,
    prisma.$queryRaw<{ day: Date; used: number }[]>`SELECT date_trunc('day', "createdAt") AS day, SUM(used)::int AS used FROM ${rows} GROUP BY 1`,
    scope.workspaceId
      ? []
      : prisma.$queryRaw<(Sums & { id: string; name: string; balance: number })[]>`
      SELECT w.id, w.name, t.added, t.used, t.uses, (SELECT SUM(b.delta) FROM "CreditEntry" b WHERE b."workspaceId" = w.id)::int AS balance
      FROM (SELECT "workspaceId", SUM(added)::int AS added, SUM(used)::int AS used, SUM(uses)::int AS uses FROM ${rows} GROUP BY 1 ORDER BY used DESC, uses DESC, added DESC, 1 LIMIT 100) t
      JOIN "Workspace" w ON w.id = t."workspaceId" ORDER BY t.used DESC, t.uses DESC, t.added DESC, w.id`,
  ]);
  const usedOn = new Map(byDay.map((r) => [dayOf(r.day), r.used]));
  const sum = (key: keyof Sums) => reasons.reduce((n, r) => n + r[key], 0);
  return {
    added: sum("added"),
    used: sum("used"),
    uses: sum("uses"),
    days: daysOf(scope.range, byDay).map((day) => ({ day, value: usedOn.get(day) ?? 0 })),
    byWorkspace: top.map((w) => ({ ...w, unlimited: hasUnlimitedCredits(w.id) })),
    byReason: reasons.filter((r) => r.uses > 0).map(({ reason, used, uses }) => ({ reason, used, uses })),
    bySource: reasons.filter((r) => r.added > 0).map(({ reason, added }) => ({ reason, added })).sort((a, b) => b.added - a.added),
  };
}
