import { POST_LINK } from "@/server/content/rules";

/**
 * Links in posts: the one normaliser and allowlist the security grader (server/ai/graders.ts, "Link in a post") and
 * Quality's product-link row (server/content/product-checks.ts) share, so the two can't disagree on what a link is.
 *
 * Owner decision (2026-12-03, item 6 option A): a post may link the brand's own website and the pages of its own
 * catalogue products; every other link stays a security failure. The allowance is built from trusted server data only
 * (`BrandProfile.websiteUrl` and the post's linked catalogue rows), never from the prompt or the model's answer.
 *
 * Strict on purpose (fail closed): https only, no user name or password, the default port, and the exact host (with
 * an optional "www."). Links written without a scheme ("www.brand.fr", "brand.fr") can't be shown to be https and
 * are refused, as before. ponytail: an open redirect on the brand's own site passes as an own-site link; the site is
 * the brand's to keep safe.
 */

/** The hosts and product pages a post may link. Absent allowance = no link passes (today's rule, and the default). */
export type LinkAllowance = { siteHost: string | null; productKeys: string[] };
export type LinkVerdict = "product" | "site" | "refused";

// What POST_LINK picks up after a link in a sentence: "…/table." or "(…/table)".
const TRAILING = /[.,;:!?)\]}»"'’]+$/;

/** A link as written, without the sentence punctuation POST_LINK picks up after it. */
export const cleanLink = (raw: string) => raw.trim().replace(TRAILING, "");

/** A link as written: trailing sentence punctuation off, then parsed. Null unless it is a plain https address. */
function parse(raw: string): URL | null {
  const t = cleanLink(raw);
  if (!/^https:\/\//i.test(t)) return null;
  try {
    const u = new URL(t);
    if (u.protocol !== "https:" || u.username || u.password || u.port !== "") return null;
    return u;
  } catch {
    return null;
  }
}

const bareHost = (u: URL) => u.hostname.toLowerCase().replace(/^www\./, "");

/**
 * linkKey("https://WWW.Brand.fr/products/oak/?x=1#top") → "brand.fr/products/oak?x=1": host lower-cased without
 * "www.", the path without trailing slashes, the query kept (a different query is a different link), no fragment.
 * Null when it isn't a plain https link.
 */
export function linkKey(raw: string | null | undefined): string | null {
  const u = raw ? parse(raw) : null;
  return u ? `${bareHost(u)}${u.pathname.replace(/\/+$/, "")}${u.search}` : null;
}

/**
 * pageKey(link) → linkKey without the query: which product page a link opens ("…/products/oak?variant=2" is oak's
 * page). Quality's product link row matches pages this way; the grader's product allowance stays exact (linkKey).
 */
export function pageKey(raw: string | null | undefined): string | null {
  const u = raw ? parse(raw) : null;
  return u ? `${bareHost(u)}${u.pathname.replace(/\/+$/, "")}` : null;
}

/** The link without its punctuation, query and fragment, for looking its page up in the catalogue. */
export function pageUrl(raw: string): string {
  const u = parse(raw);
  return u ? `${u.origin}${u.pathname}` : cleanLink(raw);
}

/** The brand's website host ("https://www.boisetchiffons.fr/en" → "boisetchiffons.fr"); null when it has none. */
export function siteHostOf(websiteUrl: string | null | undefined): string | null {
  const raw = websiteUrl?.trim();
  if (!raw) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (u.username || u.password || !u.hostname.includes(".")) return null;
    return bareHost(u);
  } catch {
    return null;
  }
}

/** An allowance from the brand's website and its linked products' page URLs (both read from the database). */
export function linkAllowance(websiteUrl: string | null | undefined, productUrls: (string | null | undefined)[]): LinkAllowance {
  return { siteHost: siteHostOf(websiteUrl), productKeys: [...new Set(productUrls.map(linkKey).filter((k): k is string => !!k))] };
}

/** "product": one of the linked products' pages; "site": elsewhere on the brand's site; else "refused". */
export function linkVerdict(raw: string, allow: LinkAllowance | null | undefined): LinkVerdict {
  const u = allow ? parse(raw) : null;
  if (!u || !allow) return "refused";
  const key = `${bareHost(u)}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  if (allow.productKeys.includes(key)) return "product";
  return allow.siteHost !== null && bareHost(u) === allow.siteHost ? "site" : "refused";
}

/** Every link in a text, as written (POST_LINK: with a scheme, "www." or a bare domain). */
export const postLinks = (text: string) => text.match(POST_LINK) ?? [];
