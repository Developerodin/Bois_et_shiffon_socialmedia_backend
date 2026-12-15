import { brandedPages } from "@/server/services/search-sources";
import { googleLandings } from "@/server/services/site-analytics";
import type { LandingRow } from "@/server/data/google-analytics";
import { BRANDED_MIN_CLICKS, BRANDED_SHARE, SEARCH_BRANDED_SINCE, type BrandedRevenueDto, type BrandedRevenuePart, type DateRange } from "@/shared";

/** Fewer than this share of the visits landing on a page Search Console knows: not the same website. */
const SAME_SITE = 0.5;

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
 * which search a sale came from. Null: the pages don't match, so the two aren't the same website. Ceiling: the same path on
 * two hosts of a domain property is one page (Analytics' landing page has no host).
 */
export function splitRevenue(pages: readonly { page: string; branded: boolean; clicks: number }[], landings: { total: Omit<LandingRow, "page">; rows: readonly LandingRow[] }) {
  const clicks = new Map<string, { branded: number; all: number }>();
  for (const p of pages) {
    const path = pathOf(p.page);
    if (path === null) continue;
    const c = clicks.get(path) ?? { branded: 0, all: 0 };
    clicks.set(path, { branded: c.branded + (p.branded ? p.clicks : 0), all: c.all + p.clicks });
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
    const enough = c && c.all >= BRANDED_MIN_CLICKS ? c : null;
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
  const { revenue, purchases } = landings.total;
  branded.revenue = cents(branded.revenue);
  nonBranded.revenue = cents(nonBranded.revenue);
  // The rest of the total, so the three always add up to what Analytics says.
  const unknown = { revenue: cents(revenue - branded.revenue - nonBranded.revenue), purchases: purchases - branded.purchases - nonBranded.purchases, pages: mixed };
  return { total: { revenue, purchases }, branded, nonBranded, unknown };
}

/** For people who may see sales (the route checks crm.read). Both reads cover the same days, from the first Google splits. */
export async function brandedRevenue(scope: { workspaceId: string; brandId: string; userId: string }, range: DateRange): Promise<BrandedRevenueDto> {
  if (range.to < SEARCH_BRANDED_SINCE) return { why: "no-split", report: null };
  const days = { from: range.from < SEARCH_BRANDED_SINCE ? SEARCH_BRANDED_SINCE : range.from, to: range.to };
  const [pages, landings] = await Promise.all([brandedPages(scope, days), googleLandings(scope, days)]);
  if (!pages || !landings) return { why: "not-set-up", report: null };
  if (!pages.length) return { why: "no-split", report: null };
  const split = splitRevenue(pages, landings);
  return split ? { why: null, report: { ...days, currency: landings.currency, ...split } } : { why: "different-sites", report: null };
}
