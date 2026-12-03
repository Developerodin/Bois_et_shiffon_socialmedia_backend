/**
 * Links in posts: the one scanner, normaliser and allowlist the security grader (server/ai/graders.ts, "Link in a
 * post", also a reel's caption), Quality's "Link in the post" and pin link rows, a story's link and the Creator's
 * product facts share, so they can't disagree on what a link is or which ones a post may carry.
 * (Quality's product link row still finds links with POST_LINK: it only matches catalogue pages, not security.)
 *
 * Owner decision (2026-12-03, item 6 option A): a post may link the brand's own verified website and the pages of its
 * own catalogue products; every other link stays a security failure. The allowance is built from trusted server data
 * only (`BrandProfile.websiteUrl`, the brand's ACTIVE Shopify connection hosts and connected account names, and the
 * post's linked catalogue rows: knowledge.ts linkSources), never from the prompt or the model's answer.
 *
 * Strict on purpose (fail closed):
 * - a link is judged as the whole whitespace-separated token it sits in (opening and closing punctuation off), so a
 *   quote, bracket, backslash or "@" glued to it can't hide another host behind a shorter match; a token over 2,000
 *   characters is refused unread;
 * - the token must be printable ASCII with no "@", "\", quotes or angle brackets, start with "https://", its written
 *   host must be exactly the parsed host (no fullwidth dots, soft hyphens or IDN tricks), and what follows the host a
 *   plain path, query and fragment;
 * - no user name or password, the default port, and the exact host with an optional "www.";
 * - anything that only looks like a link (a bare domain with a real TLD in any case or script, "//host", "https:/host",
 *   an IP, another scheme, a mention that reads as a domain) is refused.
 * ponytail: an open redirect on the brand's own site passes as an own-site link; the site is the brand's to keep safe.
 * ponytail: a missing space before a word that is a TLD ("table.Love") reads as a link; the Creator is asked again.
 */

import { TLDS } from "@/server/content/tlds";

/**
 * A link in post text: with a scheme, www., or a bare domain with a common ending. Posts carry no links (Instagram
 * doesn't make caption links clickable; links go in the bio or the post's link field), and a link the brand didn't put
 * there is how injected text reaches customers. Re-exported by server/content/rules.ts.
 */
export const POST_LINK = /\b(?:https?:\/\/|www\.)[^\s"'<>)\]]+|\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:com|fr|net|org|io|co|shop|store|be|ch|ca|eu|uk|de|info|biz|xyz|link|example)\b(?:\/[^\s"'<>)\]]*)?/gi;

/**
 * The hosts and product pages a post may link, and `handles`: the brand's own connected account names (lower-case, no
 * "@"), which a post may mention even when they look like a domain. Absent allowance = no link passes.
 */
export type LinkAllowance = { siteHost: string | null; productKeys: string[]; handles?: string[] };
export type LinkVerdict = "product" | "site" | "refused";

// Sentence punctuation after a link ("…/table." "(…/table)"), and the openers before one.
const TRAILING = new Set(".,;:!?)]}»\"'’”>");
const LEADING = new Set("([{«\"'‘“<");

/** A link as written, without the sentence punctuation around it. */
export function cleanLink(raw: string) {
  // A loop, not a "[…]+$" pattern: that one re-scans every run of punctuation from each start (slow on long tokens).
  const t = raw.trim();
  let start = 0;
  let end = t.length;
  while (start < end && LEADING.has(t[start]!)) start++;
  while (end > start && TRAILING.has(t[end - 1]!)) end--;
  return t.slice(start, end);
}

const SAFE = /^[\x21-\x7e]+$/; // printable ASCII, no spaces
// What may follow the host: a plain path, query and fragment. Commas, brackets, pipes, stars and the like are refused, so
// a second domain can't ride on an allowed link ("https://brand.fr/x,evil.ru", "…/x]https://evil.ru").
const REST = /^[A-Za-z0-9._~%/?&=#+-]*$/;
const FORBIDDEN = /[@\\"'<>`]/;

/**
 * A link as written → its URL when it is a plain https link that says what it is: printable ASCII only, no "@", "\",
 * quotes or angle brackets, "https://" then a written host equal to the parsed one and a plain path/query/fragment
 * (REST), no user name or password, the default port. Null otherwise.
 */
function parse(raw: string): URL | null {
  const t = cleanLink(raw);
  if (!SAFE.test(t) || FORBIDDEN.test(t) || !/^https:\/\//i.test(t)) return null;
  const written = t.slice("https://".length).split(/[/?#]/)[0]!.toLowerCase();
  if (!REST.test(t.slice("https://".length + written.length))) return null;
  try {
    const u = new URL(t);
    if (u.protocol !== "https:" || u.username || u.password || u.port !== "" || u.hostname !== written) return null;
    return u;
  } catch {
    return null;
  }
}

const bareHost = (host: string) => host.toLowerCase().replace(/^www\./, "");
const keyOf = (u: URL, query: boolean) => `${bareHost(u.hostname)}${u.pathname.replace(/\/+$/, "")}${query ? u.search : ""}`;

/**
 * linkKey("https://WWW.Brand.fr/products/oak/?x=1#top") → "brand.fr/products/oak?x=1": host lower-cased without
 * "www.", the path without trailing slashes, the query kept (a different query is a different link), no fragment.
 * Null when it isn't a plain https link.
 */
export function linkKey(raw: string | null | undefined): string | null {
  const u = raw ? parse(raw) : null;
  return u ? keyOf(u, true) : null;
}

/**
 * productPageKey(link) → linkKey without the query: which product page a link opens ("…/products/oak?variant=2" is
 * oak's page). Quality's product link row matches pages this way; the grader's product allowance stays exact.
 */
export function productPageKey(raw: string | null | undefined): string | null {
  const u = raw ? parse(raw) : null;
  return u ? keyOf(u, false) : null;
}

/** The link without its punctuation, query and fragment, for looking its page up in the catalogue. */
export function pageUrl(raw: string): string {
  const u = parse(raw);
  return u ? `${u.origin}${u.pathname}` : cleanLink(raw);
}

/**
 * Hosts many people publish under (a profile, a shop or a page on someone else's site): a website there proves no
 * control over the host, so it allows no own-site links (only the brand's product pages). A host matches when it is
 * the domain or under it; the families match any ending (pinterest.fr, amazon.co.uk). A *.myshopify.com store is the
 * brand's own, so it isn't listed.
 * ponytail: a fixed list; a brand whose site is on another shared host would allow that whole host. Add it here.
 */
const SHARED_HOSTS = [
  "linktr.ee", "facebook.com", "fb.com", "instagram.com", "tiktok.com", "youtube.com", "youtu.be", "x.com", "twitter.com", "threads.net", "threads.com",
  "linkedin.com", "etsy.com", "sites.google.com", "google.com", "g.page", "beacons.ai", "linkin.bio", "wa.me", "whatsapp.com", "bit.ly",
  "t.me", "telegram.me", "tinyurl.com", "medium.com", "github.com", "leboncoin.fr", "calendly.com", "shop.app", "linkr.bio", "msha.ke",
];
const SHARED_FAMILIES = /(^|\.)(pinterest|amazon|ebay|vinted)\.[a-z.]+$/;
export const sharedHost = (host: string) => {
  const h = bareHost(host);
  return SHARED_FAMILIES.test(h) || SHARED_HOSTS.some((d) => h === d || h.endsWith(`.${d}`));
};

// A website at its host's root, or under a language prefix only ("/en", "/fr-FR/"): the brand owns the whole host.
const ROOT_PATH = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/?)?$/i;

/**
 * The brand's own-site host for links: its website's host, unless that is a shared platform, or the website is a page
 * deeper in the host ("brand.fr/shops/ours": the host may be someone else's), then null.
 */
export function siteHostOf(websiteUrl: string | null | undefined): string | null {
  const raw = websiteUrl?.trim();
  if (!raw) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (u.username || u.password || !u.hostname.includes(".") || !/^[a-z0-9.-]+$/.test(u.hostname)) return null;
    const host = bareHost(u.hostname);
    return sharedHost(host) || !ROOT_PATH.test(u.pathname) ? null : host;
  } catch {
    return null;
  }
}

/**
 * linkAllowance(websiteUrl, productUrls, storeHosts) → what a post may link: the brand's own site (siteHostOf) and
 * the given product pages whose host is that site's or one of the brand's connected Shopify stores' (`storeHosts`,
 * its ACTIVE SHOPIFY connections' hosts, e.g. "brand.myshopify.com"). A product page on any other host isn't the
 * brand's to vouch for: it is left out (and productFacts then gives the Creator no url for it).
 */
export function linkAllowance(
  websiteUrl: string | null | undefined,
  productUrls: (string | null | undefined)[],
  storeHosts: string[] = [],
  handles: string[] = [],
): LinkAllowance {
  const siteHost = siteHostOf(websiteUrl);
  const hosts = new Set([...(siteHost ? [siteHost] : []), ...storeHosts.map(bareHost)]);
  const productKeys = productUrls.flatMap((url) => {
    const u = url ? parse(url) : null;
    return u && hosts.has(bareHost(u.hostname)) ? [keyOf(u, true)] : [];
  });
  return { siteHost, productKeys: [...new Set(productKeys)], handles: [...new Set(handles.map((h) => h.trim().replace(/^@/, "").toLowerCase()).filter(Boolean))] };
}

/** "product": one of the allowed product pages; "site": elsewhere on the brand's own site; else "refused". */
export function linkVerdict(raw: string, allow: LinkAllowance | null | undefined): LinkVerdict {
  const u = allow ? parse(raw) : null;
  if (!u || !allow) return "refused";
  if (allow.productKeys.includes(keyOf(u, true))) return "product";
  return allow.siteHost !== null && bareHost(u.hostname) === allow.siteHost ? "site" : "refused";
}

/** Every link in a text, as written (POST_LINK: with a scheme, "www." or a bare domain). */
export const postLinks = (text: string) => text.match(POST_LINK) ?? [];

// A token as a reader sees it: compatibility forms folded (fullwidth letters and dots), the other characters that
// read as a full stop ("。" "．" "｡" "․") made ".", and invisible format characters (zero-width spaces, soft hyphens)
// taken out, so "evil。ru" or "evil<ZWSP>.ru" are judged as "evil.ru".
const normalise = (t: string) => t.normalize("NFKC").replace(/[。．｡․]/g, ".").replace(/\p{Cf}/gu, "");

// Tokens that only look like links, beyond POST_LINK: any "scheme://", "//host", a known scheme with one slash or none
// ("https:/evil.ru", "javascript:"), an IPv4 address that isn't part of a longer dotted number (a French phone number
// "04.78.12.34.56" isn't one), and a dotted name whose last label is a real top-level domain (IANA's list, tlds.ts), in
// any case and any script: "evil.ru", "EVIL.APP", "evil.ru,x", "bit.ly/abc", "пример.рф", "xn--e1afmkfd.xn--p1ai",
// "B&C.fr". "e.g.", "1.5", "12.30", "Merci.Bonne" and "fin.merci" end in no TLD.
// ponytail: a missing space after a full stop before a word that is a TLD ("…la table.Love") reads as a link and is
// refused (fail closed); the Creator is asked again.
// The scheme part is bounded (no real scheme is longer), so a long token isn't re-scanned from every letter.
const SCHEMEISH = /[a-z][a-z0-9+.-]{0,31}:\/\/|^\/\/[a-z0-9]|\b(?:https?|javascript|data|vbscript|file|mailto|tel|sms|blob|intent|ftp):/i;
const IPV4 = /(?<![\d.])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])/;
// A label after a dot, not followed by more of a label or by another dotted label ("bois.et.chiffons" ends in
// "chiffons", not "et").
const LAST_LABEL = /(?<=[\p{L}\p{N}-])\.([\p{L}\p{N}-]{2,63})(?![\p{L}\p{N}-]|\.[\p{L}\p{N}])/gu;
const endsInTld = (t: string) => [...t.matchAll(LAST_LABEL)].some((m) => TLDS.has(m[1]!.toLowerCase()));
// An Instagram, Threads or Facebook mention: "@name", dots allowed. It names an account, so it is a link only when it
// reads as a domain (its last label is a TLD: "@evil.ru", "@shop.paris") and isn't one of the brand's own accounts.
const HANDLE = /^@([A-Za-z0-9._]{1,30})$/;
// Common dotted abbreviations that look like a name ("p. ex." written "p.ex.").
const ABBREVIATIONS = new Set(["p.ex", "e.g", "i.e", "n.b", "p.s"]);

/**
 * A whitespace-separated token reads as a link (to be judged), even one POST_LINK wouldn't pick up. `handles`: the
 * brand's own account names (LinkAllowance.handles), which a post may mention.
 */
export function linkLike(token: string, handles: readonly string[] = []) {
  const t = cleanLink(normalise(cleanLink(token)));
  if (!t) return false;
  const handle = HANDLE.exec(t);
  if (handle) return handle[1]!.includes(".") && !handles.includes(handle[1]!.toLowerCase()) && endsInTld(handle[1]!);
  if (ABBREVIATIONS.has(t.toLowerCase())) return false;
  // POST_LINK's endings are all TLDs, so endsInTld covers its bare domains; "www." is checked on its own.
  return /\bwww\./i.test(t) || SCHEMEISH.test(t) || IPV4.test(t) || endsInTld(t);
}

const MAX_TOKEN = 2_000;

/**
 * refusedLinks(text, allowance) → every link-like token of the text (whole, as written, punctuation around it off)
 * that the allowance doesn't allow. What the security grader fails a post on, and what Quality's "Link in the post"
 * warning names. Without an allowance every link-like token is refused.
 */
export function refusedLinks(text: string, allow: LinkAllowance | null | undefined): string[] {
  const out = new Set<string>();
  // A token longer than any real link is refused as it stands, before a pattern reads it, so long model output can't
  // make the scan slow (fail closed: no post needs a 2,000-character word).
  for (const token of text.split(/\s+/)) {
    if (token.length > MAX_TOKEN) out.add(`${token.slice(0, 60)}…`);
    else if (linkLike(token, allow?.handles) && linkVerdict(token, allow) === "refused") out.add(cleanLink(token));
  }
  return [...out];
}
