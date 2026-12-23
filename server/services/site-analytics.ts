import type { IntegrationConnection } from "@prisma/client";
import { ANALYTICS_SCOPE, GoogleAnalyticsError, listProperties, readGoogleLandings, readSiteAnalytics, readSiteStart } from "@/server/data/google-analytics";
import { webOrders } from "@/server/data/sales-read";
import { addDays, endingBy, zoneToday } from "@/server/data/sources";
import { prisma } from "@/server/db/prisma";
import { cachedRead } from "@/server/db/read-cache";
import { getTransient, putTransient } from "@/server/db/transient";
import { AdsPickerError, adsPickerLimit, brandReadLimit, refusedLogin } from "@/server/integrations/ads-picker";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";
import { loginProblem } from "@/server/services/reconnect-needed";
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
const START_TTL_MS = 24 * 60 * 60_000;
const READS_PER_MIN = 20;
const META_CAMPAIGNS = 200; // ponytail: the latest 200 names go to Google with the report; older ones stay in Google's channel
const choiceKey = (brandId: string) => `site-analytics:property:${brandId}`;

/** This brand's Google connection, still connected; any other id is "not found", never "forbidden". */
async function connection(scope: Scope, id: string) {
  return prisma.integrationConnection.findFirst({
    where: { id, workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "GOOGLE", status: { not: "REVOKED" } },
  });
}

/** The brand's chosen website while a working Google login reads it; null: none, or to be chosen again through one that works. */
export async function readSite(brandId: string) {
  const choice = await getTransient<Choice>(choiceKey(brandId));
  return choice && (await prisma.integrationConnection.count({ where: { id: choice.connectionId, brandId, status: "ACTIVE" } })) ? choice : null;
}

/** `read` with the connection's token, Google's refusals turned into our own words. */
async function live<T>(scope: Scope, conn: IntegrationConnection, read: (token: string) => Promise<T>): Promise<T> {
  await adsPickerLimit(`site-analytics:${scope.brandId}:${scope.userId}`, READS_PER_MIN, SITE_ANALYTICS.label);
  if (!conn.scopes.includes(ANALYTICS_SCOPE)) throw new AdsPickerError("Reconnect Google and allow Google Analytics.", 409, "google-scope-missing");
  const token = await accessToken(conn).catch(refusedLogin(conn));
  try {
    return await read(token);
  } catch (e) {
    if (!(e instanceof GoogleAnalyticsError)) throw e;
    if (e.reason === "reconnect") throw new ReconnectNeeded("Google's access expired", loginProblem(conn.provider));
    if (e.reason === "permission") throw new AdsPickerError("This Google login can't read that Google Analytics property any more. Choose another, or reconnect Google.", 409, e.problem);
    if (e.reason === "rate_limited") throw new AdsPickerError("Google Analytics is busy. Try again later.", 503, "provider-busy");
    throw new AdsPickerError("Google Analytics didn't answer. Try again in a minute.", 502, e.problem);
  }
}

export async function listSiteProperties(scope: Scope, connectionId: string): Promise<SitePropertiesDto> {
  const conn = await connection(scope, connectionId);
  if (!conn) throw new AdsPickerError("Google connection not found", 404);
  const [properties, choice] = [await live(scope, conn, listProperties), await readSite(scope.brandId)];
  return { properties, chosen: choice?.propertyId ?? null, chosenName: choice?.name ?? null };
}

/** The property must be in the login's live list; its name comes from Google, never from the request. */
export async function chooseSiteProperty(scope: Scope, body: ChooseSitePropertyBody): Promise<{ id: string; name: string }> {
  const conn = await connection(scope, body.connectionId);
  if (!conn) throw new AdsPickerError("Google connection not found", 404);
  const property = (await live(scope, conn, listProperties)).find((p) => p.id === body.propertyId);
  if (!property) throw new AdsPickerError("This Google login can't read that property.", 400);
  await putTransient(choiceKey(scope.brandId), { connectionId: conn.id, propertyId: property.id, name: property.name } satisfies Choice, FOREVER_MS);
  await prisma.auditEvent.create({
    data: {
      workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId,
      action: "analytics.property.chosen", entityType: "IntegrationConnection", entityId: conn.id, metadata: { propertyId: property.id, name: property.name },
    },
  });
  return { id: property.id, name: property.name };
}

/** An order or checkout page's path names one customer's order: cut for people without crm.read. */
const withoutOrder = (path: string) => path.replace(/\/(orders|checkouts)\/.+$/, "/$1/…");

/** Purchases and revenue are the shop's sales: left out (null) for people without crm.read. */
export function withoutSales(r: SiteAnalytics): SiteAnalytics {
  const figures = (f: SiteFigures): SiteFigures => ({ ...f, purchases: null, revenue: null });
  const rows = (list: SiteRow[]) => list.map((x) => ({ ...x, purchases: null, revenue: null }));
  return {
    ...r, totals: figures(r.totals), previous: figures(r.previous), days: r.days.map((d) => ({ ...d, purchases: null, revenue: null })),
    channels: rows(r.channels), pages: rows(r.pages).map((p) => ({ ...p, name: withoutOrder(p.name) })), countries: rows(r.countries), devices: rows(r.devices), steps: null, webOrders: null,
  };
}

/** Names of the brand's Meta campaigns, the latest first: Meta's ads carry them in their links. A link keeps the name its ad was published with, so a campaign renamed before we first read it isn't recognised. */
const metaCampaigns = async (scope: Scope) =>
  (await prisma.adDay.groupBy({ by: ["campaignName"], where: { workspaceId: scope.workspaceId, brandId: scope.brandId, platform: "META", campaignName: { not: "" } }, orderBy: { _max: { day: "desc" } }, take: META_CAMPAIGNS })).map((c) => c.campaignName);

/** What visits from Google's unpaid results earned per landing page over the report's days (`range`), cached as the report; null: no property chosen. Sales figures: the caller checks crm.read. */
export async function googleLandings(scope: Scope, asked: DateRange) {
  const choice = await getTransient<Choice>(choiceKey(scope.brandId));
  if (!choice) return null;
  const conn = await connection(scope, choice.connectionId);
  if (!conn) throw new ReconnectNeeded("Google isn't connected");
  const { range } = await wholeDays(scope, conn, choice.propertyId, asked);
  const read = await cachedRead(`read:google-landings2:${scope.brandId}:${choice.propertyId}:${range.from}:${range.to}`, REPORT_TTL_MS, async () => {
    await brandReadLimit(`site-analytics:${scope.brandId}`, SITE_ANALYTICS.label);
    return live(scope, conn, (token) => readGoogleLandings(token, choice.propertyId, range));
  });
  return { ...read, range };
}

/**
 * Where the property's data starts, and its zone: read once a day. A failed read is null (tried again
 * after 15 minutes) and never costs the page its figures: only the comparison, which can't be checked then.
 */
const siteStart = (scope: Scope, conn: IntegrationConnection, propertyId: string) =>
  cachedRead(`read:site-start:${scope.brandId}:${propertyId}`, REPORT_TTL_MS, () =>
    cachedRead(`read:site-start-day:${scope.brandId}:${propertyId}`, START_TTL_MS, async () => {
      await brandReadLimit(`site-analytics:${scope.brandId}`, SITE_ANALYTICS.label);
      return live(scope, conn, (token) => readSiteStart(token, propertyId));
    }).catch(() => null));

/** The days asked for, ending yesterday in the property's own zone when that is known. */
async function wholeDays(scope: Scope, conn: IntegrationConnection, propertyId: string, asked: DateRange) {
  const start = await siteStart(scope, conn, propertyId);
  return { start, range: start?.timeZone ? endingBy(asked, addDays(zoneToday(start.timeZone), -1)) : asked };
}

/**
 * The chosen property's report, cached 15 minutes per property and range for everyone who may see the brand (the sales
 * figures are removed per person, after the cache). It ends yesterday in the property's own zone (west of the brand,
 * the brand's yesterday may still be running there), so a part of a day is never compared with a whole one.
 */
export async function siteAnalytics(scope: Scope, asked: DateRange, opts: { crmRead: boolean; manage: boolean }): Promise<SiteAnalyticsDto> {
  const choice = await getTransient<Choice>(choiceKey(scope.brandId));
  if (!choice) return { property: null, report: null };
  const conn = await connection(scope, choice.connectionId);
  if (!conn) throw new ReconnectNeeded("Google isn't connected");
  const { start, range } = await wholeDays(scope, conn, choice.propertyId, asked);
  const read = await cachedRead(`read:site-analytics3:${scope.brandId}:${choice.propertyId}:${range.from}:${range.to}`, REPORT_TTL_MS, async () => {
    await brandReadLimit(`site-analytics:${scope.brandId}`, SITE_ANALYTICS.label);
    return live(scope, conn, async (token) => readSiteAnalytics(token, choice.propertyId, range, new Date(), await metaCampaigns(scope)));
  });
  const report: SiteAnalytics = { ...read, firstDay: start?.firstDay ?? null, webOrders: opts.crmRead ? await webOrders(scope, range, read.timeZone || "UTC") : null };
  return { property: { name: opts.manage ? choice.name : null }, report: opts.crmRead ? report : withoutSales(report) };
}
