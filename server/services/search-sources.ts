import { fetchSearchSources, SearchConsoleError } from "@/server/data/search-console";
import { prisma } from "@/server/db/prisma";
import { cachedRead } from "@/server/db/read-cache";
import { AdsPickerError, brandReadLimit } from "@/server/integrations/ads-picker";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";
import type { DateRange, SearchSourcesDto } from "@/shared";

/** How the route names it in its problem responses (adsProblem). */
export const SEARCH_SOURCES = { label: "Search Console", slug: "search-console" };
const TTL_MS = 60 * 60_000;

/**
 * Branded searches and the other result types of the brand's chosen Search Console site, read live and kept an hour per
 * site and range (Google itself is about two days behind). Live rather than stored: six cheap calls for any range, and
 * no table. Upgrade path, if a trend per day is wanted: SearchDay rows with these as dimensions.
 */
export async function searchSources(scope: { workspaceId: string; brandId: string }, range: DateRange): Promise<SearchSourcesDto> {
  const source = await prisma.dataSource.findFirst({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "SEARCH_CONSOLE", status: { not: "OFF" } },
    select: { externalId: true, connectionId: true },
  });
  if (!source) return { hasSite: false, branded: null, sources: [] };
  const conn = source.connectionId
    ? await prisma.integrationConnection.findFirst({ where: { id: source.connectionId, workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "GOOGLE", status: { not: "REVOKED" } } })
    : null;
  if (!conn) throw new ReconnectNeeded("Google isn't connected");
  const read = await cachedRead(`read:search-sources:${scope.brandId}:${source.externalId}:${range.from}:${range.to}`, TTL_MS, async () => {
    await brandReadLimit(`search-sources:${scope.brandId}`, SEARCH_SOURCES.label);
    const token = await accessToken(conn);
    try {
      return await fetchSearchSources(token, source.externalId, range);
    } catch (e) {
      if (!(e instanceof SearchConsoleError)) throw e;
      if (e.reason === "reconnect") throw new ReconnectNeeded("Google's access expired");
      if (e.reason === "permission") throw new AdsPickerError("This Google login can't read that site in Search Console any more. Choose another, or reconnect Google.", 409);
      if (e.reason === "rate_limited") throw new AdsPickerError("Search Console is busy. Try again later.", 503);
      throw new AdsPickerError("Search Console didn't answer. Try again in a minute.", 502);
    }
  });
  return { hasSite: true, ...read };
}
