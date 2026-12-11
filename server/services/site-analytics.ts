import type { IntegrationConnection } from "@prisma/client";
import { ANALYTICS_SCOPE, GoogleAnalyticsError, listProperties, readSiteAnalytics } from "@/server/data/google-analytics";
import { prisma } from "@/server/db/prisma";
import { cachedRead } from "@/server/db/read-cache";
import { getTransient, putTransient } from "@/server/db/transient";
import { AdsPickerError, adsPickerLimit } from "@/server/integrations/ads-picker";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";
import type { ChooseSitePropertyBody, DateRange, SiteAnalytics, SiteAnalyticsDto, SiteFigures, SitePropertiesDto, SiteRow } from "@/shared";

/**
 * A brand's website numbers from Google Analytics: choosing the property, and its live report. Nothing starts until a
 * person who manages connections has chosen: one Google login often sees other companies' properties.
 * ponytail: the choice is a permanent TransientEntry row, because a DataSource row needs a new DataSourceKind and so a
 * migration. It isn't deleted with the brand (an orphan row holds two ids and a name). Move it to DataSource with the
 * first migration that adds stored daily history.
 */
type Scope = { workspaceId: string; brandId: string; userId: string };
type Choice = { connectionId: string; propertyId: string; name: string };

/** How the routes name it in their problem responses (adsProblem). */
export const SITE_ANALYTICS = { label: "Google Analytics", slug: "google-analytics" };
const FOREVER_MS = 100 * 365 * 86_400_000;
const REPORT_TTL_MS = 15 * 60_000;
const READS_PER_MIN = 20;
const choiceKey = (brandId: string) => `site-analytics:property:${brandId}`;

/** This brand's Google connection, still connected; any other id is "not found", never "forbidden". */
async function connection(scope: Scope, id: string) {
  return prisma.integrationConnection.findFirst({
    where: { id, workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "GOOGLE", status: { not: "REVOKED" } },
  });
}

/** `read` with the connection's token, Google's refusals turned into our own words. */
async function live<T>(scope: Scope, conn: IntegrationConnection, read: (token: string) => Promise<T>): Promise<T> {
  await adsPickerLimit(`site-analytics:${scope.brandId}:${scope.userId}`, READS_PER_MIN, SITE_ANALYTICS.label);
  if (!conn.scopes.includes(ANALYTICS_SCOPE)) throw new AdsPickerError("Reconnect Google and allow Google Analytics.", 409);
  const token = await accessToken(conn);
  try {
    return await read(token);
  } catch (e) {
    if (!(e instanceof GoogleAnalyticsError)) throw e;
    if (e.reason === "reconnect") throw new ReconnectNeeded("Google's access expired");
    if (e.reason === "permission") throw new AdsPickerError("This Google login can't read that Google Analytics property any more. Choose another, or reconnect Google.", 409);
    if (e.reason === "rate_limited") throw new AdsPickerError("Google Analytics is busy. Try again later.", 503);
    throw new AdsPickerError("Google Analytics didn't answer. Try again in a minute.", 502);
  }
}

export async function listSiteProperties(scope: Scope, connectionId: string): Promise<SitePropertiesDto> {
  const conn = await connection(scope, connectionId);
  if (!conn) throw new AdsPickerError("Google connection not found", 404);
  const [properties, choice] = [await live(scope, conn, listProperties), await getTransient<Choice>(choiceKey(scope.brandId))];
  return { properties, chosen: choice?.propertyId ?? null };
}

/** The property must be in the login's live list; its name comes from Google, never from the request. */
export async function chooseSiteProperty(scope: Scope, body: ChooseSitePropertyBody): Promise<{ id: string; name: string }> {
  const conn = await connection(scope, body.connectionId);
  if (!conn) throw new AdsPickerError("Google connection not found", 404);
  const property = (await live(scope, conn, listProperties)).find((p) => p.id === body.propertyId);
  if (!property) throw new AdsPickerError("This Google login can't read that property.", 400);
  await putTransient(choiceKey(scope.brandId), { connectionId: conn.id, propertyId: property.id, name: property.name } satisfies Choice, FOREVER_MS);
  return { id: property.id, name: property.name };
}

/** Purchases and revenue are the shop's sales: left out (null) for people without crm.read. */
export function withoutSales(r: SiteAnalytics): SiteAnalytics {
  const figures = (f: SiteFigures): SiteFigures => ({ ...f, purchases: null, revenue: null });
  const rows = (list: SiteRow[]) => list.map((x) => ({ ...x, purchases: null, revenue: null }));
  return {
    ...r, totals: figures(r.totals), previous: figures(r.previous), days: r.days.map((d) => ({ ...d, purchases: null, revenue: null })),
    channels: rows(r.channels), pages: rows(r.pages), countries: rows(r.countries), devices: rows(r.devices), steps: null,
  };
}

/**
 * The chosen property's report, cached 15 minutes per property and range for everyone who may see the brand (the sales
 * figures are removed per person, after the cache). Two people opening at once may both ask Google: harmless.
 */
export async function siteAnalytics(scope: Scope, range: DateRange, opts: { crmRead: boolean }): Promise<SiteAnalyticsDto> {
  const choice = await getTransient<Choice>(choiceKey(scope.brandId));
  if (!choice) return { property: null, report: null };
  const conn = await connection(scope, choice.connectionId);
  if (!conn) throw new ReconnectNeeded("Google isn't connected");
  const report = await cachedRead(`read:site-analytics:${scope.brandId}:${choice.propertyId}:${range.from}:${range.to}`, REPORT_TTL_MS, () =>
    live(scope, conn, (token) => readSiteAnalytics(token, choice.propertyId, range)),
  );
  return { property: { id: choice.propertyId, name: choice.name }, report: opts.crmRead ? report : withoutSales(report) };
}
