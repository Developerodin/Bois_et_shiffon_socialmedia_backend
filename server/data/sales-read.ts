import { Prisma } from "@prisma/client";
import type { DateRange, SalesCurrency, SalesSummaryDto, SalesTotals } from "@/shared";
import { brandZone } from "@/server/brand-zone";
import { prisma } from "@/server/db/prisma";
import type { OrdersRead } from "./shopify-orders-sync";
import { addDays, dayOf, planOf, previousRange, rangeDays, zoneToday } from "./sources";

type Row = {
  period: "cur" | "prev";
  currency: string;
  day: Date | null;
  is_total: number;
  orders: number;
  gross: Prisma.Decimal;
  discounts: Prisma.Decimal;
  net_sales: Prisma.Decimal;
  total: Prisma.Decimal;
  refunded: Prisma.Decimal;
};

const ZERO: SalesTotals = { orders: 0, gross: "0.00", discounts: "0.00", netSales: "0.00", total: "0.00", refunded: "0.00" };
const totals = (r: Row): SalesTotals => ({
  orders: r.orders,
  gross: r.gross.toFixed(2),
  discounts: r.discounts.toFixed(2),
  netSales: r.net_sales.toFixed(2),
  total: r.total.toFixed(2),
  refunded: r.refunded.toFixed(2),
});

type Scope = { workspaceId: string; brandId: string };

/**
 * The one definition of a range in the brand's days, shared by the Sales tab and the chat's sales tools
 * (sales-analysis.ts): CTEs `bp` (tz: the brand's effective zone, resolveBrandZone, passed as a value so an invalid
 * stored zone reads as UTC here as in the JS) and `b` (lo, hi: the range's brand-local midnights as instants, hi
 * exclusive), so the (brandId, processedAt) index bounds the scan. `timeZone`: the brand's (brandZone), read once by
 * the caller and passed to every query of one call, so none waits on a second profile read (review L3).
 * ponytail: the planner can't estimate rows from bounds computed in SQL; if plans go wrong on big stores, compute
 * lo/hi in JS (the zone is known) and pass them as literals.
 */
export const brandBounds = (timeZone: string, range: DateRange) => {
  return Prisma.sql`
  bp AS (
    SELECT ${timeZone}::text AS tz
  ), b AS (
    SELECT ((${range.from}::date)::timestamp AT TIME ZONE bp.tz) AT TIME ZONE 'UTC' AS lo,
           ((${addDays(range.to, 1)}::date)::timestamp AT TIME ZONE bp.tz) AT TIME ZONE 'UTC' AS hi
    FROM bp
  )`;
};

/**
 * The orders that count, with `local` (the brand-local time): this brand's, in brandBounds' range, not test, not
 * cancelled. Needs brandBounds in the WITH.
 */
export const countedOrders = (scope: Scope) => Prisma.sql`
  SELECT o.*, ((o."processedAt" AT TIME ZONE 'UTC') AT TIME ZONE bp.tz) AS local
  FROM "ShopOrder" o CROSS JOIN b CROSS JOIN bp
  WHERE o."workspaceId" = ${scope.workspaceId} AND o."brandId" = ${scope.brandId}
    AND NOT o."test" AND o."cancelledAt" IS NULL AND o."processedAt" >= b.lo AND o."processedAt" < b.hi`;

/**
 * When ShopOrder rows started carrying shippingTaxes: the day of migration 20261126110000, at 00:00 UTC (UTC wall
 * time, as Prisma stores "updatedAt"); the start of the day rather than the migration's hour so rows written by the
 * new code during that day (tests included) never read as old. A tax-included row with no shippingTaxes written before
 * it was read by the old code (its VAT can't be split yet); one written after it had shipping lines we couldn't read.
 * Rows the old code wrote between this moment and the deploy count as the latter until `reset:shopify-orders`
 * re-reads them (the deploy step for every brand with orders).
 */
export const SHIPPING_TAXES_SINCE = "2026-11-26 00:00:00";

/**
 * Net sales without VAT for one order `o` (decision 2): the item VAT comes off a tax-included order, i.e. its tax
 * lines minus the shipping's (currentTaxLines include the shipping tax, checked live 2026-11-26; netSales has no
 * shipping). A tax-excluded order's netSales has no VAT in it. NULL when the shipping tax isn't known.
 */
export const NET_EX_VAT = Prisma.sql`CASE WHEN o."taxesIncluded" THEN o."netSales" - (o."taxes" - o."shippingTaxes") ELSE o."netSales" END`;

type ExVatRow = { currency: string; last_old: Date | null; net_ex_vat: Prisma.Decimal | null; missing: number };

/**
 * Per currency for `range`: net sales without VAT, from the day after the last tax-included order read before
 * SHIPPING_TAXES_SINCE inside the range (exVatFrom; null = the whole range), and how many later orders were left out
 * because their shipping tax couldn't be read (exVatMissing). Range-bounded, on the same (brandId, processedAt) index.
 * Keyed by the currencies with orders in the range only (the ad ratio counts the shop's currencies from it).
 */
export async function exVat(scope: Scope, range: DateRange, zone?: string) {
  const timeZone = zone ?? (await brandZone(scope)).timeZone;
  const rows = await prisma.$queryRaw<ExVatRow[]>`
    WITH ${brandBounds(timeZone, range)}, o AS (${countedOrders(scope)}),
    old AS (
      SELECT o."currency", max(o.local::date) AS last_old FROM o
      WHERE o."taxesIncluded" AND o."shippingTaxes" IS NULL AND o."updatedAt" < ${SHIPPING_TAXES_SINCE}::timestamp
      GROUP BY o."currency"
    )
    SELECT o."currency" AS currency, old.last_old,
           sum(${NET_EX_VAT}) FILTER (WHERE old.last_old IS NULL OR o.local::date > old.last_old) AS net_ex_vat,
           count(*) FILTER (WHERE (old.last_old IS NULL OR o.local::date > old.last_old) AND o."taxesIncluded" AND o."shippingTaxes" IS NULL)::int AS missing
    FROM o LEFT JOIN old ON old."currency" = o."currency"
    GROUP BY o."currency", old.last_old`;
  return new Map(rows.map((r) => {
    const from = r.last_old ? addDays(r.last_old.toISOString().slice(0, 10), 1) : null;
    // An old row on the range's last day leaves no day with an ex-VAT figure.
    const covered = from === null || from <= range.to;
    return [r.currency, { netExVat: covered ? (r.net_ex_vat ?? new Prisma.Decimal(0)).toFixed(2) : null, exVatFrom: from, exVatMissing: covered ? r.missing : 0 }];
  }));
}

/**
 * The days of `range` whose orders may not all be stored: without any, such a day isn't a day without sales. Sure are
 * the whole brand-local days inside the span the daily runs hold (settings.ordersFrom..ordersTo) and inside the history
 * read so far (its plan's start..syncedThrough). Both lose their first and last day: they can be cut mid-day, and the
 * history's days are UTC. With several stores every one must hold the day, a disconnected one only up to the day it was
 * disconnected. In doubt a day is listed: a source not synced since ordersTo was added lists its recent days until its
 * next full run.
 * ponytail: spans are creation times, days here are processedAt's: an order imported with an older date lands on a day
 * already sure once the next run reads it.
 */
function unreadDays(sources: { settings: unknown; syncedThrough: Date | null; endedAt?: Date }[], range: DateRange, timeZone: string): string[] {
  const stores = sources.map((s) => {
    const { ordersFrom, ordersTo } = (s.settings ?? {}) as OrdersRead;
    const [start, through] = [planOf(s.settings)?.start, dayOf(s.syncedThrough)];
    const spans = [
      ...(ordersFrom && ordersTo ? [[zoneToday(timeZone, new Date(ordersFrom)), zoneToday(timeZone, new Date(ordersTo))]] : []),
      ...(start && through ? [[start, through]] : []),
    ];
    return { ended: s.endedAt && zoneToday(timeZone, s.endedAt), holds: (day: string) => spans.some(([first, last]) => day > first && day < last) };
  });
  return Array.from({ length: rangeDays(range) }, (_, i) => addDays(range.from, i)).filter(
    (day) => !stores.some((s) => s.holds(day)) || !stores.every((s) => s.holds(day) || (s.ended !== undefined && day > s.ended)),
  );
}

/**
 * The brand's zone and its order sources, as unreadDays takes them. A disconnected store that never brought an order
 * though its orders were read (the wrong store, connected by mistake) is left out beside another store: it has nothing to
 * miss, and its short span would list every older day as not read. One that did bring orders counts (they are in the
 * figures), and so does one whose orders were never read: in doubt a day is listed.
 * Limit: a right store read once, without an order yet, then disconnected is left out as well.
 * ponytail: no index on ShopOrder.connectionId, so with a disconnected store this reads the brand's order rows.
 */
export async function orderStores(scope: Scope) {
  const [{ timeZone }, sources, gone] = await Promise.all([
    brandZone(scope),
    prisma.dataSource.findMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "SHOPIFY_ORDERS", status: { not: "OFF" } }, select: { settings: true, syncedThrough: true, connectionId: true } }),
    // Nothing writes a disconnected connection again, so its updatedAt is when it ended.
    prisma.integrationConnection.findMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "SHOPIFY", status: "REVOKED" }, select: { id: true, updatedAt: true } }),
  ]);
  const stores = sources.map((s) => ({ ...s, endedAt: gone.find((c) => c.id === s.connectionId)?.updatedAt }));
  const ended = stores.flatMap((s) => (s.endedAt && s.connectionId ? [s.connectionId] : []));
  if (!ended.length) return { timeZone, stores };
  const brought = await prisma.shopOrder.groupBy({ by: ["connectionId"], where: { workspaceId: scope.workspaceId, brandId: scope.brandId, connectionId: { in: ended } } });
  const kept = stores.filter((s) => !s.endedAt || brought.some((b) => b.connectionId === s.connectionId) || !(s.syncedThrough || (s.settings as OrdersRead | null)?.ordersTo));
  return { timeZone, stores: kept.length ? kept : stores };
}

/** The unread days worth a warning: none when the only one is the brand's today, which is never complete, unless today is all that was asked for. */
const missed = (unread: string[], range: DateRange, timeZone: string) => (rangeDays(range) > 1 && unread.length === 1 && unread[0] === zoneToday(timeZone) ? [] : unread);

/** The days of `range` to warn about beside its figures (the chat's sales tools), without reading the orders. `read`: the stores, when the caller has them. */
export async function missedDays(scope: Scope, range: DateRange, read = orderStores(scope)): Promise<string[]> {
  const { timeZone, stores } = await read;
  return missed(unreadDays(stores, range, timeZone), range, timeZone);
}

/**
 * The online store's own orders (not a marketplace's or the till's) on `range`'s days in `timeZone`, to stand beside a
 * website's count of purchases. Null when a day's orders may not all be read, or no shop is connected: never a false 0.
 */
export async function webOrders(scope: Scope, range: DateRange, timeZone: string): Promise<number | null> {
  if (unreadDays((await orderStores(scope)).stores, range, timeZone).length) return null;
  const [row] = await prisma.$queryRaw<{ orders: number }[]>`
    WITH ${brandBounds(timeZone, range)}, o AS (${countedOrders(scope)}) SELECT count(*)::int AS orders FROM o WHERE o."sourceName" = 'web'`;
  return row.orders;
}

/**
 * Sales tab numbers from ShopOrder, per currency (never added across currencies): totals for from..to, the same-length
 * previous period, and the days with orders. Reads the previous period and the range in one pass of countedOrders and
 * buckets each order on its brand-local date. One query (GROUPING SETS for the totals).
 * ponytail: sums raw rows; past ~100k orders in a range add a per-day rollup written by the sync.
 */
export async function salesSummary(scope: Scope, range: DateRange, read = orderStores(scope)): Promise<SalesSummaryDto> {
  // The sources before the orders: a run finishing in between then leaves a day listed, never a false 0.
  const { timeZone, stores } = await read;
  const before = previousRange(range);
  const both = { from: before.from, to: range.to };
  // The ex-VAT read runs beside the main one (two queries at once on the pool).
  const [rows, vat] = await Promise.all([prisma.$queryRaw<Row[]>`
    WITH ${brandBounds(timeZone, both)}, o AS (
      SELECT CASE WHEN o.local::date >= ${range.from}::date THEN 'cur' ELSE 'prev' END AS period, o."currency", o.local::date AS day,
             o."netSales", o."discounts", o."total", o."refunded"
      FROM (${countedOrders(scope)}) o
    )
    SELECT period, "currency" AS currency, day, GROUPING(day)::int AS is_total, count(*)::int AS orders,
           sum("netSales" + "discounts") AS gross, sum("discounts") AS discounts, sum("netSales") AS net_sales,
           sum("total") AS total, sum("refunded") AS refunded
    FROM o
    GROUP BY GROUPING SETS ((period, "currency", day), (period, "currency"))
    ORDER BY "currency", day NULLS FIRST`, exVat(scope, range, timeZone)]);
  const byCurrency = new Map<string, SalesCurrency>();
  for (const r of rows) {
    let c = byCurrency.get(r.currency);
    if (!c) {
      const v = vat.get(r.currency) ?? { netExVat: null, exVatFrom: null, exVatMissing: 0 };
      byCurrency.set(r.currency, (c = { currency: r.currency, totals: ZERO, previous: ZERO, days: [], ...v }));
    }
    if (r.period === "prev") {
      if (r.is_total) c.previous = totals(r);
    } else if (r.is_total) c.totals = totals(r);
    else c.days.push({ day: r.day!.toISOString().slice(0, 10), ...totals(r) });
  }
  const unread = unreadDays(stores, range, timeZone);
  return {
    currencies: [...byCurrency.values()],
    unread,
    comparable: !missed(unread, range, timeZone).length && !unreadDays(stores, before, timeZone).length,
  };
}
