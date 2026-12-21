import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { BLOCKED_SUMMARY, prioritise } from "@/server/agents/definitions/seo";
import {
  GEO_ANSWER_SYSTEM,
  GEO_CITABILITY_SYSTEM,
  GEO_QUESTIONS_SYSTEM,
  GEO_SUMMARY_SYSTEM,
  PROMPT_VERSION,
} from "@/server/agents/prompts/seo-geo";
import type { AgentDefinition } from "@/server/agents/types";
import { aiProviderName } from "@/server/ai/provider";
import { prisma } from "@/server/db/prisma";
import { geoTechnicalChecks, robotsBlockFinding, scoreFindings, siteCrawlerAccess, skippedPages, weightedScore, type Finding } from "@/server/seo/checks";
import { collectSiteFacts } from "@/server/seo/site-facts";
import { saveAuditReport } from "@/server/services/audit-reports";
import { latestContext } from "@/server/services/context-docs";
import { slugify } from "@/server/services/slug";
import { cleanText, cleanTitle, dataBlock } from "@/server/text";
import { safeHttpUrl, urlKey } from "@/shared";

const QUESTION_COUNT = 5; // ponytail: 5 web-search answers per run caps cost; raise for a wider panel
/** Answers a report needs: fewer say too little, and the run fails and is tried again. */
const MIN_ANSWERS = 3;

const Citability = z.object({
  pages: z.array(
    z.object({ url: z.string(), citability: z.number(), structure: z.number(), authority: z.number() }),
  ),
  findings: z.array(
    z.object({
      title: z.string(),
      detail: z.string(),
      fix: z.string(),
      severity: z.enum(["high", "medium", "low"]),
      urls: z.array(z.string()),
    }),
  ),
});
const Questions = z.object({ questions: z.array(z.string()) });
const Answer = z.object({ answer: z.string(), brandsMentioned: z.array(z.string()), sources: z.array(z.string()) });

const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));

const CONJUNCTION = /^(&|et|and|und|y)$/;
/** Words without accents or punctuation, in any script; "&" is a word, "œ" is "oe". */
const tokens = (s: string) =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/œ/g, "oe").replace(/Œ/g, "Oe").replace(/æ/g, "ae").replace(/Æ/g, "Ae")
    .replace(/&/g, " & ").split(/[^\p{L}\p{M}\p{N}&]+/u).filter(Boolean);
const words = (s: string) => tokens(s).map((w) => w.toLowerCase());
/** The words with every "&" / "et" / "and" left out, or written one way. */
const written = (ws: string[], conjunction: string) => ws.map((w) => (CONJUNCTION.test(w) ? conjunction : w)).filter(Boolean);
const CONJUNCTIONS = ["", "et", "and"];
const withoutBrackets = (name: string) => name.replace(/\([^()]*\)/g, " ");

/**
 * A name's spellings as one word: "Bois & Chiffons (France)" → boischiffons, boisetchiffons, boisandchiffons. Two names
 * are the same brand when they share one. Never empty strings, so a name without letters matches nothing.
 */
function nameKeys(name: string): string[] {
  const plain = words(withoutBrackets(name));
  const ws = plain.length ? plain : words(name);
  if (ws.every((w) => CONJUNCTION.test(w))) return ws.length ? [ws.join("")] : [];
  return [...new Set(CONJUNCTIONS.map((c) => written(ws, c).join("")))];
}

// A shop on one of these has its own name first ("acme.myshopify.com").
const SHARED_HOST = /\.(myshopify|wixsite|wordpress|etsy|bigcartel|webflow|square)\.[a-z]+$/;
/** The brand's part of a domain: "shop.bois-et-chiffons.co.uk" → "boisetchiffons". */
function domainLabel(domain: string) {
  const parts = domain.split(".");
  if (SHARED_HOST.test(domain)) return parts.at(-3)!.replace(/-/g, "");
  const suffix = parts.length > 2 && /^(co|com|org|net)$/.test(parts.at(-2)!) ? 2 : 1;
  return (parts.at(-1 - suffix) ?? "").replace(/-/g, "");
}

/** Every spelling that is this brand: its name's, its domain's label, and the domain itself. */
const brandKeys = (brandName: string, domain: string) =>
  new Set([...nameKeys(brandName), domainLabel(domain), words(domain).join("")].filter(Boolean));

/** "Bois", "eBay", "2024", or a word in a script without capitals; not "bois". */
const looksLikeName = (word: string) => /[^\p{Ll}\p{M}]/u.test(word);

/**
 * Whether running text names the brand: its domain; its name of several words, word for word in any case; or one word,
 * or neighbouring words joined ("Bois et Chiffons" → boisetchiffons), that make one of its spellings. Ordinary words can
 * do that too ("table en bois massif" for BoisMassif), so those need capitals ("et", "and", "&" aside), except a single
 * word of 12 letters or more, or a one-word name written exactly as saved ("tikamoon"). Joined words need 8 letters:
 * "Mon De" is not "Monde".
 */
function namesBrand(text: string, brandName: string, domain: string) {
  if (domain && text.toLowerCase().split(/[^\p{L}\p{N}.-]+/u).some((t) => [domain, `${domain}.`].some((d) => t === d || t.endsWith(`.${d}`)))) return true;
  const all = tokens(text);
  const name = written(words(withoutBrackets(brandName)), "&");
  if (name.length > 1 && ` ${written(all.map((w) => w.toLowerCase()), "&").join(" ")} `.includes(` ${name.join(" ")} `)) return true;
  const saved = tokens(withoutBrackets(brandName));
  if (saved.length === 1 && all.includes(saved[0]!)) return true;
  const keys = brandKeys(brandName, domain);
  const longest = Math.max(0, ...[...keys].map((k) => k.length));
  return CONJUNCTIONS.some((c) => {
    const run = all.flatMap((w) => {
      const word = w.toLowerCase();
      return CONJUNCTION.test(word) ? (c ? [{ word: c, named: true }] : []) : [{ word, named: looksLikeName(w) }];
    });
    return run.some((first, i) => {
      if (keys.has(first.word) && (first.named || first.word.length >= 12)) return true;
      let joined = "";
      for (let j = i; j < run.length && run[j]!.named && joined.length < longest; j++) {
        joined += run[j]!.word;
        if (j > i && joined.length >= 8 && keys.has(joined)) return true;
      }
      return false;
    });
  });
}

/**
 * Brand counts as mentioned when an answer names it (exact brand, not a substring of another
 * brand) or cites a page on its domain.
 * ponytail: a generic name can still match prose: one word with a capital ("Made in France" for made.com), words
 * exactly as saved ("bois massif" for a brand saved "Bois Massif"), or a heading in capitals or title case ("TABLE EN
 * BOIS MASSIF" for BoisMassif, "Best Solid Wood Furniture Brands" for woodfurniture.com). Fine for distinctive names.
 */
export function mentionsBrand(a: z.infer<typeof Answer>, brandName: string, domain: string) {
  const host = (u: string) => {
    try {
      return new URL(u).hostname.toLowerCase();
    } catch {
      return "";
    }
  };
  const keys = brandKeys(brandName, domain);
  return (
    a.brandsMentioned.some((b) => nameKeys(b).some((k) => keys.has(k))) ||
    a.sources.some((s) => host(s) === domain || host(s).endsWith(`.${domain}`)) ||
    namesBrand(a.answer, brandName, domain)
  );
}

/**
 * Ids for the AI content review's findings, from their titles ("content-missing-faq"), so the same finding keeps its
 * id from one report to the next and a later run can tell it already has a task. A repeated title gets "-2", "-3".
 * Never all digits: "content-12" is the old positional id (see isPositionalFindingId).
 */
export function contentFindingIds(titles: string[]): string[] {
  const used = new Set<string>();
  return titles.map((title) => {
    const slug = slugify(title, { max: 60, fallback: "untitled" }).replace(/-$/, "");
    const base = `content-${/^\d+$/.test(slug) ? "untitled" : slug}`;
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    return id;
  });
}

/** A question that already names the brand can't show whether AI would recommend it unprompted. */
export const isBrandedQuestion = (q: string, brandName: string, domain = "") =>
  namesBrand(q, brandName, domain);

/** The questions of this brand's last real report for the same site, name, languages and prompt; null = write new ones. */
export async function lastQuestions(scope: { workspaceId: string; brandId: string }, questionsFor: string): Promise<string[] | null> {
  const report = await prisma.auditReport.findFirst({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "GEO", metrics: { path: ["questionsFor"], equals: questionsFor } },
    orderBy: { createdAt: "desc" },
    select: { metrics: true },
  });
  const stored = (report?.metrics as { questions?: { question: string }[] } | null)?.questions?.map((q) => q.question) ?? [];
  return stored.length >= MIN_ANSWERS ? stored : null;
}

type Result = { question: string; branded: boolean; mentioned: boolean; brands: string[]; sources: string[]; failed?: true };

/**
 * GEO agent (Okara "GEO"): would AI assistants recommend this brand?
 * 1) technical access for AI crawlers, 2) page citability, 3) live visibility test —
 * real shopper questions answered by OpenAI with web search, checking for the brand and competitors.
 */
export const geoAgent: AgentDefinition = {
  key: "geo",
  name: "GEO",
  description: "Checks whether AI assistants like ChatGPT recommend the brand, and what to change so they do.",
  inputSchema: z.object({}).strict(),
  schedule: "weekly",
  async run(ctx) {
    const { brand } = ctx;
    if (!brand.websiteUrl) throw new Error("Brand has no website URL — add one in Context settings");
    const domain = new URL(brand.websiteUrl).hostname.replace(/^www\./, "").toLowerCase();

    await ctx.log("INFO", `Reading ${brand.websiteUrl} as an AI crawler would`);
    const { facts } = await collectSiteFacts(brand.websiteUrl);
    const save = (report: { score: number; summary: string; findings: Finding[]; metrics: Prisma.InputJsonObject }) =>
      saveAuditReport({ workspaceId: brand.workspaceId, brandId: brand.brandId, kind: "GEO", agentRunId: ctx.runId, ...report });
    const crawlers = siteCrawlerAccess(facts);
    if (facts.robotsBlocked) {
      const found = robotsBlockFinding(facts.robotsTxt, true)!;
      const findings = [{ ...found, fix: `${found.fix} The SEO report covers this too, and its task is made there.` }];
      const report = await save({
        score: scoreFindings(findings), summary: BLOCKED_SUMMARY, findings, // stored, never shown: reportScore
        metrics: { robotsBlocked: true, visibility: null, citability: null, technical: null, crawlers, questions: [], answered: 0, competitors: [], pages: [], pagesChecked: [], visibilityMeasured: false },
      });
      await ctx.log("WARN", "robots.txt blocks this audit: the report says so and nothing else", { type: "AuditReport", id: report.id });
      return { score: null, visibility: null };
    }
    if (facts.pages.length === 0) throw new Error("Could not read any page from the website");
    const notMeasured: string[] = [];
    const technical = geoTechnicalChecks(facts, notMeasured);
    await ctx.log("INFO", crawlers.length ? `AI crawler access: ${crawlers.filter((c) => c.allowed).length}/${crawlers.length} allowed` : "robots.txt didn't answer: AI crawler access not checked");

    // Citability scoring and the visibility test are independent: run them side by side.
    await ctx.log("INFO", "Scoring how quotable each page is, and asking AI assistants shopper questions");
    // Not measured if the call fails: the answers are paid for by then, and the score is made of what was measured.
    const citP = ctx.ai.generateObject({
      workflowId: "geo.citability",
      promptVersion: PROMPT_VERSION,
      schema: Citability,
      schemaName: "geo_citability",
      system: GEO_CITABILITY_SYSTEM,
      prompt: dataBlock(facts.pages.map((p) => ({ url: p.url, title: p.title, text: p.text.slice(0, 4000) }))),
      mock: { pages: facts.pages.map((p) => ({ url: p.url, citability: 50, structure: 50, authority: 50 })), findings: [] },
    }).catch(() => null);

    const real = aiProviderName() === "openai";
    // The same questions every week, so the score moves only when the answers do.
    const questionsFor = JSON.stringify([urlKey(brand.websiteUrl) ?? brand.websiteUrl, brand.displayName, brand.locales ?? [], PROMPT_VERSION]);
    let questions = real ? await lastQuestions(brand, questionsFor) : null;
    // A list that names the brand in every question measures nothing, week after week.
    if (questions?.every((q) => isBrandedQuestion(q, brand.displayName, domain))) questions = null;
    if (!questions) {
      const context = await latestContext(brand.workspaceId, brand.brandId);
      const write = () => ctx.ai.generateObject({
        workflowId: "geo.questions",
        promptVersion: PROMPT_VERSION,
        schema: Questions,
        schemaName: "geo_questions",
        system: GEO_QUESTIONS_SYSTEM,
        prompt: `Brand: ${brand.displayName}\nWebsite: ${brand.websiteUrl}\nLocales: ${JSON.stringify(brand.locales ?? [])}\nWrite exactly ${QUESTION_COUNT} questions.\n\nProduct information:\n${dataBlock(context["product-information"] ?? facts.pages.map((p) => p.text.slice(0, 1500)).join("\n").slice(0, 6000))}`,
        mock: { questions: [`Best solid wood furniture brands?`] },
      });
      const usable = (list: string[]) => [...new Set(list.map((x) => cleanText(x, 300)).filter(Boolean))].slice(0, QUESTION_COUNT);
      questions = usable((await write()).questions);
      // Repeated or empty ones leave a short list: ask once more. The mock writes one on purpose.
      if (real && questions.length < QUESTION_COUNT) questions = usable([...questions, ...(await write()).questions]);
      if (real && questions.length < MIN_ANSWERS) throw new Error(`The AI wrote only ${questions.length} shopper questions; the report needs ${MIN_ANSWERS}`);
    }

    // ponytail: all questions in parallel (~1 min total instead of ~1 min each). A failed answer stays in the list as
    // failed; the report needs MIN_ANSWERS of them.
    const settled = await Promise.allSettled(
      questions.map(async (question): Promise<Result> => {
        const a = await ctx.ai.generateObject({
          workflowId: "geo.visibility",
          promptVersion: PROMPT_VERSION,
          schema: Answer,
          schemaName: "geo_answer",
          system: GEO_ANSWER_SYSTEM,
          prompt: question,
          webSearch: true,
          mock: { answer: "Mock answer", brandsMentioned: [], sources: [] },
        });
        // Bounded and cleaned: search results can talk the AI into anything, and this is stored and shown.
        const brands = a.brandsMentioned.filter((b) => b.trim()).slice(0, 20).map(cleanTitle);
        const sources = a.sources.filter((u) => u.length <= 2_000 && safeHttpUrl(u));
        const mentioned = mentionsBrand({ answer: a.answer, brandsMentioned: brands, sources }, brand.displayName, domain);
        await ctx.log(mentioned ? "SUCCESS" : "WARN", `"${question}" — ${mentioned ? "brand mentioned" : `not mentioned; named: ${brands.slice(0, 5).join(", ") || "no brands"}`}`);
        return { question, branded: isBrandedQuestion(question, brand.displayName, domain), mentioned, brands, sources: sources.slice(0, 8) };
      }),
    );
    const results = settled.map((r, i): Result =>
      r.status === "fulfilled" ? r.value : { question: questions[i]!, branded: isBrandedQuestion(questions[i]!, brand.displayName, domain), mentioned: false, brands: [], sources: [], failed: true });
    const answers = results.filter((r) => !r.failed);
    const failure = settled.find((r) => r.status === "rejected");
    if (failure) {
      if (answers.length < MIN_ANSWERS) throw failure.reason;
      await ctx.log("WARN", `${answers.length} of ${results.length} questions were answered; the report uses those`);
    }

    const cit = await citP;
    if (!cit) await ctx.log("WARN", "How quotable the pages are couldn't be scored this time");
    // Only pages we read, once each: a link the AI made up (or a page's text talked it into) never reaches a task.
    const crawled = facts.pages.map((p) => p.url);
    const ratings = new Map((cit?.pages ?? []).map((p) => [urlKey(p.url), p]));
    const cited = crawled.flatMap((url) => {
      const p = ratings.get(urlKey(url));
      return p ? [{ url, citability: clamp(p.citability), structure: clamp(p.structure), authority: clamp(p.authority) }] : [];
    });
    const reviewed = (cit?.findings ?? [])
      .map((f) => ({ severity: f.severity, title: cleanText(f.title, 200), detail: cleanText(f.detail, 2_000), fix: cleanText(f.fix, 2_000), urls: [...new Set(f.urls)].filter((u) => crawled.includes(u)) }))
      .filter((f) => f.title)
      .slice(0, 15);
    const ids = contentFindingIds(reviewed.map((f) => f.title));
    const contentFindings: Finding[] = reviewed.map((f, i) => ({ id: ids[i]!, category: "Content (AI review)", ...f }));

    // One row per name, however it is spelled ("IKEA", "Ikea"); the first spelling is shown.
    const named = new Map<string, { name: string; mentions: number }>();
    for (const r of answers) {
      const inAnswer = new Map(r.brands.toReversed().map((b) => [nameKeys(b)[0], b]));
      for (const [key, name] of inAnswer) {
        if (!key || mentionsBrand({ answer: "", brandsMentioned: [name], sources: [] }, brand.displayName, domain)) continue;
        const row = named.get(key) ?? { name, mentions: 0 };
        row.mentions++;
        named.set(key, row);
      }
    }
    const competitors = [...named.values()].sort((a, b) => b.mentions - a.mentions).slice(0, 10);

    // Visibility = share of answered *unbranded* questions where AI named the brand on its own; null = nothing to judge by.
    const unbranded = answers.filter((r) => !r.branded);
    const found = unbranded.filter((r) => r.mentioned).length;
    const visibility = unbranded.length ? (100 * found) / unbranded.length : null;
    const citability = cited.length ? cited.reduce((sum, p) => sum + (p.citability + p.structure + p.authority) / 3, 0) / cited.length : null;
    const technicalScore = scoreFindings(technical);
    const score = weightedScore([[visibility, 0.4], [citability, 0.3], [technicalScore, 0.3]]);
    const findings = [...technical, ...contentFindings];
    // Skip in mock mode: no real AI answered, so "not recommended" would be a false alarm.
    const visibilityMeasured = real && unbranded.length > 0;
    if (visibility === 0 && visibilityMeasured) {
      findings.unshift({ id: "not-recommended", category: "Visibility", severity: "high", title: "AI assistants don't mention the brand yet", detail: `None of the ${unbranded.length} unbranded shopper questions returned ${brand.displayName}. Brands named instead: ${competitors.slice(0, 5).map((c) => c.name).join(", ") || "none"}.`, fix: "Build brand mentions where AI assistants look: press and blog features, Reddit and YouTube discussions, comparison and 'best of' lists, and a Wikipedia/Wikidata entry if notable." });
    }

    const { summary, findings: ordered, summaryFallback } = await prioritise(ctx, findings, {
      kind: "geo",
      system: GEO_SUMMARY_SYSTEM,
      data: { brand: brand.displayName, score, visibility: results, competitors, crawlers, citability: cited },
      plain: `${unbranded.length ? `AI assistants named the brand in ${found} of ${unbranded.length} answers to questions that don't mention it.` : "Whether AI assistants recommend the brand wasn't measured this time."} ${findings.length} fix(es) found.`,
    });

    const report = await save({
      score,
      summary,
      findings: ordered,
      metrics: {
        visibility: visibility === null ? null : clamp(visibility),
        citability: citability === null ? null : clamp(citability),
        technical: technicalScore,
        // Unanswered ones too: next week asks the same list again.
        questions: results,
        answered: answers.length,
        // Not on a mock report, whose one made-up question must never be asked for real.
        ...(real && { questionsFor }),
        competitors,
        crawlers,
        pages: cited,
        // What the clear job needs (finding-tasks.ts): which pages were re-read, whether "not-recommended" was tested at
        // all, and the checks not made.
        pagesChecked: crawled,
        pagesSkipped: skippedPages(facts.pages),
        visibilityMeasured,
        notMeasured,
        ...(summaryFallback && { summaryFallback }),
      },
    });
    await ctx.log("SUCCESS", `GEO report ready — ${score}/100, mentioned unprompted in ${found}/${unbranded.length} AI answers`, { type: "AuditReport", id: report.id });
    return { score, visibility: visibility === null ? null : clamp(visibility) };
  },
};
