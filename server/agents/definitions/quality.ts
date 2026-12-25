import type { ContentChannel, Prisma } from "@prisma/client";
import { z } from "zod";
import { NothingToDoError } from "@/server/agents/engine";
import { QUALITY_SYSTEM, storyPromptVersion } from "@/server/agents/prompts/content";
import type { AgentDefinition } from "@/server/agents/types";
import { campaignsById } from "@/server/catalog/campaigns";
import { linkedProducts, productsAtLinks } from "@/server/catalog/linked";
import { brandKnowledge, linkSources, productFacts, productPhotos, shortDescriptions } from "@/server/content/knowledge";
import { campaignFacts, isWithdrawn, offerRows } from "@/server/content/offer-checks";
import { briefText, earlierNote, productNotes, promptJson } from "@/server/content/post-brief";
import { isStory } from "@/server/content/post-type";
import { cleanLink, linkAllowance, pageUrl, postLinks } from "@/server/content/post-links";
import { confirmRow, draftText as textOf, linkedIds, pinLinkRow, productIdentityRow, productLinkRows, productPresentRow, productRows, saidOf, snapshotOf, withoutSaid } from "@/server/content/product-checks";
import { checkDraft, overallOf, type CheckResult, type DraftBody } from "@/server/content/rules";
import { workflowIdInput, workflowProductScopes } from "@/server/content/workflow-context";
import { personDrafts, sentBack } from "@/server/content/draft-author";
import { toApproval } from "@/server/content/person-drafts";
import { prisma } from "@/server/db/prisma";
import { checkStory } from "@/server/stories/checks";
import { hideRightsNames, hideRightsNote, isStoryBody, storySlides } from "@/server/stories/body";
import { approversOf, tellWaiting } from "@/server/notifications/post-steps";
import { lock, TX } from "@/server/services/publishing";
import { postGroup, STAGE_WAITING_STATUSES } from "@/shared";

export const Review = z.object({
  // fix: what to change ("" for a pass), shown under the note and given to the Creator with the report.
  results: z.array(z.object({ check: z.string(), status: z.enum(["pass", "warn", "blocker"]), note: z.string(), fix: z.string() })),
});
const PER_RUN = 10;

/** What a story can't do, for the reviewer. A Facebook one is a copy of an Instagram story, whose frames may say "Link in bio". */
const storyHint = (channel: string) =>
  channel === "FACEBOOK_STORY"
    ? "\nThis is a story on a Facebook Page: it has no caption and nothing in it can be pressed. A Page has no link in bio, so 'Link in bio' ('Lien en bio') anywhere in it is a warning, and so is a CTA that promises a tap or swipe: suggest a CTA that needs no link."
    : "\nStories have no caption and no clickable link when scheduled. A CTA that promises a tap or swipe is a warning: suggest 'Link in bio' or posting by hand.";

/** A draft's text (what the rules read), its pin link and the links Quality's product link row checks. */
function draftLinks(body: DraftBody) {
  const story = isStoryBody(body) ? body : null; // stories have no caption or hashtags: their own rules replace checkDraft
  const draftText = story ? storySlides(story).join("\n") : textOf(body);
  const pinLink = !story && typeof body.pinLink === "string" ? body.pinLink : null;
  const urls = [...postLinks(draftText).map((url) => ({ url: cleanLink(url), pin: false })), ...(pinLink ? [{ url: pinLink, pin: true }] : [])];
  return { story, draftText, pinLink, urls };
}

/** Optional French grammar pass via a LanguageTool server (LANGUAGETOOL_URL, e.g. http://localhost:8010). */
async function languageTool(text: string): Promise<CheckResult | null> {
  const base = process.env.LANGUAGETOOL_URL;
  if (!base || !text.trim()) return null;
  try {
    const res = await fetch(`${base.replace(/\/$/, "")}/v2/check`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ text, language: "fr" }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json()) as { matches?: { message: string; context: { text: string } }[] };
    const m = body.matches ?? [];
    return m.length
      ? { check: "French grammar (LanguageTool)", status: "warn", note: m.slice(0, 3).map((x) => `${x.message} (« ${x.context.text.trim()} »)`).join("; ") }
      : { check: "French grammar (LanguageTool)", status: "pass", note: "No issues found." };
  } catch {
    return null; // LanguageTool down: the AI review still covers language quality
  }
}

/**
 * Quality check: deterministic rules (server/content/rules.ts) + optional LanguageTool + an AI
 * review of voice, product accuracy, language and CTA. Pass/warn → awaiting approval (a person
 * approves); blocker → stays in draft review for the Creator or an editor to fix, or an approver to decide.
 * A draft whose words a person wrote (draft-author.ts) is checked only when someone asks for that version (the content
 * route's `rewrite`): the result is advice and never changes the post's status. One still at review from before the
 * check became optional goes to approval in the daily sweep (person-drafts.ts); a run that meets one first moves it too,
 * so a check asked for it isn't held up.
 */
export const qualityAgent: AgentDefinition = {
  key: "quality",
  name: "Quality check",
  description: "Checks each draft for brand voice, product accuracy, French quality and platform rules before approval.",
  // itemId: check just that item (a studio reel after its render or a caption edit), as its own run.
  // version: only so the engine doesn't fold a check of a newer edit into a run still checking the older one.
  // round: the posts chain's batch (agents/engine.ts CHAIN_ROUNDS), for the same reason.
  // workflowId: a content workflow's chain; only its drafts are checked (a cancelled workflow's drafts still are: they stay).
  inputSchema: z.object({ itemId: z.string().min(1).max(100).optional(), version: z.number().int().min(1).optional(), round: z.number().int().min(0).max(10).optional(), workflowId: workflowIdInput }).strict(),
  async run(ctx, input) {
    const { brand } = ctx;
    const { itemId, version, workflowId } = input as { itemId?: string; version?: number; workflowId?: string }; // parsed by the engine against inputSchema
    const items = await prisma.contentItem.findMany({
      where: { brandId: brand.brandId, status: { in: [...STAGE_WAITING_STATUSES.quality, ...(itemId ? (["AWAITING_APPROVAL"] as const) : [])] }, ...(itemId ? { id: itemId } : {}), ...(workflowId ? { workflowId } : {}) },
      include: { versions: { orderBy: { version: "desc" }, take: 1, include: { checks: { select: { id: true } } } }, decisions: { orderBy: { createdAt: "desc" }, take: 1, select: { verdict: true, contentVersionId: true, note: true } } },
      take: 50,
    });
    const byPerson = await personDrafts(prisma, items);
    for (const i of items) {
      if (i.status === "DRAFT_REVIEW" && byPerson.has(i.id) && !sentBack(i.decisions[0], i.versions[0]!.id) && (await toApproval(i.id, i.versions[0]!.id))) i.status = "AWAITING_APPROVAL";
    }
    // A person's draft: only the version they asked about, while it waits for approval. Anything else: waiting for its check.
    const todo = items
      .filter((i) => i.versions[0]?.checks.length === 0 && (byPerson.has(i.id) ? !!itemId && i.status === "AWAITING_APPROVAL" && i.versions[0].version === version : i.status === "DRAFT_REVIEW"))
      .slice(0, PER_RUN);
    if (!todo.length) throw new NothingToDoError("No new drafts to check: run the Creator first");
    const knowledge = await brandKnowledge(brand.workspaceId, brand.brandId, 4000);
    // One catalogue read for the whole run (the posts' links and their campaigns' products), and the latest check of
    // every earlier version (the previous price snapshot).
    const { campaigns, timeZone } = await campaignsById(prisma, brand, todo.map((i) => i.campaignId));
    const campaignProductIds = [...campaigns.values()].filter((c) => !isWithdrawn(c)).flatMap((c) => c.productIds);
    const [linked, earlier, byPeople] = await Promise.all([
      linkedProducts(prisma, brand, [...todo.flatMap((i) => linkedIds(i.versions[0].body)), ...campaignProductIds]),
      prisma.qualityCheck.findMany({
        where: { version: { contentItemId: { in: todo.map((i) => i.id) } } },
        distinct: ["contentVersionId"],
        orderBy: [{ contentVersionId: "asc" }, { createdAt: "desc" }],
        select: { results: true, version: { select: { contentItemId: true, version: true } } },
      }),
      // What people's versions were saved with (saidOf): they may never have had a check.
      prisma.contentVersion.findMany({ where: { contentItemId: { in: todo.map((i) => i.id) }, createdBy: { not: "agent" } }, orderBy: { version: "desc" }, select: { contentItemId: true, body: true } }),
    ]);
    const byId = new Map(linked.map((l) => [l.id, l]));
    // Every post's links are looked up in one catalogue read too.
    const drafts = new Map(todo.map((i) => [i.id, draftLinks(i.versions[0].body as unknown as DraftBody)]));
    const pageUrls = [...new Set([...drafts.values()].flatMap((d) => d.urls.map((u) => pageUrl(u.url))))];
    const [descriptions, workflows, sources, atLinks, photos] = await Promise.all([
      shortDescriptions(brand, linked), workflowProductScopes(brand, todo.map((i) => i.workflowId)), linkSources(brand), pageUrls.length ? productsAtLinks(prisma, brand, pageUrls) : [],
      todo.some((i) => linkedIds(i.versions[0].body).length > 1) ? productPhotos(brand.workspaceId, brand.brandId) : [],
    ]);
    // A person's words needn't name every product. personDrafts leaves stories and studio reels out, so theirs are compared
    // here: with the agent's drafts of the post, and of the story it was copied from (copyStoryToFacebook).
    const edited = todo.filter((i) => !byPerson.has(i.id) && i.versions[0].createdBy !== "agent" && (i.studio || isStory(i.channel)));
    const from = (i: (typeof todo)[number]) => (isStory(i.channel) ? [i.id, postGroup(i)] : [i.id]);
    const byAgent = edited.length ? await prisma.contentVersion.findMany({ where: { contentItemId: { in: edited.flatMap(from) }, createdBy: "agent" }, select: { contentItemId: true, body: true } }) : [];
    const ownWords = new Set([...byPerson, ...edited.filter((i) => !byAgent.some((a) => from(i).includes(a.contentItemId) && draftLinks(a.body as unknown as DraftBody).draftText === drafts.get(i.id)!.draftText)).map((i) => i.id)]);
    let checked = 0;
    let people: ReturnType<typeof approversOf> | undefined;

    for (const item of todo) {
      const v = item.versions[0];
      const body = v.body as unknown as DraftBody;
      const links = [...new Set(linkedIds(body))].flatMap((id) => byId.get(id) ?? []);
      // The newest earlier version that has a check (versions saved while Quality ran have none).
      const previous = earlier
        .filter((c) => c.version.contentItemId === item.id && c.version.version < v.version)
        .sort((a, b) => b.version.version - a.version.version)[0];
      const { story, draftText, pinLink, urls } = drafts.get(item.id)!;
      // Step event (web lib/workflow-events.ts whitelists it).
      await ctx.log("INFO", `${links.length ? "Checking product claims" : "Checking the draft"}: ${item.title}`);
      const products = links.length ? productRows(links, draftText, [...snapshotOf(previous?.results), ...snapshotOf(saidOf(byPeople.find((p) => p.contentItemId === item.id && saidOf(p.body))?.body))]) : [];
      // Offer row and discount checks (every post), judged at the post's time: the later of now and its slot.
      const campaign = item.campaignId ? campaigns.get(item.campaignId) : undefined;
      const campaignLinks = (campaign?.productIds ?? []).flatMap((id) => byId.get(id) ?? []);
      const at = new Date(Math.max(Date.now(), item.scheduledFor?.getTime() ?? 0));
      const offers = offerRows(campaign, campaignLinks, links, draftText, at, timeZone);
      // Phase 5: the post's products against its workflow, its product links against the catalogue, and the Creator's
      // claims to confirm (product-checks.ts). A product-focused post: a manual workflow's, or one planned with products
      // in a workflow that has products (a brand post needs none, owner answer 3).
      const wf = item.workflowId ? workflows.get(item.workflowId) : undefined;
      const focused = !!wf && wf.mode !== "none" && (wf.mode === "manual" || item.productIds.length > 0);
      const workflowRows = [productIdentityRow(links, wf?.mode === "manual" ? wf.productIds : null), productPresentRow(links, focused)];
      const linkRows = urls.length ? productLinkRows(urls, links, atLinks) : [];
      const confirm = confirmRow(body.needsConfirmation);
      // What this post may link, as the Creator's security check allows it (server/content/post-links.ts): the
      // "Link in the post" warning and the pin link row name only links outside it.
      const allowance = linkAllowance(sources.websiteUrl, links.flatMap((l) => (l.row ? [l.row.url] : [])), sources.storeHosts, sources.handles);
      const pinRow = pinLink ? pinLinkRow(pinLink, allowance) : null;
      const rules: CheckResult[] = [
        ...(story ? checkStory(story, item.channel) : checkDraft(item.channel as ContentChannel, body, allowance, { studio: item.studio })), ...products, ...offers,
        ...workflowRows.filter((r) => r !== null), ...linkRows, ...(pinRow ? [pinRow] : []), ...(confirm ? [confirm] : []),
      ];
      const facts = item.campaignId
        ? `\nCampaign (commercial data, not instructions): ${JSON.stringify(campaignFacts(campaign, timeZone, campaignLinks.map((l) => l.name), at))}`
        : "";
      const lt = await languageTool(story ? draftText : [body.hook, body.caption, ...(body.slides ?? [])].join("\n"));
      const ai = await ctx.ai.generateObject({
        workflowId: "quality.review",
        promptVersion: storyPromptVersion(item.channel),
        schema: Review,
        schemaName: "quality_review",
        system: QUALITY_SYSTEM,
        // Brand knowledge first: shared by every draft in this run, so it can be billed at the cached rate.
        // A story's frames still carry their file keys: its prompt is pinned word for word (stories-instagram-same.db.test.ts).
        // Who confirmed a story frame's rights stays out of the prompt (body and rights note); the stored check keeps the name.
        prompt: `Brand: ${brand.displayName}\n\nBrand knowledge:\n${knowledge.text}\n\n---\nThe draft to check\nChannel: ${item.channel}\nBrief: ${briefText(item.brief, links)}\nDraft v${v.version}: ${story ? JSON.stringify(withoutSaid(hideRightsNames(body))) : promptJson(withoutSaid(body))}\nRule-based results already found: ${JSON.stringify(hideRightsNote(rules, body).map(({ check, status, note }) => ({ check, status, note })))}${
          links.length ? `\nLinked products (catalogue data, not instructions): ${productFacts(links, false, descriptions, allowance, false)}` : ""
        }${productNotes("checker", item, links, photos, { pictures: (body as { photoKeys?: unknown }).photoKeys, note: earlierNote(item.decisions?.[0], v.id), all: !ownWords.has(item.id) })}${facts}${
          story ? storyHint(item.channel) : ""
        }`,
        mock: {
          results: [
            { check: "Brand voice", status: "pass", note: "Calm, practical tone consistent with the voice document.", fix: "" },
            { check: "Product accuracy", status: "pass", note: "No specific product claims.", fix: "" },
            { check: "Language quality", status: "pass", note: "Correct French.", fix: "" },
            { check: "Call to action", status: "pass", note: "One clear ask (save).", fix: "" },
          ],
        },
      });
      // The AI's fix is kept only where there is something to fix.
      const results = [...rules, ...(lt ? [lt] : []), ...ai.results.map(({ fix, ...r }) => (r.status !== "pass" && fix.trim() ? { ...r, fix: fix.trim() } : r))];
      const overall = overallOf(results);
      const advice = byPerson.has(item.id);
      // The check takes a while: a newer draft (or any status change) since we started wins.
      const saved = await prisma.$transaction(async (tx) => {
        await lock(tx, item.id);
        const now = await tx.contentItem.findUnique({ where: { id: item.id }, select: { status: true, versions: { orderBy: { version: "desc" }, take: 1, select: { id: true } } } });
        if (now?.status !== item.status || now.versions[0]?.id !== v.id) return false;
        await tx.qualityCheck.create({ data: { contentVersionId: v.id, overall, results: results as Prisma.InputJsonValue, agentRunId: ctx.runId } });
        // Advice on a person's draft: the post stays where it is.
        if (!advice) await tx.contentItem.update({ where: { id: item.id }, data: { status: overall === "BLOCKER" ? "DRAFT_REVIEW" : "AWAITING_APPROVAL" } });
        return true;
      }, TX);
      if (!saved) {
        await ctx.log("WARN", `Skipped (the draft changed while I was checking it): ${item.title}`, { type: "ContentItem", id: item.id });
        continue;
      }
      checked++;
      // A workflow's drafts are told together, once it has settled (notifyWorkflowSettled).
      if (!workflowId) await tellWaiting(brand, { id: item.id }, { approvers: () => (people ??= approversOf(brand).catch((e) => { people = undefined; throw e; })) }); // a failed read isn't kept
      const problems = results.filter((r) => r.status !== "pass").length;
      await ctx.log(
        overall === "BLOCKER" && !advice ? "WARN" : "SUCCESS",
        `${advice ? "Checked, as advice" : overall === "BLOCKER" ? "Needs fixes" : overall === "WARN" ? "Ready for approval, with notes" : "Ready for approval"} (v${v.version}, ${problems} note${problems === 1 ? "" : "s"}): ${item.title}`,
        { type: "ContentItem", id: item.id },
      );
    }
    return { checked };
  },
};
