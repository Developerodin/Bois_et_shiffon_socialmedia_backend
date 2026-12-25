import { ContentChannel } from "@prisma/client";
import { z } from "zod";
import { CAPTION_STORAGE_MAX, isHandReel, POST_TICKS } from "@/shared";
import { fromAccessError, problemResponse } from "@/server/api/http-error";
import { authorizeBrandRoute, type BrandRouteParams } from "@/server/api/brand-route";
import { YouTubeEdit } from "@/server/youtube/edit-input";
import { startAgentRun } from "@/server/agents/engine";
import { prisma } from "@/server/db/prisma";
import { boardsByAccount } from "@/server/services/pinterest-boards";
import { withBoards } from "@/server/services/publish-readiness";
import { kickRunner } from "@/server/jobs/runner";
import { autoPublish } from "@/server/services/automations";
import { tellDecided } from "@/server/notifications/post-steps";
import { addChannel, decide, makeMainVersion, markDone, postAiAllowed, postRest, PublishingError, releaseState, renamePost, saveDraft, schedulePublication, setOwner, setPlannedBoard, setMadeWithAi, settleFrame, settlePublication } from "@/server/services/publishing";
import { deletePost } from "@/server/services/idea-plan";
import { loginEndsWarning, setPostDate } from "@/server/services/post-date";
import { xSpendWarning } from "@/server/services/x-spend";
import { registerManualPost } from "@/server/services/manual-post";
import { personDrafts, sentBack } from "@/server/content/draft-author";
import { isStory } from "@/server/content/post-type";
import { rewriteCantHelp } from "@/server/content/rewrite-cap";
import { setByHand } from "@/server/stories/by-hand";
import { parseStoryInput } from "@/server/stories/body";
import { copyStoryToFacebook, deleteStory, duplicateStory, failStoryStart, reopenStoryWrite, saveStoryVersion, STORY_START_NOTE, storyView } from "@/server/stories/service";

// Queued work runs after the response (kickRunner); give it room to finish.
export const maxDuration = 300;

type Params = { params: Promise<BrandRouteParams & { contentId: string }> };

const text = (max: number) => z.string().max(max).default("");
const CAPTION_OVER = `The text takes ${CAPTION_STORAGE_MAX} characters at most.`;
const list = (items: number, max: number) => z.array(z.string().max(max, `${max} characters at most`)).max(items, `${items} at most`).default([]);

const board = z.object({ id: z.string().trim().min(1).max(100), name: z.string().trim().min(1).max(200) });

const Action = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("edit"),
    version: z.number().int().min(0),
    // The type the post becomes (an Instagram post, carousel or reel: saveDraft checks it); left out, it keeps its own.
    channel: z.enum(ContentChannel).optional(),
    body: z.object({ hook: text(500), caption: z.string().min(1).max(CAPTION_STORAGE_MAX, CAPTION_OVER), hashtags: list(30, 100), slides: list(20, 1000), script: list(30, 1000), pinTitle: text(200), altText: text(1000), pinLink: z.string().max(2000).optional(), photoKeys: z.array(z.string().max(300)).max(10).optional(),
      // The linked products: sent unchanged (the phone sends the whole body back) they carry over; a changed list is checked
      // by saveDraft (at most MAX_EDIT_PRODUCTS, added ids live in this brand). 20 here so a legacy list still round-trips.
      productIds: z.array(z.string().min(1).max(100)).max(20).optional(),
      // A non-Studio reel's video: a verified clip of this brand (saveDraft checks it); any other post refuses a new one.
      videoKey: z.string().min(1).max(300).optional(),
      // A YouTube post's settings (checked by saveDraft with youtubeProblem); ignored on other channels.
      youtube: YouTubeEdit.optional() }),
  }),
  // noAutoPublish: the app's Schedule approves and then schedules itself, so auto-publish stays out of its way.
  // override: "Approve anyway" past product availability issues; switchProducts: a send-back asking for another product.
  // cancelSchedule: a send-back that also takes a scheduled post off the schedule.
  // packageHash: the latest.packageHash of the draft the person was shown (the content list's); optional, the phone omits it.
  // seenScheduledFor: the planned date the approver was shown (null: none); another date now is a 409 unless dateOverride,
  // which names the date it approves (overrideScheduledFor: the 409's date). Optional here only so a missing one reaches
  // decide, which refuses an approval without it (409 approval.dateUnknown); a send-back or rejection doesn't need it.
  z.object({ action: z.literal("decide"), version: z.number().int(), verdict: z.enum(["APPROVED", "CHANGES_REQUESTED", "REJECTED"]), note: z.string().max(2000).optional(), noAutoPublish: z.boolean().optional(), override: z.boolean().optional(), switchProducts: z.boolean().optional(), cancelSchedule: z.boolean().optional(), keepVideo: z.boolean().optional(), packageHash: z.string().max(128).optional(), seenScheduledFor: z.string().datetime({ offset: true }).nullable().optional(), dateOverride: z.boolean().optional(), overrideScheduledFor: z.string().datetime({ offset: true }).nullable().optional(), shownMadeWithAi: z.boolean().optional() }),
  z.object({
    action: z.literal("publish"),
    version: z.number().int(),
    connectionId: z.string().min(1),
    boardId: z.string().max(100).optional(),
    // The board's name as listed: a pin scheduled on another board than planned keeps it as its plan.
    boardName: z.string().max(200).optional(),
    imageUrl: z.string().max(2000).optional(),
    imageLinks: z.array(z.string().max(2000)).max(10).optional(),
    mediaKeys: z.array(z.string().max(300)).max(10).optional(),
    videoUrl: z.string().max(2000).optional(),
    runAt: z.string().datetime({ offset: true }).optional(),
    // An X post: the "Made with AI" label the person was shown (here and in decide); another one now is a 409.
    shownMadeWithAi: z.boolean().optional(),
  }),
  z.object({ action: z.enum(["cancel", "posted", "not-posted"]), attemptId: z.string().min(1), url: z.string().max(2000).optional() }),
  // The app's "Fix it" / "Try again": the writer (re)writes a post that's waiting for a draft, blocked or sent back,
  // or the check runs on a draft that has none (a person's draft: their "Run quality check", only advice).
  z.object({ action: z.literal("rewrite"), version: z.number().int().min(0) }),
  // A story's save: `story` is checked by parseStoryInput (which also strips server fields).
  z.object({ action: z.literal("editStory"), version: z.number().int().min(0), story: z.unknown() }),
  // A partly posted story: post the frames still missing (confirm: go ahead although posted frames expired), leave it
  // as it is, or say whether the unconfirmed frame (0-based) appeared.
  z.object({ action: z.literal("postRest"), attemptId: z.string().min(1), confirm: z.boolean().optional() }),
  z.object({ action: z.literal("markDone"), attemptId: z.string().min(1) }),
  z.object({ action: z.literal("settleFrame"), attemptId: z.string().min(1), frame: z.number().int().min(0).max(4), appeared: z.boolean() }),
  // byHand: a story due to be posted by a person (`at`; null turns it off). postedByHand: any approved post was posted by hand (url: its link, checked and kept).
  z.object({ action: z.literal("byHand"), at: z.string().datetime({ offset: true }).nullable() }),
  z.object({ action: z.literal("postedByHand"), url: z.string().max(2000).optional() }),
  // Give the post to someone who works on the brand, or to nobody (null).
  z.object({ action: z.literal("setOwner"), userId: z.string().min(1).max(100).nullable() }),
  // The post's name in the app. `from`: the name the person saw (compare-and-set). Its limit is renamePost's.
  z.object({ action: z.literal("rename"), from: z.string().max(2000), title: z.string().max(2000) }),
  // A Pinterest Pin's planned board, from the boards this view lists (null clears it).
  z.object({ action: z.literal("planBoard"), board: board.nullable() }),
  // X's "Made with AI" label (null: back to the default). For whoever approves or publishes: setMadeWithAi checks it.
  z.object({ action: z.literal("madeWithAi"), value: z.boolean().nullable() }),
  // The post's planned date (null clears it), or a scheduled post's Move. `from`: the date the person saw (compare-and-set);
  // `timeZone` (their browser zone) is still accepted and ignored: the brand's zone, else UTC, decides (setPostDate).
  // Permission depends on the status: setPostDate checks it.
  z.object({ action: z.literal("set-date"), from: z.string().datetime({ offset: true }).nullable(), scheduledFor: z.string().datetime({ offset: true }).nullable(), requestId: z.string().min(8).max(100), timeZone: z.string().max(100).optional() }),
  // "Make this the main version": `from`, an older version, over `version`, the latest the person was shown.
  z.object({ action: z.literal("makeMain"), version: z.number().int().min(1), from: z.number().int().min(1) }),
  // The post on another channel too (addChannel): `tick` and what is that channel's own. Without a tick, as older apps
  // send it, Instagram's post goes on Facebook or the other way round; a reel is only marked, `off` unmarks it.
  // An Instagram Reel with the tick facebook gets its own Facebook Reel, where they are on.
  // Strict: a server that doesn't know a field must refuse it, never drop it and make the wrong post.
  z.object({
    action: z.literal("addChannel"), version: z.number().int().min(1).optional(), off: z.boolean().optional(),
    tick: z.enum(POST_TICKS).optional(), text: z.string().max(CAPTION_STORAGE_MAX, CAPTION_OVER).optional(), photoKeys: z.array(z.string().min(1).max(300)).max(10).optional(),
    pinTitle: z.string().max(200).optional(), pinLink: z.string().max(2000).optional(), board: board.optional(),
  }).strict().refine((b) => b.tick || [b.text, b.photoKeys, b.pinTitle, b.pinLink, b.board].every((v) => v === undefined), { path: ["tick"], message: "Choose the channel." }),
  z.object({ action: z.literal("duplicate") }),
  // An Instagram story as a Facebook story of its own; `version`: the one the person was shown.
  z.object({ action: z.literal("copyToFacebook"), version: z.number().int().min(1) }),
  z.object({ action: z.literal("delete") }),
  // "Delete post" on the web: any post that hasn't gone out (deletePost). "delete" above is the phone's, for draft stories.
  z.object({ action: z.literal("remove") }),
]);

const PERMISSION = { addChannel: "content.create", rewrite: "content.create", edit: "content.create", editStory: "content.create", duplicate: "content.create", copyToFacebook: "content.create", setOwner: "content.create", rename: "content.create", makeMain: "content.create", planBoard: "content.create", madeWithAi: "brand.read", "set-date": "brand.read", delete: "content.create", remove: "content.create", decide: "content.approve", publish: "publish.execute", postRest: "publish.execute", markDone: "publish.execute", byHand: "publish.execute", postedByHand: "publish.execute", settleFrame: "publish.execute", cancel: "publish.execute", posted: "publish.execute", "not-posted": "publish.execute" } as const;

/** Approval history, publishing history, and where this post can go (with Pinterest boards). */
export async function GET(request: Request, context: Params) {
  try {
    const scope = await authorizeBrandRoute(request, context.params, "brand.read");
    if (scope instanceof Response) return scope;
    const { contentId } = await context.params;
    const perms = scope.perms;
    const state = await releaseState(scope, contentId, perms, scope.userId);
    // Boards are for scheduling: only people who publish make the Pinterest calls.
    const boards = state.requirements.needsBoard && perms.has("publish.execute") ? await boardsByAccount(state.accounts.map((a) => a.id)) : {};
    return Response.json({ ...state, readiness: withBoards(state.readiness, boards), boards, ...(await storyExtras(scope, contentId, state.requirements)) });
  } catch (error) {
    return toProblem(error);
  }
}

export async function POST(request: Request, context: Params) {
  try {
    const parsed = Action.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      // e.g. "body.slides: 20 at most", so people know which limit they hit. The caption's is a sentence of its own.
      const detail = parsed.error.issues.slice(0, 3).map((i) => (i.message === CAPTION_OVER ? i.message : `${i.path.join(".")}: ${i.message}`)).join("; ");
      return problemResponse({ type: "https://api.brandpilot/errors/validation", title: "Invalid request", status: 400, detail });
    }
    const body = parsed.data;
    const scope = await authorizeBrandRoute(request, context.params, PERMISSION[body.action]);
    if (scope instanceof Response) return scope;
    const { contentId: itemId } = await context.params;
    // A rewrite or a send-back starts free AI runs (Creator, Quality): capped per workspace per day. A person's edit is
    // always saved; only the check it may start counts (checkNow). A send-back is counted inside decide, once the post
    // exists and the send-back can happen (decide's beforeWrite).
    const aiCap = async () => {
      if (!(await postAiAllowed(scope.workspaceId))) throw new PublishingError("Too many posts written today. Try again tomorrow.", 429);
    };
    if (body.action === "rewrite") await aiCap();
    // Quality checks this draft now, or at the next daily run when today's allowance is spent.
    const checkNow = async (version: number, id = itemId) => {
      if (await postAiAllowed(scope.workspaceId)) await startAgentRun({ workspaceId: scope.workspaceId, brandId: scope.brandId, agentKey: "quality", trigger: "event", input: { itemId: id, version } }).catch(() => null);
    };
    if (body.action === "setOwner") {
      await setOwner(scope, itemId, body.userId);
      return new Response(null, { status: 204 });
    }
    if (body.action === "rename") return Response.json({ title: await renamePost(scope, itemId, body.from, body.title) });
    if (body.action === "planBoard") {
      await setPlannedBoard(scope, itemId, body.board);
      return Response.json(await releaseState(scope, itemId, scope.perms, scope.userId));
    }
    if (body.action === "madeWithAi") {
      await setMadeWithAi(scope, itemId, body.value);
      return Response.json(await releaseState(scope, itemId, scope.perms, scope.userId));
    }
    if (body.action === "set-date") {
      const change = await setPostDate({ ...scope, perms: scope.perms, itemId, from: body.from ? new Date(body.from) : null, to: body.scheduledFor ? new Date(body.scheduledFor) : null, requestId: body.requestId });
      const state = await releaseState(scope, itemId, scope.perms, scope.userId);
      return Response.json({ ...state, dateChange: { from: change.from, to: change.to, timeZone: change.timeZone, warnings: change.warnings, replayed: change.replayed } });
    }
    if (body.action === "makeMain") {
      const { checked, ...madeMain } = await makeMainVersion({ ...scope, itemId, version: body.version, from: body.from });
      // An agent's version that was never checked.
      if (!checked && madeMain.status === "DRAFT_REVIEW") {
        await checkNow(madeMain.version);
        kickRunner();
      }
      return Response.json({ ...(await releaseState(scope, itemId, scope.perms, scope.userId)), madeMain });
    }
    if (body.action === "addChannel") {
      const { id, repeated, needsClip } = await addChannel(scope, itemId, body);
      return Response.json({ id, repeated, ...(needsClip ? { needsClip } : {}) }, { status: repeated || id === itemId ? 200 : 201 });
    }
    if (body.action === "duplicate") {
      const copy = await duplicateStory(scope, itemId);
      return Response.json({ id: copy.id }, { status: 201 });
    }
    if (body.action === "copyToFacebook") {
      const copy = await copyStoryToFacebook(scope, itemId, body.version);
      if (!copy.repeated) {
        await checkNow(1, copy.id);
        kickRunner();
      }
      return Response.json(copy, { status: copy.repeated ? 200 : 201 });
    }
    if (body.action === "delete") {
      await deleteStory(scope, itemId);
      return new Response(null, { status: 204 });
    }
    if (body.action === "remove") {
      await deletePost(scope, itemId);
      return new Response(null, { status: 204 });
    }
    if (body.action === "editStory") {
      const saved = await saveStoryVersion(scope, itemId, body.version, parseStoryInput(body.story), { kind: "person", userId: scope.userId });
      // Saved now: check it now, as for posts. Rendering: the render job starts Quality itself once the version exists.
      if (saved.status === "saved") await checkNow(saved.version);
      kickRunner();
      const state = await releaseState(scope, itemId, scope.perms, scope.userId);
      return Response.json({ ...state, saved: saved.status, ...(await storyExtras(scope, itemId, state.requirements)) });
    } else if (body.action === "edit") {
      const saved = await saveDraft({ ...scope, itemId, version: body.version, body: body.body, channel: body.channel });
      // An agent's words still need their check: now rather than at the next daily run, so the person can schedule it
      // today. Words the person wrote wait for approval already (saveDraft).
      if (saved.status === "DRAFT_REVIEW") await checkNow(saved.version);
      kickRunner();
    } else if (body.action === "rewrite") {
      const item = await prisma.contentItem.findFirst({
        where: { id: itemId, workspaceId: scope.workspaceId, brandId: scope.brandId, studio: false },
        select: {
          id: true,
          studio: true,
          status: true,
          channel: true,
          brief: true,
          versions: { orderBy: { version: "desc" }, take: 1, select: { id: true, version: true, createdBy: true, body: true, checks: { orderBy: { createdAt: "desc" }, take: 1, select: { overall: true, results: true } } } },
          decisions: { orderBy: { createdAt: "desc" }, take: 1, select: { verdict: true, contentVersionId: true } },
        },
      });
      const latest = item?.versions[0];
      const story = !!item && isStory(item.channel);
      // A story whose writer failed (or never started) is BLOCKED; "Fix it" reopens it.
      // A person's draft waiting for approval: only its optional check can be asked for. Once checked, or before an
      // approver asks for changes, the Creator leaves it alone.
      const byPerson = !!item && (await personDrafts(prisma, [item])).has(item.id);
      const back = !!item && !!latest && sentBack(item.decisions[0], latest.id);
      if (!item || !["BRIEF_READY", "DRAFT_REVIEW", ...(story ? ["BLOCKED"] : []), ...(byPerson ? ["AWAITING_APPROVAL"] : [])].includes(item.status) || (latest?.version ?? 0) !== body.version) {
        throw new PublishingError("This post isn't waiting for the writer any more. Reload it.", 409);
      }
      // A draft with no check yet needs the check, not a new draft (the writer leaves people's edits alone).
      const unchecked = !back && (item.status === "DRAFT_REVIEW" || byPerson) && latest && !latest.checks[0];
      if (byPerson && !back && !unchecked) throw new PublishingError("This draft is already checked. Edit it, or ask the approver for changes.", 409);
      // The writer leaves YouTube posts alone (creator.ts): only their missing check can be asked for again.
      if (item.channel === "YOUTUBE_VIDEO" && !unchecked) throw new PublishingError("Edit the YouTube post to fix it.", 409);
      // So does it a reel a person planned (HAND_REEL): its text and video are theirs.
      if (isHandReel(item.brief) && !unchecked) throw new PublishingError("Edit the reel to fix it.", 409);
      // Blockers only a person can fix (or a story's media): the Creator would skip it. Not when an approver sent it
      // back: the Creator rewrites that from their note.
      if (item.status === "DRAFT_REVIEW" && latest?.checks[0]?.overall === "BLOCKER" && !back && rewriteCantHelp(item.channel, latest.checks[0].results)) {
        throw new PublishingError("A new draft can't fix this: it needs a person (see the findings).", 409);
      }
      // A story with no version whose charge was refunded pays again (5 credits, once per retry); anything else is free.
      const chargeId = story && !unchecked ? await reopenStoryWrite(scope, itemId) : null;
      try {
        await startAgentRun({ workspaceId: scope.workspaceId, brandId: scope.brandId, agentKey: unchecked ? "quality" : "creator", trigger: "event", input: unchecked ? { itemId, version: latest.version } : { itemId }, ...(chargeId ? { prepaidChargeId: chargeId } : {}) });
      } catch (e) {
        if (!chargeId) throw e;
        await failStoryStart(scope, itemId, chargeId);
        throw new PublishingError(STORY_START_NOTE, 502, "story.writeStart");
      }
      kickRunner();
    } else if (body.action === "decide") {
      // Sent back: the Creator rewrites the post (studio reels are rewritten in the app's chat instead; a YouTube post's
      // settings and video, and a hand-planned reel, are the person's, so they edit it themselves).
      let rewrite = false;
      let limit = false;
      const beforeWrite = async (item: { studio: boolean; channel: string; brief: unknown }, { stops, limited }: { stops: boolean; limited: boolean }) => {
        rewrite = body.verdict === "CHANGES_REQUESTED" && !item.studio && item.channel !== "YOUTUBE_VIDEO" && !isHandReel(item.brief);
        if (!rewrite) return;
        if (!stops) return aiCap();
        // An approved or scheduled post is stopped all the same; only its rewrite is left out.
        limit = limited || !(await postAiAllowed(scope.workspaceId));
        rewrite = !limit;
      };
      const decision = await decide({ ...scope, itemId, version: body.version, verdict: body.verdict, note: body.note, override: body.override, switchProducts: body.switchProducts, cancelSchedule: body.cancelSchedule, keepVideo: body.keepVideo, packageHash: body.packageHash, seenScheduledFor: body.seenScheduledFor === undefined ? undefined : body.seenScheduledFor ? new Date(body.seenScheduledFor) : null, dateOverride: body.dateOverride, overrideScheduledFor: body.overrideScheduledFor === undefined ? undefined : body.overrideScheduledFor ? new Date(body.overrideScheduledFor) : null, byClient: scope.clientReviewer, shownMadeWithAi: body.shownMadeWithAi, beforeWrite });
      // After an override the person schedules: auto-publish would re-book the first account after a cancelled schedule.
      // A client reviewer's approval never publishes by itself: staff schedule or post it.
      if (body.verdict === "APPROVED" && !body.noAutoPublish && !body.override && !decision.byClient) {
        await autoPublish(scope, itemId);
        kickRunner();
      }
      // Not started (the Creator is switched off here): the person edits it.
      if (rewrite) rewrite = await startAgentRun({ workspaceId: scope.workspaceId, brandId: scope.brandId, agentKey: "creator", trigger: "event", input: { itemId, decisionId: decision.id } }).then(() => true, () => false);
      await tellDecided(scope, decision, { edit: !rewrite });
      if (rewrite) kickRunner();
      // What happens now, for the sentence after sending it back. A client isn't told of limits or who writes.
      if (body.verdict === "CHANGES_REQUESTED") {
        const sentBack = scope.clientReviewer ? "told" : rewrite ? "rewriting" : limit ? "limit" : "edit";
        return Response.json({ ...(await releaseState(scope, itemId, scope.perms, scope.userId)), sentBack });
      }
    } else if (body.action === "publish") {
      const a = await schedulePublication({ ...scope, itemId, version: body.version, connectionId: body.connectionId, boardId: body.boardId, boardName: body.boardName, imageUrl: body.imageUrl, imageLinks: body.imageLinks, mediaKeys: body.mediaKeys, videoUrl: body.videoUrl, runAt: body.runAt ? new Date(body.runAt) : undefined, shownMadeWithAi: body.shownMadeWithAi });
      if (a.runAt.getTime() <= Date.now() + 5_000) kickRunner();
      const state = await releaseState(scope, itemId, scope.perms, scope.userId);
      // `warnings`: the account's login ends before the post goes out, or X's monthly allowance may be used up by then.
      const warnings = [
        ...(await loginEndsWarning(prisma, a.connectionId, a.runAt, state.date.timeZone)),
        ...(scope.clientReviewer ? [] : await xSpendWarning(prisma, a)),
      ];
      return Response.json({ ...state, ...(warnings.length && { warnings }) });
    } else if (body.action === "postRest") {
      await postRest({ ...scope, itemId, attemptId: body.attemptId, confirm: body.confirm });
      kickRunner();
    } else if (body.action === "byHand") {
      await setByHand(scope, itemId, body.at ? new Date(body.at) : null);
    } else if (body.action === "postedByHand") {
      await registerManualPost(scope, itemId, body.url);
    } else if (body.action === "markDone") {
      await markDone({ ...scope, itemId, attemptId: body.attemptId });
    } else if (body.action === "settleFrame") {
      await settleFrame({ ...scope, itemId, attemptId: body.attemptId, frame: body.frame, appeared: body.appeared });
    } else {
      await settlePublication({ ...scope, itemId, attemptId: body.attemptId, action: body.action, url: body.url });
    }
    return Response.json(await releaseState(scope, itemId, scope.perms, scope.userId));
  } catch (error) {
    return toProblem(error);
  }
}

/** A story's render progress and rendered frames (signed for an hour); nothing for other posts. */
async function storyExtras(scope: { workspaceId: string; brandId: string }, itemId: string, requirements: object) {
  return "frames" in requirements ? storyView(scope, itemId) : {};
}

function toProblem(error: unknown) {
  if (error instanceof PublishingError) {
    return problemResponse({ type: "https://api.brandpilot/errors/publishing", title: error.message, status: error.status, detail: error.message, code: error.code, ...error.data });
  }
  return fromAccessError(error);
}
