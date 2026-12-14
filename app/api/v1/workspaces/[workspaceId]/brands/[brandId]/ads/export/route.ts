import { fromAccessError } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { badExport, csvResponse, exportAllowed, tooManyExports } from "@/server/api/csv-export";
import { toXlsx, xlsxResponse } from "@/server/api/xlsx";
import { ADS_MAX_DAYS, adsDaysExportRows, adsExportRows, DAYS_EXPORT_COLUMNS, EXPORT_COLUMNS } from "@/server/data/ads-read";
import { ADSET_EXPORT_COLUMNS, adSetExportRows } from "@/server/data/ads-adsets";
import { prisma } from "@/server/db/prisma";
import { askedAds, badRange, liveAds, parseDayRange } from "@/server/data/sources";
import { toCsv } from "@/shared";

/**
 * The ads table for `?from&to` as `?format=xlsx|csv`: one row per campaign day, numbers as numbers; `view=days` the
 * Days table instead (one row per day and currency, ads-read adsDaysExportRows); `view=adsets` one row per Meta ad set
 * day (ads-adsets adSetExportRows); `platform` for one platform's. Connected ad accounts only (ads-read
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
    if (view !== "campaigns" && view !== "days" && view !== "adsets") return badExport("view must be campaigns, days or adsets");
    const range = parseDayRange(q, ADS_MAX_DAYS);
    if (!range) return badRange(ADS_MAX_DAYS);
    if (!(await exportAllowed(scope.userId))) return tooManyExports();
    const live = askedAds(await liveAds(scope), q);
    const kind = {
      campaigns: { rows: adsExportRows, columns: EXPORT_COLUMNS, sheet: "Ads", prefix: "" },
      days: { rows: adsDaysExportRows, columns: DAYS_EXPORT_COLUMNS, sheet: "Ads days", prefix: "days-" },
      adsets: { rows: adSetExportRows, columns: ADSET_EXPORT_COLUMNS, sheet: "Ad sets", prefix: "adsets-" },
    }[view];
    const rows = await kind.rows(scope, range, live);
    await prisma.auditEvent.create({
      data: { workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action: "ads.export", entityType: "Brand", entityId: scope.brandId, metadata: { format, ...(view !== "campaigns" ? { view } : {}), ...range, rows: rows.length } },
    });
    const name = `ads-${kind.prefix}${range.from}-${range.to}`;
    return format === "xlsx" ? xlsxResponse(toXlsx(kind.sheet, kind.columns, rows), `${name}.xlsx`) : csvResponse(toCsv(kind.columns, rows), `${name}.csv`);
  } catch (error) {
    return fromAccessError(error);
  }
}
