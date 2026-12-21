import { lookup as dnsLookup } from "node:dns";
import { lookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { Agent, fetch } from "undici";
import { cleanText } from "@/server/text";

/**
 * Website reader for Research, the SEO and GEO agents, competitor audits and the catalogue.
 * Untrusted URLs → SSRF guard on every hop: http(s) only, default ports, no
 * credentials, every resolved address must be public. Respects robots.txt (our own group, else `*`).
 * The connection itself goes through PINNED, whose lookup re-checks the addresses it connects to, so DNS
 * rebinding between assertPublicUrl and connect can't reach a private address.
 */
export const USER_AGENT = "BrandpilotResearchBot/0.1 (+brand onboarding)";
/** Our product token as robots.txt names it (`User-agent: BrandpilotResearchBot`). */
export const ROBOTS_AGENT = USER_AGENT.split("/")[0];
const MAX_PAGES = 8;
/** Pages tried in one crawl: failures count, so a site of dead or slow links can't keep it going. */
const MAX_TRIES = 24;
/** A crawl's overall limit, whatever the site does (each fetch alone may take 4 redirect hops of TIMEOUT_MS). */
export const CRAWL_MS = 120_000;
const MAX_BYTES = 1_000_000;
/** What a web page may weigh: past 1 MB the end (headings, structured data) would be cut and look missing. */
export const PAGE_BYTES = 3_000_000;
const MAX_TEXT = 8_000;
const TIMEOUT_MS = 10_000;

export class CrawlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CrawlError";
  }
}

export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith("::ffff:")) {
    // IPv4-mapped: "::ffff:127.0.0.1", or the hex form URL parsing produces ("::ffff:7f00:1").
    const rest = v6.slice(7);
    if (isIP(rest) === 4) return isPrivateAddress(rest);
    const hex = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (!hex) return true;
    const [hi, lo] = [parseInt(hex[1], 16), parseInt(hex[2], 16)];
    return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return (
    // Everything in ::/8 is reserved (incl. IPv4-compatible "::7f00:1"); 64:ff9b:: (NAT64) and
    // 2002:: (6to4) embed an IPv4 address we can't vouch for.
    v6.startsWith("::") || v6.startsWith("64:ff9b:") || v6.startsWith("2002:") ||
    v6.startsWith("fc") || v6.startsWith("fd") ||
    v6.startsWith("fe8") || v6.startsWith("fe9") || v6.startsWith("fea") || v6.startsWith("feb") ||
    v6.startsWith("ff")
  );
}

export async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CrawlError("Invalid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new CrawlError("Only http(s) URLs are allowed");
  if (url.username || url.password) throw new CrawlError("URLs with credentials are not allowed");
  if (url.port && url.port !== "80" && url.port !== "443") throw new CrawlError("Non-standard ports are not allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => []);
  if (addresses.length === 0) throw new CrawlError(`Cannot resolve ${host}`);
  if (addresses.some((a) => isPrivateAddress(a.address))) throw new CrawlError("Private or local addresses are not allowed");
  url.hash = "";
  return url;
}

/**
 * The lookup the socket actually connects with: every resolved address must be public, else the connect fails.
 * IP-literal hosts skip lookup; assertPublicUrl already checked them and they can't rebind.
 * ponytail: one shared Agent (undici's default pool limits); no proxy support.
 */
export const pinnedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) {
      return callback(new CrawlError("Private or local addresses are not allowed") as NodeJS.ErrnoException, "", 0);
    }
    if (options.all) (callback as unknown as (e: null, a: typeof addresses) => void)(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
};
const PINNED = new Agent({ connect: { lookup: pinnedLookup } });

/** Fetch with SSRF check on each redirect hop, timeout and size cap. */
export async function safeFetch(raw: string, accept = "text/html", signal?: AbortSignal, maxBytes = MAX_BYTES) {
  const { bytes, ...res } = await safeFetchBytes(raw, accept, maxBytes, signal);
  return { ...res, body: Buffer.from(bytes).toString("utf8") };
}

/**
 * Same guard as safeFetch, raw bytes (images). `truncated` = the body hit maxBytes and was cut. `signal` = caller's overall deadline.
 * `opts.headers`: more request headers (conditional ones: If-None-Match, If-Modified-Since); `headers` = the final response's.
 * `opts.sameSite`: a redirect to another site (host other than the asked one, www. ignored) throws instead of being followed.
 * `opts.body`: POST it as JSON instead of a GET (Shopify's Catalog MCP); a redirect is then followed same-site only.
 * `redirects`: the hops followed to reach the final answer (0 = none).
 */
export async function safeFetchBytes(
  raw: string, accept: string, maxBytes = MAX_BYTES, signal?: AbortSignal, timeoutMs = TIMEOUT_MS,
  opts: { headers?: Record<string, string>; sameSite?: boolean; body?: string } = {},
): Promise<{ url: URL; status: number; bytes: Uint8Array; contentType: string; truncated: boolean; headers: Pick<Headers, "get">; redirects: number }> {
  let url = await assertPublicUrl(raw);
  const host = url.hostname;
  for (let hop = 0; hop < 4; hop++) {
    const res = await fetch(url, {
      dispatcher: PINNED,
      redirect: "manual",
      ...(opts.body !== undefined && { method: "POST", body: opts.body }),
      headers: { ...opts.headers, ...(opts.body !== undefined && { "content-type": "application/json" }), "user-agent": USER_AGENT, accept },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      await res.body?.cancel();
      url = await assertPublicUrl(new URL(res.headers.get("location")!, url).toString());
      if ((opts.sameSite || opts.body !== undefined) && !sameSite(url.hostname, host)) throw new CrawlError("Redirected to another site");
      continue;
    }
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    let truncated = false;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        truncated = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
    return {
      url,
      status: res.status,
      bytes: Buffer.concat(chunks),
      contentType: res.headers.get("content-type") ?? "",
      truncated,
      headers: res.headers,
      redirects: hop,
    };
  }
  throw new CrawlError("Too many redirects");
}

export type RobotsGroup = { disallow: string[]; allow: string[]; crawlDelay: number | null };

// A robots.txt is untrusted: past these limits the rest is ignored, so matching stays cheap for any file.
// (Google reads 500 KiB too.) Each rule is copied to at most MAX_AGENTS groups; every path is checked against at most MAX_RULES rules of at most MAX_RULE chars.
const MAX_ROBOTS = 500 * 1024;
const MAX_RULES = 1000;
const MAX_RULE = 512;
const MAX_AGENTS = 500;

function readRobots(txt: string) {
  const groups = new Map<string, RobotsGroup>();
  const sitemaps: string[] = [];
  let agents: string[] = [];
  let inRules = false;
  let rules = 0;
  for (const line of txt.slice(0, MAX_ROBOTS).split(/\r?\n/)) {
    const [k, ...rest] = line.split("#")[0].split(":");
    const key = k?.trim().toLowerCase();
    const value = rest.join(":").trim();
    if (key === "user-agent") {
      if (inRules) agents = [];
      inRules = false;
      const ua = token(value);
      if (!groups.has(ua)) {
        if (groups.size >= MAX_AGENTS) continue;
        groups.set(ua, { disallow: [], allow: [], crawlDelay: null });
      }
      if (!agents.includes(ua)) agents.push(ua);
    } else if (key === "disallow" || key === "allow") {
      inRules = true;
      if (value && value.length <= MAX_RULE && rules < MAX_RULES) {
        rules++;
        for (const a of agents) groups.get(a)![key].push(value);
      }
    } else if (key === "crawl-delay") {
      inRules = true;
      const seconds = Number(value);
      if (value && Number.isFinite(seconds) && seconds >= 0) for (const a of agents) groups.get(a)!.crawlDelay = seconds;
    } else if (key === "sitemap" && value) {
      sitemaps.push(value); // not part of any group
    }
  }
  return { groups, sitemaps };
}

/** A user-agent's product token: "BrandpilotResearchBot/0.1" matches a `User-agent: brandpilotresearchbot` group. */
const token = (agent: string) => agent.split("/")[0].trim().toLowerCase();

/** Rules per user-agent (product token, lower-cased). Consecutive User-agent lines share one group; repeated agents merge. */
export function robotsGroups(txt: string): Map<string, RobotsGroup> {
  return readRobots(txt).groups;
}

/** Parse once, then check many paths: the group that applies to `agent` (its own, else `*`); empty when none. */
export function robotsRules(txt: string, agent: string): RobotsGroup {
  const groups = robotsGroups(txt);
  return groups.get(token(agent)) ?? groups.get("*") ?? { disallow: [], allow: [], crawlDelay: null };
}

/** Wildcards honoured per rule: real rules have a few, and each is another search through every path checked. */
const MAX_WILDCARDS = 10;

type Matcher = { allow: boolean; length: number; parts: string[]; anchored: boolean };
/**
 * A group's rules split once, whatever number of paths they're checked against, longest first (Allow first of equals).
 * Past MAX_WILDCARDS a rule errs towards blocking: a Disallow is cut there and stays a prefix match, an Allow is dropped.
 */
const matchers = new WeakMap<RobotsGroup, Matcher[]>();
function matchersOf(rules: RobotsGroup): Matcher[] {
  const known = matchers.get(rules);
  if (known) return known;
  const read = (list: string[], allow: boolean) =>
    [...new Set(list)].flatMap((rule): Matcher[] => {
      const anchored = rule.endsWith("$");
      const parts = (anchored ? rule.slice(0, -1) : rule).split(/\*+/);
      const over = parts.length - 1 > MAX_WILDCARDS;
      if (over && allow) return [];
      return [{ allow, length: rule.length, parts: over ? parts.slice(0, MAX_WILDCARDS + 1) : parts, anchored: anchored && !over }];
    });
  const all = [...read(rules.allow, true), ...read(rules.disallow, false)].sort((a, b) => b.length - a.length);
  matchers.set(rules, all);
  return all;
}

/**
 * `*` matches any run, a trailing `$` anchors the end; otherwise a prefix match. The literal pieces between stars are
 * found left to right, each at its first place after the last (leftmost is always right when `*` is the only
 * wildcard): one indexOf per piece, never backtracking, whatever the rule.
 */
function robotsMatch({ parts, anchored }: Matcher, path: string) {
  if (!path.startsWith(parts[0])) return false;
  let at = parts[0].length;
  for (let k = 1; k < parts.length; k++) {
    const piece = parts[k];
    // An anchored rule's last piece must end the path (after what the earlier pieces used).
    if (anchored && k === parts.length - 1) return path.length - piece.length >= at && path.endsWith(piece);
    const i = path.indexOf(piece, at);
    if (i < 0) return false;
    at = i + piece.length;
  }
  return !anchored || at === path.length;
}

/**
 * Whether `rules` (from robotsRules) let us fetch `path` (path + query). Google semantics: the longest matching rule
 * wins, Allow beats Disallow on equal length, no match = allowed. ponytail: no percent-encoding normalisation.
 */
export function robotsAllows(rules: RobotsGroup, path: string) {
  return matchersOf(rules).find((m) => robotsMatch(m, path))?.allow ?? true;
}

/**
 * The items whose path robotsAllows, for long lists: a crafted robots.txt costs up to about 2 ms a path, so other work
 * gets a turn every 50 ms, and `signal` stops it. `left`: how many weren't checked.
 */
export async function filterAllowed<T>(rules: RobotsGroup, items: T[], pathOf: (item: T) => string, signal?: AbortSignal) {
  const allowed: T[] = [];
  let since = performance.now();
  for (const [i, item] of items.entries()) {
    if (performance.now() - since > 50) {
      await new Promise((r) => setImmediate(r));
      if (signal?.aborted) return { allowed, left: items.length - i };
      since = performance.now();
    }
    if (robotsAllows(rules, pathOf(item))) allowed.push(item);
  }
  return { allowed, left: 0 };
}
/** What robots.txt rules are matched against. */
export const robotsPath = (url: string) => new URL(url).pathname + new URL(url).search;

/** `Sitemap:` URLs as written (callers validate them). */
export function robotsSitemaps(txt: string) {
  return readRobots(txt).sitemaps;
}

const ACCENTS: Record<string, string> = { acute: "\u0301", grave: "\u0300", circ: "\u0302", uml: "\u0308", cedil: "\u0327" };
const NAMED: Record<string, string> = { ndash: "–", mdash: "—", hellip: "…", laquo: "«", raquo: "»", oelig: "œ", OElig: "Œ" };

const decode = (s: string) =>
  s.replace(/&([a-z])(acute|grave|circ|uml|cedil);/gi, (_, letter: string, accent: string) => (letter + ACCENTS[accent.toLowerCase()]).normalize("NFC"))
    .replace(/&(ndash|mdash|hellip|laquo|raquo|oelig|OElig);/g, (_, n: string) => NAMED[n]!)
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&rsquo;/g, "'")
    // Numeric entities, decimal or hex; out-of-range code points (a crafted page) are dropped, never thrown on.
    .replace(/&#(\d{1,10}|x[0-9a-f]{1,8});/gi, (_, n: string) => {
      const cp = n[0].toLowerCase() === "x" ? parseInt(n.slice(1), 16) : Number(n);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    });

/**
 * `<script>…</script>` (and style, noscript, svg, template; or only the `names` given) blocks replaced by a space, in one pass: once a tag name
 * has no closing tag ahead, its later openings are left alone without searching again (a lazy regex would rescan to
 * the end for each, quadratic on thousands of unclosed "<script"). The name "!--" is a comment, ending at "-->".
 */
function withoutBlocks(html: string, names = "script|style|noscript|svg|template") {
  const open = new RegExp(`<(${names})`, "gi");
  const unclosed = new Set<string>();
  let out = "";
  let from = 0;
  for (let m; (m = open.exec(html)); ) {
    const name = m[1]!.toLowerCase();
    if (unclosed.has(name)) continue;
    const close = new RegExp(name === "!--" ? "-->" : `</${name}>`, "gi");
    close.lastIndex = open.lastIndex;
    const end = close.exec(html);
    if (!end) {
      unclosed.add(name);
      continue;
    }
    out += `${html.slice(from, m.index)} `;
    from = open.lastIndex = close.lastIndex;
  }
  return out + html.slice(from);
}

/**
 * Each `<name …>…</name>` block, ending at the first closing tag after its opening (as a lazy regex would), in one
 * pass: once an opening has no closing tag ahead, no later one has either, so it stops rather than rescanning to the
 * end for each (a lazy `[\s\S]*?` regex is quadratic on a page of thousands of unclosed openings).
 */
function* tagBlocks(html: string, name: string) {
  // [^<>]: an unterminated opening tag stops at the next "<".
  const open = new RegExp(`<${name}\\b([^<>]*)>`, "gi");
  const close = new RegExp(`</${name}>`, "gi");
  for (let m; (m = open.exec(html)); ) {
    close.lastIndex = open.lastIndex;
    const end = close.exec(html);
    if (!end) return;
    yield { index: m.index, attrs: m[1]!, inner: html.slice(open.lastIndex, end.index), whole: html.slice(m.index, close.lastIndex) };
    open.lastIndex = close.lastIndex;
  }
}

/** Readable text of an HTML page or fragment: scripts and styles dropped, entities decoded, blank lines collapsed. */
export function htmlText(html: string) {
  return decode(
    withoutBlocks(html)
      .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|section|article)>/gi, "\n")
      // A tag can't contain "<": a run of "<" without ">" (hostile text) costs one step each, not a scan to the end.
      .replace(/<[^<>]+>/g, " "),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

/** The longest page address followed or stored: addresses go into prompts, reports and tasks. */
export const MAX_URL = 2_000;

// A theme placeholder left in an href ({{ … }}, ${…}, {% … %}), raw or percent-encoded: never a real link.
const TEMPLATED = /\{\{|\}\}|\$\{|\{%|%7B%7B|%7D%7D|\$%7B|%7B%25/i;

/**
 * The http(s) `<a href>` links of a page that `keep` accepts, de-duplicated, fragment and query dropped (a query names
 * the same page). Skipped as never real: links inside `<script>` and `<template>` (code, client-side templates;
 * `<noscript>` links are real and kept), templated hrefs and Cloudflare's /cdn-cgi/ (hidden e-mail addresses). Also skipped:
 * addresses over MAX_URL. Links that only exist after JavaScript runs aren't seen.
 * `opts.scriptQuery`: keep the query of a script address ("/product.php?id=3"), which is another page without it.
 * shortcut: told by the file extension; "/item?id=3" still loses its query. Keeping every query would check each filter
 * and variant address of a shop as its own page and pass the link check's limits.
 */
export function pageLinks(html: string, base: URL, keep: (u: URL) => boolean, opts: { scriptQuery?: boolean } = {}): string[] {
  const links = new Set<string>();
  for (const { href } of tagAttrs(withoutBlocks(html, "script|template"), "a")) {
    if (!href || href.startsWith("#") || TEMPLATED.test(href)) continue;
    try {
      const u = new URL(href, base);
      if ((u.protocol !== "http:" && u.protocol !== "https:") || u.pathname.startsWith("/cdn-cgi/") || !keep(u)) continue;
      u.hash = "";
      if (!opts.scriptQuery || !/\.(php|aspx?|jsp|cfm)$/i.test(u.pathname)) u.search = "";
      const url = u.toString();
      if (url.length <= MAX_URL) links.add(url);
    } catch {
      // ignore malformed hrefs
    }
  }
  return [...links];
}

/** A page's own text as one short line, null when empty: it goes into prompts, logs and the database. */
const line = (s: string | undefined, max: number) => cleanText((s ?? "").replace(/\s+/g, " "), max).toWellFormed() || null;

/** What a browser would show: no scripts, styles, templates, <noscript> or comments. */
const visibleHtml = (html: string) => withoutBlocks(html, "!--|script|style|template|noscript");

/** `robotsHeader`: the answer's X-Robots-Tag, if any. */
export function extractPage(html: string, base: URL, robotsHeader?: string | null) {
  const visible = visibleHtml(html);
  const title = line(decode(tagBlocks(visible, "title").next().value?.inner ?? ""), 300);
  const description = line(tagAttrs(visible, "meta").find((m) => m.name?.toLowerCase() === "description")?.content, 1_000);
  const text = htmlText(html).slice(0, MAX_TEXT);
  const links = pageLinks(html, base, (u) => u.origin === base.origin && !/\.(jpe?g|png|gif|webp|svg|pdf|zip|mp4)$/i.test(u.pathname));
  return { title, description, text, links, seo: seoSignals(html, robotsHeader), assets: pageAssets(html, base) };
}

/** The quote of a value left open in a piece of a tag (`content="a`), or undefined. */
const openQuote = (part: string) => /=\s*(["'])/.exec(part.replace(/=\s*(?:"[^"]*"|'[^']*')/g, ""))?.[1];

/**
 * The attribute text of every `<tag …>`. A ">" inside a quoted value doesn't end the tag ("Meubles > Tables").
 * One pass: a tag stops at the next "<" outside such a value, and what it covered is never read again.
 */
function openTags(html: string, tag: string): string[] {
  const open = new RegExp(`<${tag}\\b([^<>]*)>`, "gi");
  const rest = /[^<>]*/y;
  const out: string[] = [];
  for (let m; (m = open.exec(html)); ) {
    let end = open.lastIndex - 1;
    for (let part = m[1]!, quote; (quote = openQuote(part)); ) {
      const close = html.indexOf(quote, end);
      if (close < 0) break;
      rest.lastIndex = close + 1;
      part = rest.exec(html)![0];
      end = rest.lastIndex;
      if (html[end] !== ">") break;
    }
    out.push(html.slice(m.index + 1 + tag.length, end));
    open.lastIndex = end;
  }
  return out;
}

/** Attributes of every `<tag …>` in any order, quoted or not (keys lower-cased, values decoded). */
export function tagAttrs(html: string, tag: string): Record<string, string>[] {
  return openTags(html, tag).map((text) => {
    const attrs: Record<string, string> = {};
    for (const a of text.matchAll(/([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?/g)) {
      attrs[a[1].toLowerCase()] = decode((a[2] ?? a[3] ?? a[4] ?? "").trim());
    }
    return attrs;
  });
}

const SOCIAL_HOSTS: [string, RegExp][] = [
  ["instagram", /(^|\.)instagram\.com$/],
  ["facebook", /(^|\.)facebook\.com$/],
  ["pinterest", /(^|\.)pinterest\.[a-z.]+$/],
  ["tiktok", /(^|\.)tiktok\.com$/],
  ["youtube", /(^|\.)youtube\.com$/],
  ["linkedin", /(^|\.)linkedin\.com$/],
  ["x", /(^|\.)(x|twitter)\.com$/],
  ["threads", /(^|\.)threads\.(net|com)$/],
];

/** Brand profile links found on a page (first per platform; share/intent links skipped). */
export function socialLinks(hrefs: string[]) {
  const found = new Map<string, string>();
  for (const href of hrefs) {
    let u: URL;
    try {
      u = new URL(href);
    } catch {
      continue;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") continue;
    if (/\/(sharer|share|intent|pin\/create|dialog)\b/i.test(u.pathname) || u.pathname.length < 2) continue;
    const platform = SOCIAL_HOSTS.find(([, re]) => re.test(u.hostname))?.[0];
    if (platform && !found.has(platform) && u.pathname.length <= MAX_URL) found.set(platform, `${u.origin}${u.pathname}`.replace(/\/$/, ""));
  }
  return [...found].map(([platform, url]) => ({ platform, url }));
}

// X-Robots-Tag rules that take a value: "max-snippet: 20" names no crawler.
const VALUED_RULE = /^(max-snippet|max-image-preview|max-video-preview|unavailable_after)$/i;

/**
 * The X-Robots-Tag rules that apply to Google: those that name no crawler, or name googlebot ("otherbot: noindex" is
 * someone else's). A name holds for the rules after it, as several headers arrive joined by commas.
 * ponytail: so a separate "noindex" header sent after "bingbot: noarchive" reads as bingbot's and is missed; the joined
 * text can't tell the two apart.
 */
function googleRobotsHeader(header: string) {
  let forUs = true;
  return header.split(",").flatMap((part) => {
    const named = /^\s*([\w-]+)\s*:(.*)$/.exec(part);
    if (!named || VALUED_RULE.test(named[1]!)) return forUs ? [part.trim()] : [];
    forUs = named[1]!.toLowerCase() === "googlebot";
    return forUs ? [named[2]!.trim()] : [];
  });
}

const SCHEMA_ORG = /^https?:\/\/schema\.org\//i;
/** A JSON-LD node's types, written "Product" or "https://schema.org/Product". */
export const ldTypes = (n: LdNode) => [n["@type"]].flat().map((t) => String(t).replace(SCHEMA_ORG, ""));

/**
 * What the page's Product JSON-LD lacks of name, image and an offer with price, currency and availability (an
 * AggregateOffer's lowPrice and currency are enough); [] when a product has it all, null when the page has none. The
 * most complete product counts: related products and reviews often name one in part. A variant takes what it lacks from
 * its ProductGroup, and `{"@id": …}` is looked up on the page.
 */
function productGaps(html: string): string[] | null {
  const nodes = jsonLdNodes(html);
  const byId = new Map(nodes.filter((n) => typeof n["@id"] === "string" && Object.keys(n).length > 1).map((n) => [n["@id"], n]));
  const objects = (v: unknown) =>
    [...new Set([v].flat().flatMap((x) => (x && typeof x === "object" ? [byId.get((x as LdNode)["@id"]) ?? (x as LdNode)] : [])))];
  const has = (v: unknown) => (Array.isArray(v) ? v.slice(0, 50) : [v]).some((x) => x !== undefined && x !== null && x !== "");
  // Each answer is worked out once per node, so its lists are walked once however many products share them by @id: the
  // work follows the page's size.
  const once = <K, T>(work: (key: K) => T) => {
    const known = new Map<K, T>();
    return (key: K) => {
      if (!known.has(key)) known.set(key, work(key));
      return known.get(key)!;
    };
  };
  const priced = once((n: LdNode) => ({ currency: has(n.priceCurrency), low: has(n.lowPrice), price: has(n.price) }));
  const complete = once((o: LdNode) => {
    const prices = [o, ...objects(o.priceSpecification)].map(priced);
    return prices.some((p) => p.currency) && (prices.some((p) => p.low) || (prices.some((p) => p.price) && has(o.availability)));
  });
  const sells = once((o: LdNode) => complete(o) || objects(o.offers).some(complete));
  const offered = once((offers: unknown) => objects(offers).some(sells));

  const groupOf = new Map(nodes.filter((n) => ldTypes(n).includes("ProductGroup")).flatMap((g) => objects(g.hasVariant).map((v) => [v, g] as const)));
  let best: string[] | null = null;
  for (const n of nodes) {
    if (!ldTypes(n).includes("Product")) continue;
    const field = (k: string) => (has(n[k]) ? n[k] : groupOf.get(n)?.[k]);
    const gaps = [...["name", "image"].filter((k) => !has(field(k))), ...(offered(field("offers")) ? [] : ["offer"])];
    if (!best || gaps.length < best.length) best = gaps;
  }
  return best;
}

/** On-page SEO signals from the raw (server-rendered) HTML — what crawlers without JS see. */
export function seoSignals(html: string, robotsHeader?: string | null) {
  const visible = visibleHtml(html);
  const metas = tagAttrs(visible, "meta");
  const links = tagAttrs(visible, "link");
  const meta = (key: "name" | "property", value: string) =>
    metas.find((m) => m[key]?.toLowerCase() === value)?.content || null;
  const rel = (l: Record<string, string>, value: string) => (l.rel ?? "").toLowerCase().split(/\s+/).includes(value);
  const images = tagAttrs(visible, "img");
  const jsonLdTypes = new Set<string>();
  // Bounded: a page's list of types goes into the prompt.
  const addType = (t: string) => {
    const type = cleanText(t.replace(/"/g, "").trim().replace(SCHEMA_ORG, ""), 100);
    if (type && jsonLdTypes.size < 50) jsonLdTypes.add(type);
  };
  for (const block of tagBlocks(html, "script")) {
    if (!/application\/ld\+json/i.test(block.attrs)) continue;
    // Bounded: an unclosed `[` scans at most 500 characters, not to the end of the block for every "@type".
    for (const t of block.inner.matchAll(/"@type"\s*:\s*(?:"([^"]{1,500})"|\[([^\]]{1,500})\])/g)) {
      (t[1] ?? t[2]).split(",").forEach(addType);
    }
  }
  // The same types written as microdata (itemtype="https://schema.org/Product").
  for (const t of visible.matchAll(/\bitemtype\s*=\s*["']?(https?:\/\/schema\.org\/\w{1,100})/gi)) addType(t[1]!);
  const robots = [
    ...metas.filter((m) => /^(robots|googlebot)$/i.test(m.name ?? "") && m.content).map((m) => m.content!),
    ...googleRobotsHeader(robotsHeader ?? ""),
  ].filter(Boolean);
  // [^<>] (not [^>]): linear on hostile pages. A stray "<" before a tag now stays as a word instead of taking the
  // text up to the next ">" with it, so wordCount can differ by a word on such pages; htmlText already does this.
  const bodyText = withoutBlocks(html).replace(/<[^<>]+>/g, " ");
  return {
    lang: tagAttrs(visible, "html")[0]?.lang || null,
    canonical: links.find((l) => rel(l, "canonical"))?.href || null,
    /** Every robots rule that applies to Google, joined by commas: all robots/googlebot tags and the X-Robots-Tag header. */
    robots: robots.join(", ") || null,
    viewport: meta("name", "viewport") !== null,
    ogImage: meta("property", "og:image") !== null,
    h1Count: (visible.match(/<h1\b/gi) ?? []).length,
    h2Count: (visible.match(/<h2\b/gi) ?? []).length,
    hreflang: links.filter((l) => l.hreflang).map((l) => l.hreflang),
    /** schema.org types, from JSON-LD and microdata. */
    jsonLdTypes: [...jsonLdTypes],
    productGaps: productGaps(html),
    imageCount: images.length,
    // alt="" is the correct markup for decorative images, so only a missing attribute counts.
    imagesMissingAlt: images.filter((i) => !("alt" in i)).length,
    wordCount: bodyText.split(/\s+/).filter(Boolean).length,
    socials: socialLinks(tagAttrs(visible, "a").map((a) => a.href ?? "")),
  };
}
export type PageSeo = ReturnType<typeof seoSignals>;

export type LdNode = Record<string, unknown>;

/** Every object in the page's JSON-LD (arrays, @graph and nested objects flattened); broken blocks skipped. */
export function jsonLdNodes(html: string): LdNode[] {
  const out: LdNode[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") {
      out.push(v as LdNode);
      Object.values(v).forEach(walk);
    }
  };
  // Opening tags can't contain "<", and the body ends at the next "</script": both keep this linear on hostile
  // pages (an unterminated `<script ` repeated over 1 MB would otherwise backtrack quadratically).
  const lower = html.toLowerCase();
  for (const m of html.matchAll(/<script\b([^<>]*)>/gi)) {
    if (!/application\/ld\+json/i.test(m[1])) continue;
    const start = m.index + m[0].length;
    const end = lower.indexOf("</script", start);
    if (end < 0) break;
    try {
      walk(JSON.parse(html.slice(start, end)));
    } catch {
      // broken JSON-LD is common; skip the block
    }
  }
  return out;
}

/** JSON-LD image fields: a URL, a list, or an ImageObject. */
const ldImage = (v: unknown): string | undefined => {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return ldImage(v[0]);
  if (v && typeof v === "object") return ldImage((v as LdNode).url ?? (v as LdNode).contentUrl);
  return undefined;
};

const GENERIC_FONT = /^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-[a-z-]+|inherit|initial|unset|revert|var\(.*|-apple-system|blinkmacsystemfont|arial|helvetica( neue)?|times( new roman)?|segoe ui|roboto|georgia)$/i;
const ICON_FONT = /icon|awesome|material|star|swiper|slick|glyph|dashicon|fontello|social/i;

const cleanFont = (f: string) => f.replace(/["'+]/g, " ").replace(/!important/i, "").replace(/\s+/g, " ").trim();

/**
 * Font families used in HTML or CSS (`font-family:` incl. inside `@font-face`), one entry per use; generic and
 * icon fonts dropped, and so are declarations falling back to `monospace` (countdowns, prices, code: not brand type).
 */
export function fontFamilies(text: string): string[] {
  // First family only: `"Poppins"`, `'Poppins'` or a bare name (which in a style="" attribute ends at the quote).
  // (?<![\w-]): not `--font-family:` custom properties or vendor-prefixed names.
  return [...text.matchAll(/(?<![\w-])font-family\s*:\s*(?:(["'])([^"'<>;}]+)\1|([^,"'<>;}]+))([^;}<>"]*)/gi)]
    .filter((m) => !/\bmonospace\b/i.test(m[4]))
    .map((m) => cleanFont(m[2] ?? m[3]))
    .filter((f) => f && !GENERIC_FONT.test(f) && !ICON_FONT.test(f));
}

const GENERIC_NAME = /^(home|accueil|homepage|shop|store|boutique|index|welcome|bienvenue|shopify|wordpress|wix|squarespace)$/i;

/**
 * A brand name read from a web page, as plain text: it ends up in AI prompts and emails. NFKC folds fullwidth
 * and compatibility forms; control, format (zero-width, bidi, tag "smuggling" characters) and private-use
 * characters and angle brackets are removed. URLs, and sentence-like text (a colon, more than 8 words), are refused:
 * real brand names are short, instructions aren't.
 */
export function cleanBrandName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = decode(raw)
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}\p{Co}<>]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (name.length < 2 || name.length > 80 || GENERIC_NAME.test(name)) return null;
  if (/:\/\/|www\.|\.(com|fr|net|org|io|shop|store|co)\b/i.test(name)) return null;
  if (name.includes(":") || name.split(" ").length > 8) return null;
  return name;
}

export const sameSite = (a: string, b: string) => a.replace(/^www\./, "") === b.replace(/^www\./, "");
// App and widget sheets (cart drawers, reviews, wallets) say nothing about the brand's type.
const SKIP_CSS = /component-|vendor|judge|wallet|checkout|shopifycloud|\/apps?\//i;
/** A theme-looking file under /assets/ ("theme.css", "my-base.min.css"). No regex over the whole name: it was quadratic. */
const isThemeCss = (path: string) =>
  path.toLowerCase().split("/").some((name, i, parts) => {
    if (parts[i - 1] !== "assets") return false;
    const word = name.search(/(?:^|[-_.])(?:base|theme|custom|main|style|global)/);
    return word >= 0 && name.lastIndexOf(".css") > word;
  });

export type PageProduct = { title: string; url: string; image: string | null };

/**
 * Brand assets a page points at (parsing only, nothing fetched): logo candidates best first,
 * JSON-LD products, font families, CSS colours. SVG is skipped: we never store or render it.
 */
export function pageAssets(html: string, base: URL) {
  const abs = (s: unknown) => {
    if (typeof s !== "string" || !s.trim()) return null;
    try {
      const u = new URL(decode(s.trim()), base);
      return (u.protocol === "https:" || u.protocol === "http:") && !/\.svgz?$/i.test(u.pathname) ? u.toString() : null;
    } catch {
      return null;
    }
  };
  const nodes = jsonLdNodes(html);
  const types = (n: LdNode) => [n["@type"]].flat().map(String);

  const logos = [
    ...nodes.map((n) => abs(ldImage(n.logo))),
    ...tagAttrs(html, "img")
      // class/id only: alt/src "logo" also matches footer payment and partner badges
      .filter((i) => /logo/i.test(`${i.class ?? ""} ${i.id ?? ""}`))
      .map((i) => abs(i.src)),
  ].filter((u): u is string => u !== null);
  // Site icons are a last resort: often a favicon (ICO) or a square mark rather than the logo.
  const icons = ["apple-touch-icon", "icon", "shortcut icon"]
    .flatMap((r) => tagAttrs(html, "link").filter((l) => (l.rel ?? "").toLowerCase() === r).map((l) => abs(l.href)))
    .filter((u): u is string => u !== null);

  const products: PageProduct[] = nodes
    .filter((n) => types(n).includes("Product") && typeof n.name === "string")
    .map((n) => ({ title: decode(String(n.name)).slice(0, 200), url: abs(n.url) ?? base.toString(), image: abs(ldImage(n.image)) }));

  const links = tagAttrs(html, "link");
  const fonts: string[] = [];
  for (const l of links) {
    if (!/fonts\.googleapis\.com/i.test(l.href ?? "")) continue;
    try {
      for (const f of new URL(l.href, base).searchParams.getAll("family")) fonts.push(...f.split("|").map((x) => cleanFont(x.split(":")[0])));
    } catch {
      // malformed font link
    }
  }
  fonts.push(...fontFamilies(html));

  // The brand's own theme sheets (same site, www or not, or Shopify's CDN), theme-looking files first.
  const stylesheets = links
    .filter((l) => (l.rel ?? "").toLowerCase().split(/\s+/).includes("stylesheet"))
    .flatMap((l) => {
      try {
        const u = new URL(decode(l.href ?? ""), base);
        const ours = sameSite(u.hostname, base.hostname) || (u.hostname === "cdn.shopify.com" && u.pathname.includes("/assets/"));
        return (u.protocol === "https:" || u.protocol === "http:") && ours && !SKIP_CSS.test(u.pathname) ? [u.toString()] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => Number(isThemeCss(new URL(b).pathname)) - Number(isThemeCss(new URL(a).pathname)))
    .slice(0, 4);

  const metas = tagAttrs(html, "meta");
  const siteName =
    cleanBrandName(metas.find((m) => m.property?.toLowerCase() === "og:site_name")?.content) ??
    nodes.filter((n) => types(n).some((t) => ["Organization", "Corporation", "Store", "OnlineStore", "WebSite"].includes(t))).map((n) => cleanBrandName(n.name)).find(Boolean) ??
    cleanBrandName(metas.find((m) => m.name?.toLowerCase() === "application-name")?.content);

  const themeColor = metas.find((m) => m.name?.toLowerCase() === "theme-color")?.content || null;
  // Theme CSS variables include unused colour schemes and theme defaults (Shopify Dawn's blue), so they rank last.
  const cssColors = [...html.matchAll(/(?<![\w-])--color[\w-]*\s*:\s*([^;}"]+)/gi)].map((m) => m[1]);

  return {
    logos: [...new Set(logos)],
    icons: [...new Set(icons).difference(new Set(logos))],
    /** Logos drawn as inline SVG in the page (no image file), only ones safe to render. */
    inlineLogos: inlineSvgLogos(html, base),
    products,
    /** One entry per use (repeats kept), so callers can rank by use. */
    fonts: fonts.filter((f) => f && !GENERIC_FONT.test(f) && !ICON_FONT.test(f)),
    siteName: siteName ?? null,
    stylesheets,
    themeColor,
    cssColors,
  };
}
export type PageAssets = ReturnType<typeof pageAssets>;

const MAX_INLINE_SVG = 100_000;
/** Anything that could run code or reach outside the drawing: such SVGs are never rendered. */
const SVG_FORBIDDEN = /<script|<foreignObject|<image\b|<iframe|<embed|<object|<!DOCTYPE|<!ENTITY|@import|javascript:|data:/i;

/** Self-contained drawing only: every href and url() points inside the SVG (#id). */
export function safeSvg(svg: string) {
  if (svg.length > MAX_INLINE_SVG || SVG_FORBIDDEN.test(svg)) return false;
  for (const m of svg.matchAll(/(?:xlink:)?href\s*=\s*["']([^"']*)["']/gi)) if (!m[1].startsWith("#")) return false;
  for (const m of svg.matchAll(/url\(\s*['"]?([^'")]*)/gi)) if (!m[1].startsWith("#")) return false;
  return true;
}

/**
 * Logos drawn as inline <svg> (no image file to download): an SVG inside the link to the homepage, or labelled
 * "logo", or one that draws a "logo" symbol defined elsewhere on the page (<use href="#…logo…">), made standalone.
 * Returns up to 3, each passing safeSvg. ponytail: regex over the HTML, like the rest of this parser.
 */
function inlineSvgLogos(html: string, base: URL): string[] {
  const symbols = new Map<string, string>();
  for (const m of tagBlocks(html, "symbol")) {
    const id = /\bid\s*=\s*["']([^"']+)["']/i.exec(m.attrs)?.[1];
    if (id) symbols.set(id, m.whole);
  }
  const homeLink = (before: string) => {
    const open = before.lastIndexOf("<a ");
    if (open < 0 || before.lastIndexOf("</a>") > open) return false;
    const href = /\bhref\s*=\s*["']([^"']*)["']/i.exec(before.slice(open))?.[1];
    try {
      const u = new URL(decode(href ?? "x:"), base);
      // the site root, or a locale root like /gb/en/
      return sameSite(u.hostname, base.hostname) && /^\/([a-z]{2}([-_][a-z]{2})?\/?){0,2}$/i.test(u.pathname);
    } catch {
      return false;
    }
  };
  const out: string[] = [];
  for (const m of tagBlocks(html, "svg")) {
    if (out.length >= 3) break;
    const svg = m.whole;
    if (svg.length > MAX_INLINE_SVG) continue;
    const open = /^<svg\b[^>]*>/i.exec(svg)![0];
    const use = /<use\b[^<>]*href\s*=\s*["']#([^"']+)["']/i.exec(svg)?.[1];
    const labelled = /logo/i.test(open) || /logo/i.test(use ?? "");
    if (!labelled && !homeLink(html.slice(Math.max(0, m.index - 600), m.index))) continue;
    // Small square drawings in the header link are interface icons (heart, cart, dot), not the logo.
    const box = /\bviewBox\s*=\s*["'][\d.-]+[\s,]+[\d.-]+[\s,]+([\d.]+)[\s,]+([\d.]+)["']/i.exec(open);
    const attr = (name: string) => Number(new RegExp(`\\b${name}\\s*=\\s*["']?([\\d.]+)`, "i").exec(open)?.[1] ?? 0);
    const [w, h] = box ? [Number(box[1]), Number(box[2])] : [attr("width"), attr("height")];
    if (!labelled && w > 0 && w <= 64 && h <= 64 && w / h >= 0.75 && w / h <= 1.33) continue;
    let markup = svg;
    if (use && !/<(path|g|rect|circle|polygon|text)\b/i.test(svg)) {
      // Only a reference: draw the referenced symbol as its own SVG.
      const symbol = symbols.get(use);
      const viewBox = symbol && /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(symbol)?.[1];
      if (!symbol || !viewBox) continue;
      markup = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">${symbol.replace(/^<symbol\b[^>]*>/i, "").replace(/<\/symbol>$/i, "")}</svg>`;
    } else if (!/\bxmlns\s*=/.test(open)) {
      markup = svg.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
    }
    if (safeSvg(markup) && !out.includes(markup)) out.push(markup);
  }
  return out;
}

/**
 * A site's robots.txt, RFC 9309 status rules: 2xx → its text; 4xx → none (everything allowed);
 * 5xx, network failure or more than 3 redirects → `disallowAll` (stricter than the RFC's "unavailable" for redirects).
 */
export async function fetchRobots(origin: string, signal?: AbortSignal): Promise<{ txt: string | null; disallowAll: boolean }> {
  const res = await safeFetch(new URL("/robots.txt", origin).toString(), "text/plain", signal).catch(() => null);
  if (res && res.status >= 200 && res.status < 300) return { txt: res.body, disallowAll: false };
  return { txt: null, disallowAll: !res || res.status < 400 || res.status >= 500 };
}

const PRIORITY = /about|a-propos|histoire|story|qui-sommes|collection|produit|product|shop|boutique|catalog|materi|savoir/i;

export type CrawledPage = {
  url: string; title: string | null; description: string | null; text: string; seo?: PageSeo; assets?: PageAssets;
  /** The page was larger than PAGE_BYTES and its end wasn't read: something not found may still be there. */
  truncated?: true;
};

/** A page a crawl didn't read, and why ("HTTP 404 text/html", ROBOTS_REFUSED, a network error). */
export type CrawlFailure = { url: string; error: string };
export const ROBOTS_REFUSED = "disallowed by robots.txt";

/** One page fetched and read. Throws a CrawlError ("HTTP 404 …") when it doesn't answer 200 with HTML. */
export async function readPage(raw: string, signal?: AbortSignal): Promise<{ page: CrawledPage; url: URL; links: string[] }> {
  const res = await safeFetch(raw, "text/html", signal, PAGE_BYTES);
  if (res.status !== 200 || !res.contentType.includes("html")) throw new CrawlError(`HTTP ${res.status} ${res.contentType}`);
  if (res.url.href.length > MAX_URL) throw new CrawlError("Address too long");
  const { links, ...page } = extractPage(res.body, res.url, res.headers.get("x-robots-tag"));
  return { page: { url: res.url.toString(), ...page, ...(res.truncated && { truncated: true as const }) }, url: res.url, links };
}

/** At most MAX_PAGES pages read, MAX_TRIES tried and, unless the caller gives its own `signal`, CRAWL_MS in all. */
export async function crawlSite(startUrl: string, onPage?: (p: CrawledPage) => Promise<void>, signal = AbortSignal.timeout(CRAWL_MS)) {
  const start = await assertPublicUrl(startUrl);
  // Lenient on purpose: a robots.txt that fails (5xx, unreachable) reads as no rules here, so one bad answer doesn't
  // leave Research and the site checks with no pages. The product-page reader, which comes back daily, is strict.
  const { txt: robotsTxt, disallowAll: robotsUnavailable } = await fetchRobots(start.origin, signal);
  const rules = robotsRules(robotsTxt ?? "", ROBOTS_AGENT);
  const allowed = (u: string) => robotsAllows(rules, robotsPath(u));

  const queue = [start.toString()];
  const seen = new Set(queue);
  const read = new Set<string>(); // final addresses: several links can redirect to one page
  const discovered = new Set<string>(); // every same-origin link seen, for callers that need more than MAX_PAGES
  const pages: CrawledPage[] = [];
  const failures: CrawlFailure[] = [];

  for (let tries = 0; queue.length && pages.length < MAX_PAGES && tries < MAX_TRIES && !signal.aborted; ) {
    const next = queue.shift()!;
    if (!allowed(next)) {
      failures.push({ url: next, error: ROBOTS_REFUSED });
      continue;
    }
    tries++;
    try {
      const { page, url, links } = await readPage(next, signal);
      if (read.has(page.url)) continue;
      // The first page read decides the site (the address typed may have moved); a link that leaves it isn't the brand's page.
      if (pages.length && !sameSite(url.hostname, new URL(pages[0].url).hostname)) throw new CrawlError("Redirected to another site");
      // An allowed link can redirect to a page that isn't.
      if (pages.length && !allowed(page.url)) throw new CrawlError(ROBOTS_REFUSED);
      read.add(page.url);
      seen.add(page.url);
      pages.push(page);
      await onPage?.(page);
      links.forEach((l) => discovered.add(l));
      const fresh = links.filter((l) => !seen.has(l));
      fresh.sort((a, b) => Number(PRIORITY.test(b)) - Number(PRIORITY.test(a)) || a.length - b.length);
      for (const l of fresh.slice(0, 30)) {
        seen.add(l);
        queue.push(l);
      }
    } catch (error) {
      const message = String(error instanceof Error ? error.message : error);
      failures.push({ url: next, error: message });
      if (message.startsWith("HTTP 429")) break; // asked to slow down
    }
  }
  return { pages, failures, robotsTxt, robotsUnavailable, links: [...discovered] };
}
