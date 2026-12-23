import { savedSearchAi } from "@/server/data/analytics-days";
import { fetchBrandedPages, fetchSearchAi, fetchSearchSources, SearchConsoleError } from "@/server/data/search-console";
import { firstIncompleteOf } from "@/server/data/sources";
import { prisma } from "@/server/db/prisma";
import { cachedRead } from "@/server/db/read-cache";
import { getTransient, putTransient } from "@/server/db/transient";
import { AdsPickerError, brandReadLimit, refusedLogin } from "@/server/integrations/ads-picker";
import { ProviderError } from "@/server/integrations/providers";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";
import { loginProblem, problemOf } from "@/server/services/reconnect-needed";
import type { AccountProblemId, DateRange, SearchAiDto, SearchSourcesDto } from "@/shared";

/** How the route names it in its problem responses (adsProblem). */
export const SEARCH_SOURCES = { label: "Search Console", slug: "search-console" };
const TTL_MS = 60 * 60_000;

type Scope = { workspaceId: string; brandId: string };
/** The brand's chosen Search Console site. */
const chosenSource = (scope: Scope) =>
  prisma.dataSource.findFirst({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "SEARCH_CONSOLE", status: { not: "OFF" } },
    select: { externalId: true, connectionId: true, settings: true },
  });

/** Where liveSite keeps an answer. */
const liveKey = (what: string, scope: Scope, siteUrl: string, range: DateRange) => `read:${what}:${scope.brandId}:${siteUrl}:${range.from}:${range.to}`;

/**
 * `load` on the brand's chosen Search Console site, live and kept an hour per site and range (Google itself is about two
 * days behind); null: no site chosen. Live rather than stored: a few cheap calls for any range, and no table. Upgrade
 * path: SearchDay rows with these as dimensions.
 */
async function liveSite<T>(scope: Scope, what: string, range: DateRange, load: (token: string, siteUrl: string, firstIncomplete?: string) => Promise<T>): Promise<{ v: T } | null> {
  const source = await chosenSource(scope);
  if (!source) return null;
  const conn = source.connectionId
    ? await prisma.integrationConnection.findFirst({ where: { id: source.connectionId, workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "GOOGLE", status: { not: "REVOKED" } } })
    : null;
  if (!conn) throw new ReconnectNeeded("Google isn't connected");
  const v = await cachedRead(liveKey(what, scope, source.externalId, range), TTL_MS, async () => {
    await brandReadLimit(`${what}:${scope.brandId}`, SEARCH_SOURCES.label);
    const token = await accessToken(conn);
    try {
      return await load(token, source.externalId, firstIncompleteOf(source.settings));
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
  const read = await liveSite(scope, "search-sources", range, (token, site, counting) => fetchSearchSources(token, site, range, undefined, counting));
  return read ? { hasSite: true, ...read.v } : { hasSite: false, branded: null, sources: [] };
}

/** Clicks per page, branded or not; null: no site chosen. */
export async function brandedPages(scope: Scope, range: DateRange) {
  return (await liveSite(scope, "search-branded-pages", range, (token, site) => fetchBrandedPages(token, site, range)))?.v ?? null;
}

const AI_READ = "search-ai2";
/** How long a failed AI read is remembered: saved numbers then come at once, and an outage doesn't use up the hour's reads. */
const DOWN_MS = 5 * 60_000;
type Stored = NonNullable<SearchAiDto["stored"]>;
/** The failure as remembered: `message` and `status` are an AdsPickerError's own. */
type Down = { stored: Stored; message?: string; status?: number; problem?: AccountProblemId };
/** It again, for days we have none of. */
const failedAgain = ({ stored, message, status, problem }: Down) =>
  stored.why === "login" ? new ReconnectNeeded("Google can't be read", problem) : new AdsPickerError(message ?? "Search Console didn't answer. Try again in a minute.", status ?? 502, problem);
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
 * (analytics-days.ts), if there are any; without them, and whenever they can't be read either, Google's own error. While a
 * failure is remembered Google isn't asked for any days; those it answered this hour are still shown as live.
 */
export async function searchAi(scope: Scope, range: DateRange, { saved = false } = {}): Promise<SearchAiDto> {
  const live = async () => {
    const read = await liveSite(scope, AI_READ, range, (token, site) => fetchSearchAi(token, site, range));
    return { hasSite: !!read, report: read?.v ?? null };
  };
  const source = saved ? await chosenSource(scope) : null;
  if (!source) return live();
  const fromSaved = async (stored: Stored): Promise<SearchAiDto | null> => {
    const report = await savedSearchAi(scope, source.externalId, range, firstIncompleteOf(source.settings)).catch((e: unknown) => {
      console.error("[search-ai] saved days not read", scope.brandId, (e as Error)?.name ?? null, (e as { code?: string })?.code ?? null);
      return null;
    });
    return report && { hasSite: true, stored, report };
  };
  // The connection's last change is in the key: Google is asked again at once after a reconnect.
  const conn = source.connectionId ? await prisma.integrationConnection.findUnique({ where: { id: source.connectionId }, select: { updatedAt: true, status: true } }) : null;
  const downKey = `read:search-ai-down:${scope.brandId}:${source.externalId}:${conn?.updatedAt.getTime() ?? ""}`;
  const down = await getTransient<Down>(downKey).catch(() => null);
  if (down) {
    // As liveSite: a disconnected login's kept answers don't count.
    const kept = conn && conn.status !== "REVOKED" ? await getTransient<{ v: SearchAiDto["report"] }>(liveKey(AI_READ, scope, source.externalId, range)).catch(() => null) : null;
    if (kept) return { hasSite: true, report: kept.v };
    const answer = await fromSaved(down.stored);
    if (answer) return answer;
    throw failedAgain(down);
  }
  try {
    return await live();
  } catch (e) {
    const stored = storedWhy(e);
    if (!stored) throw e;
    const failure: Down = { stored, problem: problemOf(e), ...(e instanceof AdsPickerError && { message: e.message, status: e.status }) };
    await putTransient(downKey, failure, DOWN_MS).catch(() => {});
    const answer = await fromSaved(stored);
    if (answer) return answer;
    throw e;
  }
}
