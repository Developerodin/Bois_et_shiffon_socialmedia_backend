import { brandedPages } from "@/server/services/search-sources";
import { googleLandings } from "@/server/services/site-analytics";
import type { LandingRow } from "@/server/data/google-analytics";
import { BRANDED_MIN_CLICKS, BRANDED_SHARE, SEARCH_BRANDED_SINCE, type BrandedRevenueDto, type BrandedRevenuePart, type DateRange } from "@/shared";

/** Fewer than this share of the visits landing on a page Search Console knows: not the same website. */
const SAME_SITE = 0.5;

const hostOf = (host: string) => host.toLowerCase().replace(/^www\./, "");

/** A URL's or a path's path, spelled one way: decoded, no query, no slash at the end. Null for Analytics' "(not set)" and "". */
function pathOf(raw: string): string | null {
  if (!/^(https?:\/\/|\/)/.test(raw) || !URL.canParse(raw, "https://x")) return null;
  const path = new URL(raw, "https://x").pathname;
  let text = path;
  try {
    text = decodeURIComponent(path);
  } catch {
    // Not valid encoding: compared as written.
  }
  return text.replace(/\/+$/, "") || "/";
}

/**
 * Whole pages' real revenue, sorted by who finds the page: never a page's revenue split by a percentage, as nobody knows
 * which search a sale came from. Only Search Console's pages on hosts Analytics saw count (www and bare are one); null:
 * none, or the pages don't match, so the two aren't the same website. Analytics' landing page has no host, so a path
 * with clicks on two of those hosts can't be told apart and goes to `unknown`.
 */
export function splitRevenue(pages: readonly { page: string; branded: boolean; clicks: number }[], landings: { total: Omit<LandingRow, "page">; rows: readonly LandingRow[]; hosts: readonly string[] }) {
  const hosts = new Set(landings.hosts.map(hostOf));
  const clicks = new Map<string, { branded: number; all: number; host: string; several: boolean }>();
  for (const p of pages) {
    const path = pathOf(p.page);
    const host = path === null ? "" : hostOf(new URL(p.page).host);
    if (path === null || !hosts.has(host)) continue;
    const c = clicks.get(path) ?? { branded: 0, all: 0, host, several: false };
    clicks.set(path, { branded: c.branded + (p.branded ? p.clicks : 0), all: c.all + p.clicks, host: c.host, several: c.several || (p.clicks > 0 && c.host !== host) });
  }
  const part = (): BrandedRevenuePart => ({ revenue: 0, purchases: 0, pages: 0 });
  const [branded, nonBranded] = [part(), part()];
  let [known, landed, mixed] = [0, 0, 0];
  for (const row of landings.rows) {
    const path = pathOf(row.page);
    if (path === null) continue;
    landed += row.sessions;
    const c = clicks.get(path);
    if (c) known += row.sessions;
    const enough = c && !c.several && c.all >= BRANDED_MIN_CLICKS ? c : null;
    const into = !enough ? null : enough.branded / enough.all >= BRANDED_SHARE ? branded : (enough.all - enough.branded) / enough.all >= BRANDED_SHARE ? nonBranded : null;
    if (!into) {
      if (row.revenue || row.purchases) mixed++;
      continue;
    }
    into.revenue += row.revenue;
    into.purchases += row.purchases;
    if (row.revenue || row.purchases) into.pages++;
  }
  if (landed && known / landed < SAME_SITE) return null;
  const cents = (v: number) => Math.round(v * 100) / 100;
  const purchases = landings.total.purchases;
  const revenue = cents(landings.total.revenue);
  branded.revenue = cents(branded.revenue);
  nonBranded.revenue = cents(nonBranded.revenue);
  // The rest of the total, so the three always add up to what Analytics says.
  const unknown = { revenue: cents(revenue - branded.revenue - nonBranded.revenue) + 0, purchases: purchases - branded.purchases - nonBranded.purchases, pages: mixed };
  return { total: { revenue, purchases }, branded, nonBranded, unknown };
}

/** For people who may see sales (the route checks crm.read). Both reads cover the same days, from the first Google splits. */
export async function brandedRevenue(scope: { workspaceId: string; brandId: string; userId: string }, range: DateRange): Promise<BrandedRevenueDto> {
  if (range.to < SEARCH_BRANDED_SINCE) return { why: "no-split", report: null };
  const days = { from: range.from < SEARCH_BRANDED_SINCE ? SEARCH_BRANDED_SINCE : range.from, to: range.to };
  const landings = await googleLandings(scope, days);
  const pages = landings && (await brandedPages(scope, landings.range));
  if (!pages || !landings) return { why: "not-set-up", report: null };
  if (!pages.length) return { why: "no-split", report: null };
  const split = splitRevenue(pages, landings);
  return split ? { why: null, report: { ...landings.range, currency: landings.currency, ...split } } : { why: "different-sites", report: null };
}
