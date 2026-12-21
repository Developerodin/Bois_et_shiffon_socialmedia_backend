import { fetchBrandedPages, fetchSearchAi, fetchSearchSources, SearchConsoleError } from "@/server/data/search-console";
import { prisma } from "@/server/db/prisma";
import { cachedRead } from "@/server/db/read-cache";
import { AdsPickerError, brandReadLimit, refusedLogin } from "@/server/integrations/ads-picker";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";
import { loginProblem } from "@/server/services/reconnect-needed";
import type { DateRange, SearchAiDto, SearchSourcesDto } from "@/shared";

/** How the route names it in its problem responses (adsProblem). */
export const SEARCH_SOURCES = { label: "Search Console", slug: "search-console" };
const TTL_MS = 60 * 60_000;

type Scope = { workspaceId: string; brandId: string };

/**
 * `load` on the brand's chosen Search Console site, live and kept an hour per site and range (Google itself is about two
 * days behind); null: no site chosen. Live rather than stored: a few cheap calls for any range, and no table. Upgrade
 * path: SearchDay rows with these as dimensions.
 */
async function liveSite<T>(scope: Scope, what: string, range: DateRange, load: (token: string, siteUrl: string) => Promise<T>): Promise<{ v: T } | null> {
  const source = await prisma.dataSource.findFirst({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "SEARCH_CONSOLE", status: { not: "OFF" } },
    select: { externalId: true, connectionId: true },
  });
  if (!source) return null;
  const conn = source.connectionId
    ? await prisma.integrationConnection.findFirst({ where: { id: source.connectionId, workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "GOOGLE", status: { not: "REVOKED" } } })
    : null;
  if (!conn) throw new ReconnectNeeded("Google isn't connected");
  const v = await cachedRead(`read:${what}:${scope.brandId}:${source.externalId}:${range.from}:${range.to}`, TTL_MS, async () => {
    await brandReadLimit(`${what}:${scope.brandId}`, SEARCH_SOURCES.label);
    const token = await accessToken(conn);
    try {
      return await load(token, source.externalId);
    } catch (e) {
      if (!(e instanceof SearchConsoleError)) throw e;
      if (e.reason === "reconnect") throw new ReconnectNeeded("Google's access expired", loginProblem(conn.provider));
      if (e.reason === "permission") throw new AdsPickerError("This Google login can't read that site in Search Console any more. Choose another, or reconnect Google.", 409, e.problem);
      if (e.reason === "rate_limited") throw new AdsPickerError("Search Console is busy. Try again later.", 503, "provider-busy");
      if (e.refused) throw new AdsPickerError("Google didn't accept this request for your site.", 502, e.problem);
      throw new AdsPickerError("Search Console didn't answer. Try again in a minute.", 502, e.problem);
    }
  }).catch(refusedLogin(conn));
  return { v };
}

/** Branded searches and the other result types (image, Lens, video, news, Discover). */
export async function searchSources(scope: Scope, range: DateRange): Promise<SearchSourcesDto> {
  const read = await liveSite(scope, "search-sources", range, (token, site) => fetchSearchSources(token, site, range));
  return read ? { hasSite: true, ...read.v } : { hasSite: false, branded: null, sources: [] };
}

/** Clicks per page, branded or not; null: no site chosen. */
export async function brandedPages(scope: Scope, range: DateRange) {
  return (await liveSite(scope, "search-branded-pages", range, (token, site) => fetchBrandedPages(token, site, range)))?.v ?? null;
}

/** The site in Google's generative AI results. */
export async function searchAi(scope: Scope, range: DateRange): Promise<SearchAiDto> {
  const read = await liveSite(scope, "search-ai2", range, (token, site) => fetchSearchAi(token, site, range));
  return { hasSite: !!read, report: read?.v ?? null };
}
