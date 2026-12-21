import { afterEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  // What the pinned (connect-time) lookup sees; the pre-check below always sees a public address.
  connectAddress: "127.0.0.1",
  fetch: null as null | ((url: URL | string, init?: unknown) => Promise<Response>),
}));
vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]) }));
vi.mock("node:dns", () => ({
  lookup: (_h: string, opts: { all?: boolean }, cb: (...a: unknown[]) => void) => {
    const a = { address: m.connectAddress, family: m.connectAddress.includes(":") ? 6 : 4 };
    if (opts.all) cb(null, [a]);
    else cb(null, a.address, a.family);
  },
}));
vi.mock("undici", async (orig) => {
  const actual = await orig<typeof import("undici")>();
  return { ...actual, fetch: (url: URL | string, init?: unknown) => (m.fetch ?? (actual.fetch as never as NonNullable<typeof m.fetch>))(url, init) };
});

import { CrawlError, crawlSite, extractPage, fetchRobots, jsonLdNodes, pageLinks, pinnedLookup, ROBOTS_AGENT, robotsAllows, robotsGroups, robotsRules, robotsSitemaps, safeFetch, safeFetchBytes, sameSite, USER_AGENT } from "@/server/research/crawl";

afterEach(() => {
  m.fetch = null;
  m.connectAddress = "127.0.0.1";
});

const allows = (txt: string, path: string, agent = ROBOTS_AGENT) => robotsAllows(robotsRules(txt, agent), path);
const lookupOne = (all: boolean) =>
  new Promise<unknown[]>((ok) => pinnedLookup("x.example", { all }, (...a: unknown[]) => ok(a)));

describe("pinned lookup", () => {
  it("refuses a host that passed the check but rebinds to 127.0.0.1 at connect", async () => {
    const err = await safeFetch("http://rebind.example/").then(() => null, (e: unknown) => e as Error & { cause?: Error });
    expect(err).not.toBeNull();
    expect(String(err?.cause?.message ?? err?.message)).toMatch(/Private or local/);
    expect(err?.cause).toBeInstanceOf(CrawlError);
  });

  it("refuses an IPv6 loopback at connect too", async () => {
    m.connectAddress = "::1";
    const err = await safeFetch("http://rebind.example/").then(() => null, (e: unknown) => e as Error & { cause?: Error });
    expect(err?.cause).toBeInstanceOf(CrawlError);
  });

  it("answers single-address lookups (options.all false) with the checked address", async () => {
    m.connectAddress = "2606:4700::1111";
    expect(await lookupOne(false)).toEqual([null, "2606:4700::1111", 6]);
    expect(await lookupOne(true)).toEqual([null, [{ address: "2606:4700::1111", family: 6 }]]);
    m.connectAddress = "10.0.0.1";
    expect((await lookupOne(false))[0]).toBeInstanceOf(CrawlError);
  });
});

describe("robots.txt", () => {
  const txt = [
    "User-agent: *",
    "Disallow: /",
    "Crawl-delay: 2",
    "",
    "User-agent: BrandpilotResearchBot",
    "Disallow: /cart",
    "Disallow: /*?sort=",
    "Allow: /cart/share",
    "Disallow: /exact$",
    "Crawl-delay: 5",
    "",
    "Sitemap: https://shop.example/sitemap.xml",
    "sitemap: https://shop.example/products.xml # products",
  ].join("\n");

  it("own group wins over *", () => {
    expect(ROBOTS_AGENT).toBe("BrandpilotResearchBot");
    expect(allows(txt, "/products/table")).toBe(true);
    expect(allows(txt, "/products/table", "OtherBot")).toBe(false);
  });

  it("a versioned User-agent line matches our token", () => {
    expect(allows("User-agent: BrandpilotResearchBot/0.1\nDisallow: /\n", "/x")).toBe(false);
  });

  it("Allow beats a shorter Disallow; wildcards and $ match", () => {
    expect(allows(txt, "/cart")).toBe(false);
    expect(allows(txt, "/cart/share/1")).toBe(true);
    expect(allows(txt, "/c/tables?sort=price")).toBe(false);
    expect(allows(txt, "/exact")).toBe(false);
    expect(allows(txt, "/exact/more")).toBe(true);
    // equal length: Allow wins
    expect(allows("User-agent: *\nDisallow: /a\nAllow: /a\n", "/a")).toBe(true);
    expect(allows("", "/anything")).toBe(true);
    expect(allows("User-agent: *\nDisallow: /a*b*c$\n", "/axxbyyc")).toBe(false);
    expect(allows("User-agent: *\nDisallow: /a*b*c$\n", "/axxbyycd")).toBe(true);
    expect(allows("User-agent: *\nDisallow: /*c$\n", "/c")).toBe(false); // a star may match nothing
  });

  it("past 10 wildcards a rule errs towards blocking: a Disallow is cut there, an Allow dropped", () => {
    const stars = (n: number) => `/${"*a".repeat(n)}`;
    expect(allows(`User-agent: *\nDisallow: ${stars(10)}b\n`, `/${"a".repeat(20)}`)).toBe(true);
    expect(allows(`User-agent: *\nDisallow: ${stars(12)}b$\n`, `/${"a".repeat(20)}`)).toBe(false);
    expect(allows(`User-agent: *\nDisallow: ${stars(12)}b\n`, "/shop")).toBe(true);
    expect(allows(`User-agent: *\nDisallow: /\nAllow: ${stars(10)}\n`, `/${"a".repeat(20)}`)).toBe(true);
    expect(allows(`User-agent: *\nDisallow: /\nAllow: ${stars(12)}\n`, `/${"a".repeat(20)}`)).toBe(false);
    // Stars in a row are one.
    expect(allows(`User-agent: *\nDisallow: /\nAllow: /shop/${"*".repeat(40)}.html$\n`, "/shop/a.html")).toBe(true);
  });

  it("Shopify's own rules", () => {
    const shopify = `User-agent: *
Disallow: /a/downloads/-/*
Disallow: /admin
Disallow: /cart
Disallow: /checkouts/
Disallow: /account
Disallow: /collections/*sort_by*
Disallow: /*/collections/*sort_by*
Disallow: /collections/*+*
Disallow: /collections/*%2B*
Disallow: /collections/*filter*&*filter*
Disallow: /*/collections/*filter*&*filter*
Disallow: /blogs/*+*
Disallow: /*?*oseid=*
Disallow: /*preview_theme_id*
Disallow: /policies/
Disallow: /*/policies/
Disallow: /*/*?*ls=*&ls=*
Disallow: /search
Disallow: /cdn/wpm/*.js
Disallow: /recommendations/products
Disallow: /*/recommendations/products
Sitemap: https://shop.example/sitemap.xml
`;
    const answers = {
      "/": true, "/products/table": true, "/en/products/table?variant=1": true, "/collections/tables": true, "/collections/tables?page=2": true,
      "/collections/tables?filter.v.price.gte=1": true, "/blogs/news/a": true, "/pages/cartes": true, "/cdn/shop/a.js": true,
      "/admin": false, "/cart": false, "/account/login": false, "/checkouts/x": false, "/search?q=a": false, "/policies/refund": false, "/en/policies/refund": false,
      "/collections/tables?sort_by=price": false, "/en/collections/tables?sort_by=price": false, "/collections/a+b": false, "/collections/a%2Bb": false,
      "/collections/tables?filter.a=1&filter.b=2": false, "/products/a?_pos=1&oseid=x": false, "/?preview_theme_id=1": false, "/cdn/wpm/b1.js": false,
      "/en/a?ls=fr&ls=en": false, "/a/downloads/-/x": false,
    };
    expect(Object.fromEntries(Object.keys(answers).map((p) => [p, allows(shopify, p)]))).toEqual(answers);
  });

  it("a hostile robots.txt stays cheap: capped rules, no backtracking", () => {
    const hostile = "User-agent: *\n" + Array.from({ length: 5000 }, () => `Disallow: /${"*a".repeat(250)}b\n`).join("");
    const rules = robotsRules(hostile, ROBOTS_AGENT);
    expect(rules.disallow.length).toBeLessThanOrEqual(1000);
    expect(robotsRules(`User-agent: *\nDisallow: /${"x".repeat(600)}\n`, ROBOTS_AGENT).disallow).toEqual([]);
    const path = "/" + "a".repeat(1999);
    // A backtracking matcher wouldn't finish one check against this path, so 20 checks in 2 s still catches it, with
    // room for a busy machine.
    const started = performance.now();
    for (let i = 0; i < 20; i++) robotsAllows(rules, path);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("Crawl-delay and Sitemap lines read", () => {
    expect(robotsRules(txt, ROBOTS_AGENT).crawlDelay).toBe(5);
    expect(robotsRules(txt, "OtherBot").crawlDelay).toBe(2);
    expect(robotsRules("User-agent: *\nCrawl-delay: soon\n", ROBOTS_AGENT).crawlDelay).toBeNull();
    expect(robotsSitemaps(txt)).toEqual(["https://shop.example/sitemap.xml", "https://shop.example/products.xml"]);
    expect(robotsGroups(txt).get("brandpilotresearchbot")?.allow).toEqual(["/cart/share"]);
  });

  it("a hostile wildcard rule stays fast", () => {
    const rule = `/${"*a".repeat(200)}b`;
    const t = Date.now();
    expect(allows(`User-agent: *\nDisallow: ${rule}\n`, `/${"a".repeat(2000)}`)).toBe(false); // cut at 10 wildcards
    expect(Date.now() - t).toBeLessThan(500);
  });
});

describe("fetchRobots", () => {
  const status = (code: number) => {
    m.fetch = async () => new Response(code === 200 ? "User-agent: *\nDisallow: /a\n" : "", { status: code });
    return fetchRobots("https://shop.example");
  };

  it("2xx text, 4xx allow all, 5xx and failures disallow all", async () => {
    await expect(status(200)).resolves.toEqual({ txt: "User-agent: *\nDisallow: /a\n", disallowAll: false });
    await expect(status(404)).resolves.toEqual({ txt: null, disallowAll: false });
    await expect(status(503)).resolves.toEqual({ txt: null, disallowAll: true });
    m.fetch = async () => {
      throw new TypeError("fetch failed");
    };
    await expect(fetchRobots("https://shop.example")).resolves.toEqual({ txt: null, disallowAll: true });
  });
});

describe("crawlSite", () => {
  it("skips disallowed pages and still follows the rest (behaviour unchanged)", async () => {
    const pages: Record<string, string> = {
      "/robots.txt": "User-agent: *\nDisallow: /account\n",
      "/": '<title>Home</title><a href="/account">a</a><a href="/about">b</a>',
      "/about": "<title>About</title>",
    };
    m.fetch = async (url) => {
      const path = new URL(String(url)).pathname;
      const body = pages[path];
      return new Response(body ?? "", { status: body === undefined ? 404 : 200, headers: { "content-type": path.endsWith(".txt") ? "text/plain" : "text/html" } });
    };
    const res = await crawlSite("https://shop.example/");
    expect(res.pages.map((p) => p.title)).toEqual(["Home", "About"]);
    expect(res.failures).toEqual([{ url: "https://shop.example/account", error: "disallowed by robots.txt" }]);
  });

  it("still reads the site when robots.txt answers 5xx (only the product-page reader is strict)", async () => {
    m.fetch = async (url) =>
      new Response("<title>x</title>", { status: String(url).endsWith("robots.txt") ? 500 : 200, headers: { "content-type": "text/html" } });
    const res = await crawlSite("https://shop.example/");
    expect(res.pages.map((p) => p.title)).toEqual(["x"]);
  });
});

describe("crawlSite limits", () => {
  const PAGE = { "content-type": "text/html" };
  /** Seven good pages; every other link behaves as `rest` says. */
  const serve = (rest: (url: URL) => Response) => {
    const asked: string[] = [];
    m.fetch = async (raw) => {
      const url = new URL(String(raw));
      asked.push(url.pathname);
      if (url.pathname === "/robots.txt") return new Response("", { status: 404 });
      if (url.pathname === "/" || /^\/good/.test(url.pathname)) {
        const links = Array.from({ length: 30 }, (_, i) => `<a href="/bad${asked.length}-${i}">x</a>`).join("");
        return new Response(`<title>${url.pathname}</title><a href="/good${asked.length}">g</a>${links}`, { headers: PAGE });
      }
      return rest(url);
    };
    return asked;
  };

  it("stops after 24 pages tried, however many links fail", async () => {
    const asked = serve(() => new Response("", { status: 404, headers: PAGE }));
    const res = await crawlSite("https://shop.example/");
    expect(asked.filter((p) => p !== "/robots.txt").length).toBeLessThanOrEqual(24);
    expect(res.pages.length).toBeGreaterThan(0);
  });

  it("stops at the first 429 and keeps the pages read", async () => {
    const asked = serve(() => new Response("", { status: 404, headers: PAGE }));
    const first = m.fetch!;
    m.fetch = async (raw, init) => (asked.length >= 3 ? new Response("", { status: 429, headers: PAGE }) : first(raw, init));
    const res = await crawlSite("https://shop.example/");
    expect(res.failures.filter((f) => f.error.startsWith("HTTP 429"))).toHaveLength(1);
    expect(res.pages.length).toBeGreaterThan(0);
  });

  it("one time limit ends it, keeping the pages read", async () => {
    const stop = new AbortController();
    const asked = serve(() => {
      stop.abort();
      throw new Error("aborted");
    });
    const res = await crawlSite("https://shop.example/", undefined, stop.signal);
    expect(res.pages.length).toBeGreaterThan(0);
    expect(asked.at(-1)).toMatch(/^\/bad/); // nothing asked for after the limit
  });

  it("doesn't use a page robots.txt forbids that an allowed link redirects to", async () => {
    m.fetch = async (raw) => {
      const { pathname } = new URL(String(raw));
      if (pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /products/");
      if (pathname === "/collections/a") return new Response(null, { status: 302, headers: { location: "/products/secret" } });
      return new Response(`<title>${pathname}</title><a href="/collections/a">a</a>`, { headers: PAGE });
    };
    const res = await crawlSite("https://shop.example/");
    expect(res.pages.map((p) => p.url)).toEqual(["https://shop.example/"]);
    expect(res.failures).toEqual([{ url: "https://shop.example/collections/a", error: "disallowed by robots.txt" }]);
  });

  it("follows and reports no address over 2,000 characters", async () => {
    const long = `/collections/${"a".repeat(3_000)}`;
    m.fetch = async (raw) => {
      const { pathname } = new URL(String(raw));
      if (pathname === "/robots.txt") return new Response("", { status: 404 });
      if (pathname === "/moved") return new Response(null, { status: 302, headers: { location: long } });
      return new Response(`<title>x</title><a href="${long}">a</a><a href="/moved">b</a><a href="/ok?${"q".repeat(3_000)}">c</a>`, { headers: PAGE });
    };
    const res = await crawlSite("https://shop.example/");
    expect(res.pages.map((p) => p.url)).toEqual(["https://shop.example/", "https://shop.example/ok"]);
    expect(res.failures).toEqual([{ url: "https://shop.example/moved", error: "Address too long" }]);
    expect(res.links.every((l) => l.length <= 2_000)).toBe(true);
    const social = extractPage(`<a href="https://instagram.com/${"a".repeat(3_000)}">i</a><a href="https://instagram.com/shop">i</a>`, new URL("https://shop.example/"));
    expect(JSON.stringify(social)).toContain("instagram.com/shop");
    expect(JSON.stringify(social).length).toBeLessThan(2_000);
  });

  it("reads a redirecting home page once, and never another site's page", async () => {
    m.fetch = async (raw) => {
      const url = new URL(String(raw));
      if (url.pathname === "/robots.txt") return new Response("", { status: 404 });
      if (url.hostname === "shop.example") return new Response(null, { status: 301, headers: { location: `https://www.shop.example${url.pathname}` } });
      if (url.hostname === "other.example") return new Response("<title>theirs</title>", { headers: PAGE });
      if (url.pathname === "/away") return new Response(null, { status: 302, headers: { location: "https://other.example/x" } });
      return new Response(`<title>${url.pathname}</title><a href="/">h</a><a href="/a">a</a><a href="/away">b</a>`, { headers: PAGE });
    };
    const res = await crawlSite("https://shop.example/");
    expect(res.pages.map((p) => p.url)).toEqual(["https://www.shop.example/", "https://www.shop.example/a"]);
    expect(res.failures).toEqual([{ url: "https://www.shop.example/away", error: "Redirected to another site" }]);
  });

  it("reads a page past 1 MB to its end, and marks one past 3 MB as cut", async () => {
    let size = 1_200_000;
    m.fetch = async (raw) =>
      String(raw).endsWith("robots.txt") ? new Response("", { status: 404 }) : new Response(new Blob([" ".repeat(size), "<h1>End</h1>"]).stream(), { headers: PAGE });
    const [whole] = (await crawlSite("https://shop.example/")).pages;
    expect([whole!.seo!.h1Count, whole!.truncated]).toEqual([1, undefined]);
    size = 3_100_000;
    expect((await crawlSite("https://shop.example/")).pages[0]!.truncated).toBe(true);
  });

  it("says when robots.txt couldn't be read", async () => {
    m.fetch = async (raw) => new Response("<title>x</title>", { status: String(raw).endsWith("robots.txt") ? 503 : 200, headers: PAGE });
    expect((await crawlSite("https://shop.example/")).robotsUnavailable).toBe(true);
  });
});

describe("jsonLdNodes", () => {
  it("flattens @graph and skips broken blocks", () => {
    const html = `<script type="application/ld+json">{"@graph":[{"@type":"Product","name":"Table"}]}</script><script type="application/ld+json">{bad</script>`;
    expect(jsonLdNodes(html).some((n) => n["@type"] === "Product")).toBe(true);
  });
});

describe("safeFetchBytes redirects", () => {
  const hops = (n: number) => {
    m.fetch = async (url) => {
      const step = Number(new URL(String(url)).pathname.slice(1) || 0);
      return step < n ? new Response(null, { status: 301, headers: { location: `/${step + 1}` } }) : new Response("ok", { status: 200 });
    };
  };

  it("says how many hops it followed, sending our user agent on every hop", async () => {
    hops(0);
    expect((await safeFetchBytes("https://shop.example/", "*/*", 10)).redirects).toBe(0);
    hops(2);
    const agents: string[] = [];
    const follow = m.fetch!;
    m.fetch = async (url, init) => {
      agents.push((init as { headers: Record<string, string> }).headers["user-agent"]!);
      return follow(url, init);
    };
    const res = await safeFetchBytes("https://shop.example/", "*/*", 10);
    expect([res.redirects, res.url.pathname, res.status]).toEqual([2, "/2", 200]);
    expect(agents).toEqual([USER_AGENT, USER_AGENT, USER_AGENT]);
  });

  it("throws Too many redirects past 4 hops, and refuses another site with sameSite", async () => {
    hops(9);
    await expect(safeFetchBytes("https://shop.example/", "*/*", 10)).rejects.toThrow("Too many redirects");
    m.fetch = async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } });
    await expect(safeFetchBytes("https://shop.example/", "*/*", 10, undefined, 1000, { sameSite: true })).rejects.toThrow("Redirected to another site");
  });
});

describe("pageLinks", () => {
  const base = new URL("https://shop.example/a/");
  const site = (u: URL) => sameSite(u.hostname, base.hostname);

  it("drops links inside <script> and <template> and templated hrefs, keeps <noscript>", () => {
    const html = [
      '<a href="/real">r</a>',
      `<script>document.write('<a href="/in-script">x</a>')</script>`,
      '<template><a href="/in-template">x</a></template>',
      '<noscript><a href="/no-js">n</a></noscript>',
      '<a href="/products/{{ product.handle }}">t</a>',
      '<a href="/p/${id}">t</a>',
      '<a href="/c/%7B%7Bhandle%7D%7D">t</a>',
      '<a href="{% url %}">t</a>',
    ].join("");
    expect(pageLinks(html, base, site)).toEqual(["https://shop.example/real", "https://shop.example/no-js"]);
  });

  it("keeps www. and the bare host with sameSite; drops other hosts, non-http, fragments and queries", () => {
    const html = '<a href="https://www.shop.example/x?y=1#z">a</a><a href="https://other.example/">b</a><a href="mailto:a@b.c">c</a><a href="javascript:void(0)">d</a><a href="rel">e</a><a href="#top">f</a>';
    expect(pageLinks(html, base, site)).toEqual(["https://www.shop.example/x", "https://shop.example/a/rel"]);
  });

  it("sees unquoted links, skips /cdn-cgi/, and keeps a script address's query only when asked", () => {
    const html = '<a class=x href=/products/a>a</a><a href="/cdn-cgi/l/email-protection#ab">m</a><a href="/product.php?id=3&amp;b=1#z">p</a><a href="/c?sort=price">c</a>';
    expect(pageLinks(html, base, site)).toEqual(["https://shop.example/products/a", "https://shop.example/product.php", "https://shop.example/c"]);
    expect(pageLinks(html, base, site, { scriptQuery: true })).toEqual(["https://shop.example/products/a", "https://shop.example/product.php?id=3&b=1", "https://shop.example/c"]);
  });

  it("stays fast on a page of unclosed <a tags", () => {
    const t = Date.now();
    expect(pageLinks("<a ".repeat(1_000_000), base, site)).toEqual([]);
    expect(Date.now() - t).toBeLessThan(2_000);
  });

  it("extractPage keeps its same-origin rule (www. differs, files skipped)", () => {
    const html = '<a href="/b">a</a><a href="https://www.shop.example/c">b</a><a href="/d.pdf">c</a>';
    expect(extractPage(html, base).links).toEqual(["https://shop.example/b"]);
  });
});
