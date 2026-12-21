import { fromAccessError } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { badExport, csvResponse, exportAllowed, tooManyExports } from "@/server/api/csv-export";
import { toXlsxBook, xlsxResponse, type XlsxSheet } from "@/server/api/xlsx";
import { adsDaysExportRows, adsExportRows, DAYS_EXPORT_COLUMNS, EXPORT_COLUMNS, exportColumns } from "@/server/data/ads-read";
import { ADSET_EXPORT_COLUMNS, ADSET_TOTAL_COLUMNS, adSetExportRows, adSetTotalRows } from "@/server/data/ads-adsets";
import { keptAdSetReach } from "@/server/services/ads-reach";
import { prisma } from "@/server/db/prisma";
import { askedAds, badRange, liveAds, parseDayRange } from "@/server/data/sources";
import { REPORT_MAX_DAYS, toCsv } from "@/shared";

/**
 * The ads table for `?from&to` as `?format=xlsx|csv`: one row per campaign day, numbers as numbers; `view=days` the
 * Days table instead (one row per day and currency, ads-read adsDaysExportRows); `view=adsets` the Meta ad sets: in
 * Excel two sheets, totals per ad set over the range (with the reach the Ads tab kept, never a live read) then one row
 * per ad set day; as CSV the day rows, and `view=adset-totals` the totals alone. `platform` for one platform's. Add to
 * carts and Payment info only when Meta is in the export (owner, 2026-12-14). Connected ad accounts only (ads-read
 * header). Excel cells carry number and date formats; CSV has ISO days and plain numbers. Shares the 20-an-hour export
 * allowance. The filename is built only from the validated days.
 */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "ads.read");
    if (scope instanceof Response) return scope;
    const q = new URL(request.url).searchParams;
    const format = q.get("format");
    if (format !== "xlsx" && format !== "csv") return badExport("format must be xlsx or csv");
    const view = q.get("view") ?? "campaigns";
    if (view !== "campaigns" && view !== "days" && view !== "adsets" && view !== "adset-totals") return badExport("view must be campaigns, days, adsets or adset-totals");
    const range = parseDayRange(q, REPORT_MAX_DAYS);
    if (!range) return badRange(REPORT_MAX_DAYS);
    if (!(await exportAllowed(scope.userId))) return tooManyExports();
    const live = askedAds(await liveAds(scope), q);
    const withMeta = !!live.META?.externalIds.length;
    const totals = async (): Promise<XlsxSheet> => ({ name: "Ad set totals", columns: ADSET_TOTAL_COLUMNS, rows: await adSetTotalRows(scope, range, live, await keptAdSetReach(scope, range)) });
    const byDay = async (name: string): Promise<XlsxSheet> => ({ name, columns: ADSET_EXPORT_COLUMNS, rows: await adSetExportRows(scope, range, live) });
    // The sheets this export writes; a CSV is the first one. The audited row count is the most detailed sheet's.
    const sheets: XlsxSheet[] =
      view === "campaigns" ? [{ name: "Ads", columns: exportColumns(EXPORT_COLUMNS, withMeta), rows: await adsExportRows(scope, range, live) }]
      : view === "days" ? [{ name: "Ads days", columns: exportColumns(DAYS_EXPORT_COLUMNS, withMeta), rows: await adsDaysExportRows(scope, range, live) }]
      : view === "adset-totals" ? [await totals()]
      : format === "xlsx" ? [await totals(), await byDay("Ad sets by day")]
      : [await byDay("Ad sets")];
    const rows = sheets[sheets.length - 1].rows.length;
    await prisma.auditEvent.create({
      data: { workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action: "ads.export", entityType: "Brand", entityId: scope.brandId, metadata: { format, ...(view !== "campaigns" ? { view } : {}), ...range, rows } },
    });
    const name = `ads-${view === "campaigns" ? "" : `${view}-`}${range.from}-${range.to}`;
    return format === "xlsx" ? xlsxResponse(toXlsxBook(sheets), `${name}.xlsx`) : csvResponse(toCsv(sheets[0].columns, sheets[0].rows), `${name}.csv`);
  } catch (error) {
    return fromAccessError(error);
  }
}
