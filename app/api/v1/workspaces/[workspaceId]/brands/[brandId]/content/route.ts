import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { startAgentRun } from "@/server/agents/engine";
import { prisma } from "@/server/db/prisma";
import { kickRunner } from "@/server/jobs/runner";
import { createPost, createWrittenPost, framesOut, LIVE_STATUSES, ownMediaKey, packageHash, postAiAllowed, PublishingError, withChosen } from "@/server/services/publishing";
import { signedMediaUrl } from "@/server/storage/media";
import { AI_POST_CHANNELS, captionMaxFor, CHANNEL_SPEC, CONTENT_GOALS, MAX_FILTER_PRODUCTS, NEW_POST_CHANNELS, publicRefusal, publishIssueOf, REEL_POST_CHANNEL, WRITTEN_POST_CHANNELS, YOUTUBE_LIMITS, YOUTUBE_PRIVACY } from "@/shared";
import { facebookReelsOn } from "@/server/integrations/linkedin-api";
import { channelsOff, ownSwitchName, wontGoOut } from "@/server/services/x-allowed";
import { createYouTubePost } from "@/server/youtube/posts";
import { canBeWriting, writingNow } from "@/server/content/idea-track";
import { contentRange, contentWindow } from "@/server/content/window";
import { namedProducts, parseProductParam, productFilter, productNames } from "@/server/content/product-filter";
import { mainChoices, noteFor, personDrafts, sentBack, standingOf } from "@/server/content/draft-author";
import { withoutSaid } from "@/server/content/product-checks";
import { changeTypesIn, isStory } from "@/server/content/post-type";
import { personName } from "@/server/content/person-name";
import { blockedRewriteCounts, MAX_AUTO_REWRITES, needsAttention } from "@/server/content/rewrite-cap";
import { hideRightsNames, hideRightsNote, isStoryBody, revealRightsNames, revealRightsNote } from "@/server/stories/body";
import { coverUrl, createStory, failStoryStart, itemForRequest, STORY_RENDER_JOB, STORY_START_NOTE, storyTab } from "@/server/stories/service";

/** Calendar items with their latest draft and its latest quality check. */
export async function GET(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    // ?id= opens one post whatever its age (a link to an old post); ?from&to= the posts dated in [from, to) (the
    // calendar's month view, past months included); otherwise the calendar window.
    const q = new URL(request.url).searchParams;
    // Whether Facebook Reels can be made here: the web offers them only then. Left out when off.
    const reels = facebookReelsOn(scope.workspaceId) ? { facebookReels: true } : {};
    // ?only=features: that alone, for New post on pages that don't show the posts.
    if (q.get("only") === "features") return Response.json(reels);
    const id = q.get("id");
    const range = id ? null : contentRange(q.get("from"), q.get("to"));
    if (typeof range === "string") return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 400, detail: range });
    // ?product=a,b (the calendar's product filter): posts naming any of them (any variant of each). Ids that aren't the
    // brand's products are dropped; none left is an empty list, never the unfiltered one.
    const picked = id ? null : parseProductParam(q.get("product"));
    if (picked === "invalid") return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 400, detail: `product: up to ${MAX_FILTER_PRODUCTS} product ids, comma-separated` });
    const byProduct = picked ? await productFilter(prisma, scope, picked) : null;
    if (byProduct && !byProduct.ids.length) return Response.json({ items: [], filterProducts: [], ...reels });
    // Spreading `open` after `base` replaces base.status safely (open never holds CANCELLED); ?id= of a cancelled post is a 404 on purpose.
    const base = { workspaceId: scope.workspaceId, brandId: scope.brandId, status: { not: "CANCELLED" as const }, ...(byProduct ? { productIds: { hasSome: byProduct.ids } } : {}) };
    const [open, recent] = contentWindow(new Date()).OR;
    // The owner joins the item read: a separate read after the rows would add a round trip for a brand with posts and no stories.
    const include = {
      opportunity: { select: { title: true } },
      // The campaign's name too, so the calendar's filter can name a campaign from an older month (ended or archived).
      campaign: { select: { id: true, name: true } },
      owner: { select: { id: true, name: true, email: true } },
      versions: { orderBy: { version: "desc" }, take: 1, include: { checks: { orderBy: { createdAt: "desc" }, take: 1 } } },
      decisions: { orderBy: { createdAt: "desc" }, take: 1, select: { verdict: true, note: true, userId: true, contentVersionId: true } },
      publications: { orderBy: { createdAt: "desc" }, take: 1, select: { status: true, error: true, connectionId: true, provider: true, target: true } },
    } as const;
    // Unscheduled first (a post just made in the app has no date yet), then by date.
    const orderBy: Prisma.ContentItemOrderByWithRelationInput[] = [{ scheduledFor: { sort: "asc", nulls: "first" } }, { createdAt: "asc" }];
    // ponytail: open posts + 30 days of changes, 200 rows; past 200 open posts add from/to and filter params.
    // Both halves are read at once; open posts fill the 200 first, so a long history (undated, so sorted first) can never
    // push upcoming posts out. The recent half is read newest change first, so rows past what's left drop the oldest
    // (at most 200 read for nothing).
    // ponytail: a range reads up to 500 dated posts (about 60 days); a brand past ~8 posts a day would lose the latest days
    // (the answer says so with truncated: true).
    const RANGE_TAKE = 500;
    const where = id ? { ...base, id } : range ? { ...base, scheduledFor: { gte: range.from, lt: range.to } } : { ...base, ...open };
    const [openRows, recentRows] = await Promise.all([
      prisma.contentItem.findMany({ where, orderBy, take: range ? RANGE_TAKE : 200, include }),
      id || range ? [] : prisma.contentItem.findMany({ where: { ...base, ...recent, NOT: open }, orderBy: [{ updatedAt: "desc" }], take: 200, include }),
    ]);
    // Each half is sorted on its own; sort the whole once so the list keeps one order (undated first, then date, then creation).
    // Two undated posts give -Infinity - -Infinity = NaN, which is falsy, so `||` falls through to creation time: keep
    // the `||` (a `??` or a reordering would let NaN through and the sort would be inconsistent).
    const rows = [...openRows, ...recentRows.slice(0, 200 - openRows.length)].sort((a, b) => (a.scheduledFor?.getTime() ?? -Infinity) - (b.scheduledFor?.getTime() ?? -Infinity) || a.createdAt.getTime() - b.createdAt.getTime());
    if (id && !rows.length) return problemResponse({ type: "https://api.brandpilot/errors/not-found", title: "Post not found", status: 404 });
    // The draft's pictures (photoKeys, the first is the cover), signed for an hour: Today, Calendar and the post show them.
    // A studio reel has no photoKeys: its first scene's photo stands in as the cover.
    const photoKeys = (r: (typeof rows)[number]) => {
      const body = r.versions[0]?.body as { photoKeys?: string[]; scenes?: { photoKey?: string }[] } | undefined;
      return body?.photoKeys ?? (body?.scenes?.[0]?.photoKey ? [body.scenes[0].photoKey] : []);
    };
    // Writers already check keys (ownMediaKey); checked again here so a bad stored key is never signed.
    const photoUrls = await Promise.all(rows.map((r) => Promise.all(photoKeys(r).filter((k) => ownMediaKey(scope, k)).map((k) => signedMediaUrl(k)))));
    // Stories: their P07 tab (any partly posted or unverified attempt, not only the latest, moves one to Posted) and
    // the first rendered frame as the card.
    const storyIds = rows.filter((r) => isStory(r.channel)).map((r) => r.id);
    // Stories whose frames are being prepared (a first save has no version until its render ends). One read of the
    // brand's in-flight renders, matched here. ponytail: fine while renders in flight are few; filter by item in SQL if not.
    // The two reads are independent: run them together.
    // Blocked drafts the Creator rewrote twice for their blockers: they need a person (server/content/rewrite-cap.ts).
    // A person's draft is never one of them: its check is advice (draft-author.ts).
    // Read together with who wrote the drafts, so a person's is counted too, and skipped where needsAttention is set.
    const blockedIds = rows.filter((r) => r.status === "DRAFT_REVIEW" && r.versions[0]?.checks[0]?.overall === "BLOCKER").map((r) => r.id);
    const [byPerson, openAttempts, renders, names, rewrites, busy, mains, off] = await Promise.all([
      personDrafts(prisma, rows),
      storyIds.length
        ? prisma.publicationAttempt.findMany({ where: { contentItemId: { in: storyIds }, status: { in: ["PARTIAL", "PENDING_VERIFY"] } }, select: { contentItemId: true, status: true } })
        : [],
      storyIds.length
        ? prisma.job.findMany({ where: { type: STORY_RENDER_JOB, workspaceId: scope.workspaceId, brandId: scope.brandId, status: { in: ["PENDING", "RUNNING"] } }, select: { payload: true } })
        : [],
      // The cards' product names: the brand's own products only (one read, none when no post names a product).
      productNames(prisma, scope, rows.flatMap((r) => r.productIds)),
      blockedRewriteCounts(prisma, blockedIds),
      // Which posts a Creator run is writing this moment, as Track says it: only with agents.read.
      scope.perms.has("agents.read") && rows.some((r) => canBeWriting(r.status)) ? writingNow(scope, new Date()) : new Set<string>(),
      mainChoices(prisma, scope, blockedIds),
      // Only a booked post on a channel behind a switch, or with one of its own, asks for it.
      rows.some((r) => r.status === "SCHEDULED" && (CHANNEL_SPEC[r.channel].handWhenUnconnected || ownSwitchName(r.channel))) ? channelsOff(scope.workspaceId) : () => false,
    ]);
    const chosen = new Set(mains.map((m) => `${m.itemId} ${m.version}`));
    const rendering = new Set(renders.map((j) => (j.payload as { itemId?: unknown } | null)?.itemId));
    const story = async (r: (typeof rows)[number]) => {
      if (!isStory(r.channel)) return {};
      const body = r.versions[0]?.body;
      return {
        tab: storyTab(r, openAttempts.filter((a) => a.contentItemId === r.id)),
        rendering: rendering.has(r.id),
        firstFrameUrl: isStoryBody(body) ? await coverUrl(scope, body.frames[0]?.renderedKey) : null,
      };
    };
    const stories = await Promise.all(rows.map(story));
    // Who confirmed a story frame's rights (in the body and the check's note) is for people who manage members, by name
    // (an older email name shows its local part); the stored version is never rewritten (packageHash covers it), only what is sent.
    const reveal = scope.perms.has("project.members.manage");
    const check = (v: (typeof rows)[number]["versions"][number]) => {
      const c = v.checks[0];
      return !c ? null : { ...c, results: reveal ? revealRightsNote(c.results) : hideRightsNote(c.results, v.body) };
    };
    return Response.json({
      ...reels,
      ...(range && openRows.length === RANGE_TAKE ? { truncated: true } : {}),
      // The filter's products by name, so the calendar can name them after a reload.
      ...(byProduct ? { filterProducts: byProduct.chosen } : {}),
      items: rows.map(({ versions, decisions, publications, owner, ...i }, n) => ({
        ...i,
        // A person's draft left at review from before its check became optional waits for approval.
        status: standingOf(i.status, byPerson.has(i.id), !!versions[0] && sentBack(decisions[0], versions[0].id)),
        // Named as the owners list names them, never the email itself.
        owner: owner ? { id: owner.id, name: personName(owner, { reveal }) } : null,
        ...stories[n],
        products: namedProducts(i.productIds, names),
        // The types a person can change it to when saving its draft (an Instagram post: carousel, reel); none: no choice.
        changeTypes: changeTypesIn(scope.workspaceId, i),
        // Out of automatic rewrites: the post shows its findings and a Rewrite button (one Creator run, the PATCH's "rewrite").
        // A blocked version a person made the main one waits for a person from the start.
        needsAttention: !byPerson.has(i.id) && needsAttention({ ...i, versions, decisions }, chosen.has(`${i.id} ${versions[0]?.version}`) ? MAX_AUTO_REWRITES : (rewrites.get(i.id) ?? 0)),
        // The last publish went wrong: "FAILED" (back to Approved, reason in publishError) or "CHECK" (may have posted).
        publishIssue: publishIssueOf(publications[0]?.status, i.status),
        // Booked, and its channel was switched off since: why it won't go out at its time (its status stays Scheduled).
        wontGoOut: i.status === "SCHEDULED" && publications[0]?.status === "SCHEDULED" && off(publications[0].provider, i.channel) ? wontGoOut(publications[0].provider, i.channel, framesOut(publications[0].target)) : null,
        writing: busy.has(i.id) && canBeWriting(i.status),
        // As the release state words it (publicRefusal: plain words for a known refusal, Meta's ids never shown).
        publishError: publications[0]?.status === "FAILED" || publications[0]?.status === "PENDING_VERIFY" ? publicRefusal(publications[0].provider, publications[0].error, publications[0].target).error : null,
        // The account the post is scheduled to or went out on (the web names it from its connections list, e.g. a
        // Facebook Post's Page); null when its last attempt was cancelled or failed, or it has none.
        publishConnectionId: publications[0] && (LIVE_STATUSES as readonly string[]).includes(publications[0].status) ? publications[0].connectionId : null,
        latest: versions[0]
          ? {
              version: versions[0].version,
              // The approval's fingerprint of this draft, from the stored body (not the one shown here): the app sends it
              // back with decide, so a draft that changed while someone reviewed it is refused (approval.stale).
              packageHash: packageHash(i, versions[0]),
              body: withoutSaid(reveal ? revealRightsNames(versions[0].body) : hideRightsNames(versions[0].body)),
              createdAt: versions[0].createdAt,
              byPerson: versions[0].createdBy !== "agent",
              photoUrls: photoUrls[n],
              check: check(versions[0]),
              // A person wrote these words: the check is optional and only advice.
              checkOptional: byPerson.has(i.id),
              // The approver's last word on this exact draft (e.g. the changes they asked for).
              review: decisions[0]?.contentVersionId === versions[0].id ? { verdict: decisions[0].verdict, note: noteFor(scope, decisions[0]) } : null,
            }
          : null,
      })),
    });
  } catch (error) {
    return fromAccessError(error);
  }
}

// Queued work runs after the response (kickRunner); give it room to finish.
export const maxDuration = 300;

// Refusals are shown to people as written (the route sends the first issue's message), so every field says in a
// sentence what to fix rather than Zod's own wording. Shared by the four inputs below.
const ASK = {
  channel: "Choose a channel this app can post to.",
  goal: "Choose the post's goal: a new arrival, a product feature or a special offer.",
  requestId: "This request couldn't be matched. Reload the page and try again.",
  scheduledFor: "Choose a valid date and time.",
  photos: "Attach 10 images at most.",
} as const;
const requestId = z.string({ error: ASK.requestId }).uuid({ error: ASK.requestId });
const scheduledFor = z.string({ error: ASK.scheduledFor }).datetime({ offset: true, error: ASK.scheduledFor });
const goal = z.enum(CONTENT_GOALS, { error: ASK.goal });
// The product chosen with the post, whatever its pictures name (withChosen checks it is this brand's).
const productId = z.string({ error: "Choose a product for the post." }).min(1, { error: "Choose a product for the post." }).max(100, { error: "Choose a product for the post." });

const NewPostInput = z.object({
  channel: z.enum(["INSTAGRAM_POST", "INSTAGRAM_CAROUSEL"], { error: ASK.channel }),
  goal,
  product: z.object(
    { title: z.string({ error: "Choose a product for the post." }).trim().min(1, { error: "Choose a product for the post." }).max(200, { error: "The product's name takes 200 characters at most." }), photoKey: z.string({ error: "Choose a photo of the product." }).min(1, { error: "Choose a photo of the product." }).max(300, { error: "Choose a photo of the product." }) },
    { error: "Choose a product for the post." },
  ),
  direction: z.string({ error: "Write the direction as text." }).max(2000, { error: "The direction takes 2000 characters at most." }).optional(),
  productId: productId.optional(),
  requestId: requestId.optional(),
  // An instant with its offset, as a scheduled publish's runAt: the web sends the browser's local time as ISO.
  scheduledFor: scheduledFor.optional(),
}, { error: "Send the post's details." });

// A post the person writes (Facebook, Pinterest, Threads, LinkedIn, X, or Instagram with `text` in place of a goal): its limits are checked by createWrittenPost
// (writtenPostProblem, the web's own check); these bounds only keep the request small.
const WrittenPostInput = z.object({
  channel: z.enum([...WRITTEN_POST_CHANNELS, ...AI_POST_CHANNELS], { error: ASK.channel }),
  text: z.string({ error: "Write the post first." }).max(5000, { error: "The text takes 5000 characters at most." }),
  pinTitle: z.string({ error: "Give the pin a title." }).max(200, { error: "The pin title takes 200 characters at most." }).optional(),
  pinLink: z.string({ error: "The pin's link must be a full https:// address." }).max(2000, { error: "The pin's link takes 2000 characters at most." }).optional(),
  photoKeys: z.array(z.string({ error: "One of the images couldn't be read. Choose it again." }).min(1, { error: "One of the images couldn't be read. Choose it again." }).max(300, { error: "One of the images couldn't be read. Choose it again." }), { error: ASK.photos }).max(10, { error: ASK.photos }).default([]),
  // One post of several made together: the dialog's uuid, the same on each (shared postGroup). A pin's board is planned with it.
  group: requestId.optional(),
  board: z.object({ id: z.string().trim().min(1).max(100), name: z.string().trim().min(1).max(200) }, { error: "Choose the pin's board." }).optional(),
  productId: productId.optional(),
  requestId: requestId.optional(),
  scheduledFor: scheduledFor.optional(),
});
const isWritten = (channel: unknown, json: unknown) => (WRITTEN_POST_CHANNELS as readonly unknown[]).includes(channel) || ((AI_POST_CHANNELS as readonly unknown[]).includes(channel) && (json as { text?: unknown }).text !== undefined);

// A reel the person writes, with the video they uploaded (reels/uploads) or none yet: checked by createWrittenPost
// (reelPostProblem, the web's own check, and the video's upload); these bounds only keep the request small.
const ReelPostInput = z.object({
  channel: z.literal(REEL_POST_CHANNEL),
  text: z.string({ error: "Write the reel's caption." }).max(5000, { error: `The caption takes ${captionMaxFor(REEL_POST_CHANNEL)} characters at most.` }),
  videoKey: z.string({ error: "Choose the reel's video." }).max(300, { error: "Choose the reel's video." }).optional(),
  // Meant for Facebook too: kept in the brief only, as the app can't publish a Facebook Reel yet.
  alsoFacebook: z.literal(true).optional(),
  productId: productId.optional(),
  requestId: requestId.optional(),
  scheduledFor: scheduledFor.optional(),
});
// The same for Facebook, where Reels are on (createWrittenPost refuses it elsewhere).
const FacebookReelInput = ReelPostInput.omit({ alsoFacebook: true }).extend({
  channel: z.literal("FACEBOOK_REEL"),
  text: z.string({ error: "Write the reel's caption." }).max(5000, { error: `The caption takes ${captionMaxFor("FACEBOOK_REEL")} characters at most.` }),
});

// A YouTube post: its video from the brand's storage (a Studio reel or a verified upload), its settings checked by
// createYouTubePost (youtubeProblem, the web's own check); these bounds only keep the request small.
const YOUTUBE_ASK = {
  // youtubeProblem's own sentences (a title over 300 is over YouTube's 100 too).
  title: `The title takes ${YOUTUBE_LIMITS.titleMax} characters at most.`,
  description: "The description is too long for YouTube (5000 bytes; accented letters and emoji count double or more).",
  privacy: "Choose who can watch it: public, unlisted or private.",
  madeForKids: "Say whether the video is made for kids (YouTube requires it).",
  tags: `The tags take ${YOUTUBE_LIMITS.tagsCharsMax} characters at most together.`,
  source: "Choose the video: a Studio reel or a video you upload.",
} as const;
const YouTubePostInput = z.object({
  channel: z.literal("YOUTUBE_VIDEO"),
  title: z.string({ error: "Give the video a title." }).max(300, { error: YOUTUBE_ASK.title }),
  description: z.string({ error: "Write the video's description." }).max(10_000, { error: YOUTUBE_ASK.description }),
  privacy: z.enum(YOUTUBE_PRIVACY, { error: YOUTUBE_ASK.privacy }),
  madeForKids: z.boolean({ error: YOUTUBE_ASK.madeForKids }),
  tags: z.array(z.string({ error: YOUTUBE_ASK.tags }).max(100, { error: YOUTUBE_ASK.tags }), { error: YOUTUBE_ASK.tags }).max(50, { error: YOUTUBE_ASK.tags }).default([]),
  source: z.object(
    { kind: z.enum(["reel", "upload"], { error: YOUTUBE_ASK.source }), id: z.string({ error: YOUTUBE_ASK.source }).min(1, { error: YOUTUBE_ASK.source }).max(100, { error: YOUTUBE_ASK.source }) },
    { error: YOUTUBE_ASK.source },
  ),
  productId: productId.optional(),
  requestId: requestId.optional(),
  scheduledFor: scheduledFor.optional(),
});

// A new story (P07): paid, once per requestId (a uuid the app makes when the person taps).
const NewStoryInput = z.object({
  channel: z.literal("INSTAGRAM_STORY"),
  goal,
  productId: z.string({ error: "Choose a product for the story." }).min(1, { error: "Choose a product for the story." }).max(100, { error: "Choose a product for the story." }),
  direction: z.string({ error: "Write the direction as text." }).max(2000, { error: "The direction takes 2000 characters at most." }).optional(),
  requestId,
});

/** A new post or story from the app (P06/P07): the Creator writes it now, then Quality checks it. A written post (WrittenPostInput), a reel from an uploaded video and a YouTube post go straight to approval: the check is optional for what a person writes. */
export async function POST(request: Request, context: { params: Promise<BrandRouteParams> }) {
  try {
    const json = await request.json().catch(() => null);
    const channel = (json as { channel?: unknown } | null)?.channel;
    const parsed = channel === "INSTAGRAM_STORY" ? NewStoryInput.safeParse(json) : channel === "YOUTUBE_VIDEO" ? YouTubePostInput.safeParse(json) : channel === REEL_POST_CHANNEL ? ReelPostInput.safeParse(json) : channel === "FACEBOOK_REEL" ? FacebookReelInput.safeParse(json) : isWritten(channel, json) ? WrittenPostInput.safeParse(json) : NewPostInput.safeParse(json);
    if (!parsed.success) return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 400, detail: parsed.error.issues[0]?.message });
    const scope = await authorizeBrandRoute(request, context.params, "content.create");
    if (scope instanceof Response) return scope;
    // A retried request gets its post or story back without touching the rate limit.
    const again = "requestId" in parsed.data && parsed.data.requestId
      ? await itemForRequest(scope, parsed.data.requestId, { channel: parsed.data.channel === "INSTAGRAM_STORY" ? "INSTAGRAM_STORY" : [...NEW_POST_CHANNELS] })
      : null;
    if (again) return Response.json({ id: again.id, repeated: true });
    // A chosen product that is refused (withChosen, asked again as the post is made) mustn't count as an AI post.
    if (parsed.data.channel !== "INSTAGRAM_STORY" && "goal" in parsed.data && parsed.data.productId) await withChosen(scope, [], parsed.data.productId);
    // Only what the AI writes counts: words, a reel or a YouTube post of one's own start no AI run.
    const byAi = parsed.data.channel === "INSTAGRAM_STORY" || "goal" in parsed.data;
    if (byAi && !(await postAiAllowed(scope.workspaceId))) return problemResponse({ type: "https://api.brandpilot/errors/limit", title: "Too many posts written today. Try again tomorrow.", status: 429 });
    if (parsed.data.channel === "INSTAGRAM_STORY") {
      const story = await createStory(scope, parsed.data);
      // A repeat of a request already taken: the same story, no second run.
      if (story.repeated) return Response.json({ id: story.id });
      try {
        await startAgentRun({ workspaceId: scope.workspaceId, brandId: scope.brandId, agentKey: "creator", trigger: "event", input: { itemId: story.id }, prepaidChargeId: story.chargeId });
      } catch {
        await failStoryStart(scope, story.id, story.chargeId);
        throw new PublishingError(STORY_START_NOTE, 502, "story.writeStart");
      }
      kickRunner();
      return Response.json({ id: story.id }, { status: 201 });
    }
    if (parsed.data.channel === "YOUTUBE_VIDEO") {
      const { scheduledFor, ...yt } = parsed.data;
      const { item, repeated } = await createYouTubePost(scope, { ...yt, ...(scheduledFor ? { scheduledFor: new Date(scheduledFor) } : {}) });
      return Response.json({ id: item.id }, { status: repeated ? 200 : 201 });
    }
    if (parsed.data.channel === REEL_POST_CHANNEL || parsed.data.channel === "FACEBOOK_REEL") {
      const { scheduledFor, ...reel } = parsed.data;
      const { item, repeated } = await createWrittenPost({ ...scope, ...reel, photoKeys: [], ...(scheduledFor ? { scheduledFor: new Date(scheduledFor) } : {}) });
      return Response.json({ id: item.id }, { status: repeated ? 200 : 201 });
    }
    if ("text" in parsed.data) {
      const { scheduledFor, ...written } = parsed.data;
      const { item, repeated } = await createWrittenPost({ ...scope, ...written, ...(scheduledFor ? { scheduledFor: new Date(scheduledFor) } : {}) });
      return Response.json({ id: item.id, repeated }, { status: repeated ? 200 : 201 });
    }
    const { scheduledFor, ...post } = parsed.data;
    const { item, repeated } = await createPost({ ...scope, ...post, ...(scheduledFor ? { scheduledFor: new Date(scheduledFor) } : {}) });
    // A repeat that raced past the check above: the same post, no second run.
    if (repeated) return Response.json({ id: item.id });
    await startAgentRun({ workspaceId: scope.workspaceId, brandId: scope.brandId, agentKey: "creator", trigger: "event", input: { itemId: item.id } }).catch(() => null);
    kickRunner();
    return Response.json({ id: item.id }, { status: 201 });
  } catch (error) {
    if (error instanceof PublishingError) return problemResponse({ type: "https://api.brandpilot/errors/publishing", title: error.message, status: error.status, detail: error.message, code: error.code, ...error.data });
    return fromAccessError(error);
  }
}
