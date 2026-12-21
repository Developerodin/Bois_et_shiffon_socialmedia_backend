import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { PROMPT_VERSION, SEO_SYSTEM } from "@/server/agents/prompts/seo-geo";
import type { AgentContext, AgentDefinition } from "@/server/agents/types";
import { applyPriorities, bySeverity, robotsBlockFinding, scoreFindings, seoChecks, skippedPages, weightedScore, type Finding } from "@/server/seo/checks";
import { linkFindings, linkMetrics } from "@/server/seo/links";
import { lastCompleteCrawl, startSiteCrawl } from "@/server/seo/site-crawl";
import { collectSiteFacts, pageSpeedFindings, runPageSpeed } from "@/server/seo/site-facts";
import { saveAuditReport } from "@/server/services/audit-reports";
import { cleanText, dataBlock } from "@/server/text";

const Prioritised = z.object({
  summary: z.string().min(1),
  priorities: z.array(z.object({ findingId: z.string(), why: z.string() })),
});

/**
 * The last step of both audits: the AI's summary, and its order for the findings. Everything it describes is already
 * measured (and, for GEO, paid for), so if it fails the audit is still saved: the `plain` summary, worst findings first.
 */
export async function prioritise(ctx: AgentContext, findings: Finding[], o: { kind: "seo" | "geo"; system: string; data: object; plain: string }) {
  try {
    const ai = await ctx.ai.generateObject({
      workflowId: `${o.kind}.prioritise`,
      promptVersion: PROMPT_VERSION,
      schema: Prioritised,
      schemaName: `${o.kind}_priorities`,
      system: o.system,
      // Pages by number only: a link finding's detail already names each address.
      prompt: dataBlock({ ...o.data, findings: findings.map(({ urls, ...f }) => ({ ...f, pages: urls?.length })) }),
      mock: { summary: `${o.plain} Drafted without a real AI provider.`, priorities: findings.map((f) => ({ findingId: f.id, why: f.detail })) },
    });
    return { summary: cleanText(ai.summary, 2_000) || o.plain, findings: applyPriorities(findings, ai.priorities) };
  } catch {
    await ctx.log("WARN", "The AI summary failed: saving the report with a plain one, worst findings first");
    return { summary: o.plain, findings: bySeverity(findings), summaryFallback: true as const };
  }
}

/** The summary of a report whose only finding is that robots.txt kept us from reading the site. */
export const BLOCKED_SUMMARY = "robots.txt doesn't let this audit read the website, so nothing else could be checked. Change robots.txt first, then run the audit again.";

/**
 * SEO agent (Okara "SEO fixes"): technical + on-page audit of the brand's site.
 * Findings and score are deterministic (server/seo/checks.ts); the AI only explains and orders them.
 * ponytail: samples up to 10 pages (8 from the crawl, 2 product pages); raise MAX_PAGES or read the sitemap for full-site audits.
 * Links: each run starts this week's full-site link check (server/seo/site-crawl.ts, its own job chain) and reports the
 * last finished one, so a fix shows as cleared one to two weeks later.
 */
export const seoAgent: AgentDefinition = {
  key: "seo",
  name: "SEO",
  description: "Audits the website's technical and on-page SEO and lists the fixes that matter most.",
  inputSchema: z.object({}).strict(),
  schedule: "weekly",
  async run(ctx) {
    const { brand } = ctx;
    if (!brand.websiteUrl) throw new Error("Brand has no website URL — add one in Context settings");

    await ctx.log("INFO", `Auditing ${brand.websiteUrl}`);
    // PageSpeed runs beside the crawl, from the home page's answer on: it tests the address that answered (a redirect
    // counts in its load time). It never rejects.
    let speedRun: ReturnType<typeof runPageSpeed> | undefined;
    const { facts, failures } = await collectSiteFacts(brand.websiteUrl, (url, title) => {
      speedRun ??= runPageSpeed(url);
      return ctx.log("INFO", `Checked ${title ?? url}`, undefined, { url });
    });
    const ps = await (speedRun ?? runPageSpeed(brand.websiteUrl));
    for (const f of failures.slice(0, 5)) await ctx.log("WARN", `Skipped ${f.url}: ${f.error}`);
    const save = (report: { score: number; summary: string; findings: Finding[]; metrics: Prisma.InputJsonObject }) =>
      saveAuditReport({ workspaceId: brand.workspaceId, brandId: brand.brandId, kind: "SEO", agentRunId: ctx.runId, ...report });
    if (facts.robotsBlocked) {
      const findings = [robotsBlockFinding(facts.robotsTxt, true)!];
      // The score is stored, never shown: reportScore.
      const report = await save({ score: scoreFindings(findings), summary: BLOCKED_SUMMARY, findings, metrics: { robotsBlocked: true, pagesChecked: [], pageSpeed: ps.result, pageSpeedError: ps.error ?? null } });
      await ctx.log("WARN", "robots.txt blocks this audit: the report says so and nothing else", { type: "AuditReport", id: report.id });
      return { score: null, findings: 1, pages: 0 };
    }
    if (facts.pages.length === 0) throw new Error("Could not read any page from the website");
    if (facts.productPagesBlocked) await ctx.log("WARN", "Product pages weren't read: robots.txt keeps crawlers off them");
    if (ps.error) await ctx.log("WARN", `PageSpeed unavailable: ${ps.error}`);

    const scope = { workspaceId: brand.workspaceId, brandId: brand.brandId };
    await startSiteCrawl(scope).catch((e: unknown) => ctx.log("WARN", `Link check not started: ${e instanceof Error ? e.message : String(e)}`));
    // The link check never fails the audit: unreadable, it reports as "none" (no link findings, nothing cleared).
    const links = await lastCompleteCrawl(scope).catch(async (e: unknown) => {
      await ctx.log("WARN", `Link check unavailable: ${e instanceof Error ? e.message : String(e)}`);
      return { reason: "none" as const, running: null };
    });
    const linked = "crawl" in links ? linkFindings(links.rows) : [];
    if (!("crawl" in links)) await ctx.log("INFO", "No finished link check to report yet; this week's runs in the background");

    const notMeasured: string[] = [];
    const findings = [...seoChecks(facts, notMeasured), ...linked, ...(ps.result ? pageSpeedFindings(ps.result) : [])];
    const checksScore = scoreFindings(findings);
    // PageSpeed's 30% is the average of the numbers it gave; with neither, the checks are the whole score.
    const speed = [ps.result?.performance, ps.result?.seo].filter((n): n is number => typeof n === "number");
    const score = weightedScore([[checksScore, 0.7], [speed.length ? speed.reduce((a, b) => a + b, 0) / speed.length : null, 0.3]]);
    await ctx.log("INFO", `${findings.length} issue(s) found, score ${score}/100 — prioritising`);

    const { summary, findings: ordered, summaryFallback } = await prioritise(ctx, findings, {
      kind: "seo",
      system: SEO_SYSTEM,
      data: {
        brand: brand.displayName,
        website: brand.websiteUrl,
        score,
        pageSpeed: ps.result,
        pages: facts.pages.map((p) => ({ url: p.url, title: p.title, words: p.seo?.wordCount, schema: p.seo?.jsonLdTypes })),
      },
      plain: `${findings.length} SEO issue(s) found on ${facts.pages.length} page(s).`,
    });

    const report = await save({
      score,
      summary,
      findings: ordered,
      metrics: {
        pagesChecked: facts.pages.map((p) => p.url),
        // What the clear job needs beside it (finding-tasks.ts): pages gone or not fully checked, and checks not made.
        pagesGone: facts.pagesGone,
        pagesSkipped: skippedPages(facts.pages),
        notMeasured,
        pageSpeed: ps.result,
        pageSpeedError: ps.error ?? null,
        checksScore,
        hasSitemap: facts.hasSitemap,
        hasRobotsTxt: facts.robotsTxt !== null,
        links: "crawl" in links ? linkMetrics(links.crawl, links.rows) : { complete: false, reason: links.reason, running: links.running },
        ...(facts.productPagesBlocked && { productPagesBlocked: true }),
        ...(summaryFallback && { summaryFallback }),
      },
    });
    await ctx.log("SUCCESS", `SEO report ready — ${score}/100, ${findings.length} fix(es)`, { type: "AuditReport", id: report.id });
    return { score, findings: findings.length, pages: facts.pages.length };
  },
};
