import { savedSearchAi } from "@/server/data/analytics-days";
import { fetchBrandedPages, fetchSearchAi, fetchSearchSources, SearchConsoleError } from "@/server/data/search-console";
import { prisma } from "@/server/db/prisma";
import { cachedRead } from "@/server/db/read-cache";
import { getTransient, putTransient } from "@/server/db/transient";
import { AdsPickerError, brandReadLimit, refusedLogin } from "@/server/integrations/ads-picker";
import { ProviderError } from "@/server/integrations/providers";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";
import { loginProblem, problemOf } from "@/server/services/reconnect-needed";
import type { DateRange, SearchAiDto, SearchSourcesDto } from "@/shared";

/** How the route names it in its problem responses (adsProblem). */
export const SEARCH_SOURCES = { label: "Search Console", slug: "search-console" };
const TTL_MS = 60 * 60_000;

type Scope = { workspaceId: string; brandId: string };
/** The brand's chosen Search Console site. */
const chosenSource = (scope: Scope) =>
  prisma.dataSource.findFirst({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "SEARCH_CONSOLE", status: { not: "OFF" } },
    select: { externalId: true, connectionId: true },
  });

/**
 * `load` on the brand's chosen Search Console site, live and kept an hour per site and range (Google itself is about two
 * days behind); null: no site chosen. Live rather than stored: a few cheap calls for any range, and no table. Upgrade
 * path: SearchDay rows with these as dimensions.
 */
async function liveSite<T>(scope: Scope, what: string, range: DateRange, load: (token: string, siteUrl: string) => Promise<T>): Promise<{ v: T } | null> {
  const source = await chosenSource(scope);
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

/** How long a failed AI read is remembered: saved numbers then come at once, and an outage doesn't use up the hour's reads. */
const DOWN_MS = 5 * 60_000;
type Stored = NonNullable<SearchAiDto["stored"]>;
/** Why Google couldn't be read, as people are told; null: not a reason for saved numbers (our own limit, a bug). */
function storedWhy(e: unknown): Stored | null {
  const problem = problemOf(e);
  if (problem === "ours") return { why: "other" };
  const cause = problem && { cause: problem };
  if (e instanceof ReconnectNeeded) return { why: "login", ...cause };
  if (e instanceof AdsPickerError && e.status === 429) return null;
  if (e instanceof AdsPickerError && e.status === 409) return { why: "permission", ...cause };
  if (problem === "provider-down" || problem === "provider-busy") return { why: "no-answer" };
  return e instanceof AdsPickerError || e instanceof ProviderError ? { why: "other" } : null;
}

/**
 * The site in Google's generative AI results, live. `saved`: when Google can't be read, the saved days instead
 * (analytics-days.ts), if there are any; without them, and whenever they can't be read either, Google's own error.
 */
export async function searchAi(scope: Scope, range: DateRange, { saved = false } = {}): Promise<SearchAiDto> {
  const live = async () => {
    const read = await liveSite(scope, "search-ai2", range, (token, site) => fetchSearchAi(token, site, range));
    return { hasSite: !!read, report: read?.v ?? null };
  };
  const source = saved ? await chosenSource(scope) : null;
  if (!source) return live();
  const fromSaved = async (stored: Stored | null): Promise<SearchAiDto | null> => {
    const report = stored && (await savedSearchAi(scope, source.externalId, range).catch((e: unknown) => {
      console.error("[search-ai] saved days not read", scope.brandId, (e as Error)?.name ?? null, (e as { code?: string })?.code ?? null);
      return null;
    }));
    return report && { hasSite: true, stored, report };
  };
  // The connection's last change is in the key: Google is asked again at once after a reconnect.
  const conn = source.connectionId ? await prisma.integrationConnection.findUnique({ where: { id: source.connectionId }, select: { updatedAt: true } }) : null;
  const down = `read:search-ai-down:${scope.brandId}:${source.externalId}:${conn?.updatedAt.getTime() ?? ""}`;
  const known = await fromSaved(await getTransient<Stored>(down).catch(() => null));
  if (known) return known;
  try {
    return await live();
  } catch (e) {
    const why = storedWhy(e);
    const answer = await fromSaved(why);
    if (!answer) throw e;
    await putTransient(down, why, DOWN_MS).catch(() => {});
    return answer;
  }
}
