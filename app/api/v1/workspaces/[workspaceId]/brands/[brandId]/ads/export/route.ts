import { fromAccessError } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { badExport, csvResponse, exportAllowed, tooManyExports } from "@/server/api/csv-export";
import { toXlsx, xlsxResponse } from "@/server/api/xlsx";
import { ADS_MAX_DAYS, adsDaysExportRows, adsExportRows, DAYS_EXPORT_COLUMNS, EXPORT_COLUMNS } from "@/server/data/ads-read";
import { prisma } from "@/server/db/prisma";
import { askedAds, badRange, liveAds, parseDayRange } from "@/server/data/sources";
import { toCsv } from "@/shared";

/**
 * The ads table for `?from&to` as `?format=xlsx|csv`: one row per campaign day, numbers as numbers; `view=days` the
 * Days table instead (one row per day and currency, ads-read adsDaysExportRows); `platform` for one platform's. Connected ad accounts only (ads-read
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
    if (view !== "campaigns" && view !== "days") return badExport("view must be campaigns or days");
    const range = parseDayRange(q, ADS_MAX_DAYS);
    if (!range) return badRange(ADS_MAX_DAYS);
    if (!(await exportAllowed(scope.userId))) return tooManyExports();
    const live = askedAds(await liveAds(scope), q);
    const days = view === "days";
    const rows = days ? await adsDaysExportRows(scope, range, live) : await adsExportRows(scope, range, live);
    const columns = days ? DAYS_EXPORT_COLUMNS : EXPORT_COLUMNS;
    await prisma.auditEvent.create({
      data: { workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action: "ads.export", entityType: "Brand", entityId: scope.brandId, metadata: { format, ...(days ? { view } : {}), ...range, rows: rows.length } },
    });
    const name = `ads-${days ? "days-" : ""}${range.from}-${range.to}`;
    return format === "xlsx" ? xlsxResponse(toXlsx(days ? "Ads days" : "Ads", columns, rows), `${name}.xlsx`) : csvResponse(toCsv(columns, rows), `${name}.csv`);
  } catch (error) {
    return fromAccessError(error);
  }
}
