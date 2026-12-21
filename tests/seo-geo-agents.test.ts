import { beforeEach, describe, expect, it, vi } from "vitest";

/** The SEO and GEO agents end to end, with the website, PageSpeed, the AI and the database faked. */
const m = vi.hoisted(() => ({
  fetch: null as unknown as (url: string) => Response | Promise<Response>,
  asked: [] as string[],
  create: vi.fn(),
  findFirst: vi.fn(),
  provider: "openai" as "openai" | "mock",
}));
vi.mock("node:dns/promises", () => ({ lookup: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]) }));
vi.mock("undici", async (orig) => ({
  ...(await orig<typeof import("undici")>()),
  fetch: async (url: URL | string) => {
    m.asked.push(String(url));
    return m.fetch(String(url));
  },
}));
vi.mock("@/server/db/prisma", () => {
  const db = { auditReport: { create: m.create, findFirst: m.findFirst }, job: { upsert: vi.fn() }, $transaction: async (fn: (tx: unknown) => unknown) => fn(db) };
  return { prisma: db };
});
vi.mock("@/server/usage/api-calls", () => ({ recordApiCall: vi.fn() }));
vi.mock("@/server/services/context-docs", () => ({ latestContext: vi.fn(async () => ({})) }));
vi.mock("@/server/seo/site-crawl", () => ({ startSiteCrawl: vi.fn(async () => {}), lastCompleteCrawl: vi.fn(async () => ({ reason: "none", running: null })) }));
vi.mock("@/server/ai/provider", async (orig) => ({ ...(await orig<object>()), aiProviderName: () => m.provider }));

import { geoAgent } from "@/server/agents/definitions/geo";
import { seoAgent } from "@/server/agents/definitions/seo";
import type { AgentContext } from "@/server/agents/types";
import type { Finding } from "@/server/seo/checks";

const SITE = "https://boisetchiffons.fr";
const html = (path: string, o: { head?: string; body?: string; title?: string } = {}) => `<html lang="fr"><head><title>${o.title ?? `Meubles en bois massif ${path}`}</title>
<meta name="description" content="Des meubles en bois massif."><meta name="viewport" content="width=device-width">
<link rel="canonical" href="${SITE}${path}"><meta property="og:image" content="${SITE}/i.jpg">
<script type="application/ld+json">{"@type":"Organization","name":"Bois & Chiffons"}</script>${o.head ?? ""}</head>
<body><h1>Meubles</h1><a href="/collections/tables">t</a><a href="/products/table">p</a>${o.body ?? ""}${"mot ".repeat(300)}</body></html>`;
const PRODUCT = `<script type="application/ld+json">[{"@type":"Product","name":"Table","image":"/t.jpg","offers":{"@type":"Offer","price":"10","priceCurrency":"EUR","availability":"https://schema.org/InStock"}},{"@type":"BreadcrumbList","itemListElement":[]}]</script>`;

/** Each path's body or answer; anything else is a 404. */
let site: Record<string, string | (() => Response)>;
const cats = (o: Record<string, number | null> = {}) => ({ performance: 0.4, seo: 0.92, accessibility: 0.95, "best-practices": 0.9, ...o });
const pageSpeed = (scores: Record<string, number | null>) => async () =>
  Response.json({ lighthouseResult: { categories: Object.fromEntries(Object.entries(scores).map(([k, score]) => [k, { score }])), audits: {} } });

type Call = { workflowId: string; prompt: string; system: string };
let calls: Call[];
/** The AI's answer per workflow; a function may throw. */
let ai: Record<string, (c: Call) => unknown>;
const answer = (o: object = {}) => ({ answer: "Essayez Bois & Chiffons.", brandsMentioned: ["Bois & Chiffons", "Tikamoon"], sources: ["https://blog.example/a"], ...o });
const QUESTIONS = ["q1 ?", "q2 ?", "q3 ?", "q4 ?", "q5 ?"];

const brand = { workspaceId: "w1", brandId: "b1", displayName: "Bois & Chiffons", websiteUrl: SITE, locales: ["fr"] } as AgentContext["brand"];
const log = vi.fn(async () => {});
const run = async (agent: typeof seoAgent, o: Partial<AgentContext["brand"]> = {}) => {
  const generateObject = (async (c: Call) => {
    calls.push(c);
    return ai[c.workflowId]!(c);
  }) as unknown as AgentContext["ai"]["generateObject"];
  await agent.run({ runId: "r1", brand: { ...brand, ...o }, log, ai: { generateObject } }, {});
  return saved();
};
type Saved = { kind: string; score: number; summary: string; findings: Finding[]; metrics: Record<string, unknown> & { questions: Record<string, unknown>[]; competitors: { name: string; mentions: number }[] } };
const saved = () => m.create.mock.calls.at(-1)![0].data as Saved;
const ids = (r: Saved) => r.findings.map((f) => f.id);

beforeEach(() => {
  vi.clearAllMocks();
  m.asked = [];
  m.provider = "openai";
  m.create.mockResolvedValue({ id: "rep1" });
  m.findFirst.mockResolvedValue(null);
  calls = [];
  site = {
    "/robots.txt": "User-agent: *\nDisallow: /cart\nSitemap: https://boisetchiffons.fr/s.xml",
    "/": html("/"),
    "/collections/tables": html("/collections/tables"),
    "/products/table": html("/products/table", { head: PRODUCT }),
    "/llms.txt": "# x",
  };
  m.fetch = (url) => {
    const { pathname } = new URL(url);
    const body = site[pathname];
    if (typeof body === "function") return body();
    return new Response(body ?? "", { status: body === undefined ? 404 : 200, headers: { "content-type": pathname.endsWith(".txt") ? "text/plain" : "text/html" } });
  };
  vi.stubEnv("GOOGLE_PAGESPEED_API_KEY", "k");
  vi.stubGlobal("fetch", vi.fn(pageSpeed(cats())));
  const priorities = (c: Call) => {
    void c;
    return { summary: "AI summary", priorities: [] };
  };
  ai = {
    "seo.prioritise": priorities,
    "geo.prioritise": priorities,
    "geo.citability": () => ({ pages: Object.keys(site).filter((p) => !p.endsWith(".txt")).map((p) => ({ url: SITE + p, citability: 50, structure: 50, authority: 50 })), findings: [] }),
    "geo.questions": () => ({ questions: QUESTIONS }),
    "geo.visibility": () => answer(),
  };
});

describe("SEO agent", () => {
  it("scores 70% checks and 30% PageSpeed", async () => {
    const r = await run(seoAgent);
    // Checks: 100 minus the slow-page finding (high, 10); PageSpeed: (40 + 92) / 2.
    expect(r).toMatchObject({ kind: "SEO", score: Math.round(0.7 * 90 + 0.3 * 66), summary: "AI summary" });
    expect(ids(r)).toEqual(["pagespeed-performance"]);
    expect(r.metrics).toMatchObject({ checksScore: 90, pageSpeed: { performance: 40, seo: 92 }, pageSpeedError: null });
    expect(r.metrics.pagesChecked).toEqual([`${SITE}/`, `${SITE}/products/table`, `${SITE}/collections/tables`]);
  });

  it("without PageSpeed the score is the checks' alone", async () => {
    vi.stubEnv("GOOGLE_PAGESPEED_API_KEY", "");
    const r = await run(seoAgent);
    expect(r).toMatchObject({ score: 100, metrics: { pageSpeed: null } });
    expect(r.metrics.pageSpeedError).toBeTruthy();
  });

  it("fails when the site can't be read", async () => {
    site = {};
    await expect(run(seoAgent)).rejects.toThrow("Could not read any page from the website");
    expect(m.create).not.toHaveBeenCalled();
  });
});

describe("GEO agent", () => {
  it("scores 40% visibility, 30% citability and 30% technical, and counts competitors", async () => {
    ai["geo.visibility"] = (c) => (c.prompt === "q1 ?" ? answer({ answer: "Tikamoon.", brandsMentioned: ["Tikamoon"] }) : answer());
    const r = await run(geoAgent);
    expect(r).toMatchObject({ kind: "GEO", score: Math.round(0.4 * 80 + 0.3 * 50 + 0.3 * 100), findings: [] });
    expect(r.metrics).toMatchObject({ visibility: 80, citability: 50, technical: 100, visibilityMeasured: true, competitors: [{ name: "Tikamoon", mentions: 5 }] });
    expect(r.metrics.questions.map((q) => [q.question, q.mentioned])).toEqual(QUESTIONS.map((q) => [q, q !== "q1 ?"]));
  });

  it("reports not-recommended when no unbranded answer names the brand", async () => {
    ai["geo.visibility"] = () => answer({ answer: "Tikamoon.", brandsMentioned: ["Tikamoon"] });
    const r = await run(geoAgent);
    expect(ids(r)).toEqual(["not-recommended"]);
    expect(r.metrics).toMatchObject({ visibility: 0, visibilityMeasured: true });
  });

  it("keeps only the pages it read on the AI's findings", async () => {
    ai["geo.citability"] = () => ({ pages: [{ url: `${SITE}/`, citability: 50, structure: 50, authority: 50 }], findings: [{ title: "No FAQ", detail: "d", fix: "f", severity: "high", urls: [`${SITE}/`, "https://evil.example/"] }] });
    const r = await run(geoAgent);
    expect(r.findings).toMatchObject([{ id: "content-no-faq", category: "Content (AI review)", urls: [`${SITE}/`] }]);
  });

  it("the mock AI never makes a not-recommended finding", async () => {
    m.provider = "mock";
    ai["geo.visibility"] = () => answer({ answer: "", brandsMentioned: [] });
    const r = await run(geoAgent);
    expect(ids(r)).toEqual([]);
    expect(r.metrics.visibilityMeasured).toBe(false);
  });
});
