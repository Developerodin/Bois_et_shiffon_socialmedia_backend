import "server-only";
import { Prisma } from "@prisma/client";
import { DEFAULT_TIME_ZONE } from "@/server/brand-zone";
import { OPEN_TASK_STATUSES } from "@/shared";

/**
 * `t.status IN ('A','B')` as a literal, so the planner matches the partial indexes (WHERE status IN (...)). The only
 * Prisma.raw for tasks, built from code constants; the Task row must be aliased `t`.
 */
export const taskStatusInSql = (statuses: readonly (typeof OPEN_TASK_STATUSES)[number][]) =>
  Prisma.raw(`t.status IN (${statuses.map((s) => `'${s}'`).join(",")})`);

/** Open tasks (to do, in progress, in review). */
export const openTaskSql = taskStatusInSql(OPEN_TASK_STATUSES);

/** A task's due day, undated as 'infinity': the expression the (brand, due, id) indexes are built on, so filter on it. */
export const dueSql = Prisma.sql`COALESCE(t."dueOn", 'infinity'::date)`;

/**
 * The brand-local day at `now`, per row, for queries across brands (the daily task emails): the brand profile's time
 * zone, else DEFAULT_TIME_ZONE (passed as a value). Reads `bp."timeZone"`, so the query must join "BrandProfile" bp.
 * A query for one brand passes the resolved zone (brandZone) as a value instead (tasks/list.ts).
 * ponytail: this is the one reader that skips resolveBrandZone, since each row has its own brand. putBrandZone stores
 * only names Postgres knows (canonicalZone), but a value saved before that check (an offset like "+05:30", read here
 * with the sign reversed, or an unknown name, which fails the query) still reaches it; fix such rows in the data.
 */
export const brandLocalDay = (now: Date) => Prisma.sql`(${now.toISOString()}::timestamptz AT TIME ZONE COALESCE(bp."timeZone", ${DEFAULT_TIME_ZONE}))::date`;
