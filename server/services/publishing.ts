import { createHash } from "node:crypto";
import { needsAiDisclosure, postText } from "@/server/content/post-text";
import type { ApprovalVerdict, ConnectionStatus, ContentChannel, ContentStatus, IntegrationProvider, Prisma, PublicationAttempt } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { alertRecipients } from "@/server/notifications/ads";
import { tellWaiting } from "@/server/notifications/post-steps";
import { brandZone, resolveBrandZone, zonedText } from "@/server/brand-zone";
import { facebookReelsOn, facebookStoriesOn, namedApart, publishingOff } from "@/server/integrations/linkedin-api";
import { instagramPermalink, instagramPublishingLimit, PUBLISHERS, PublishRefused, refusalKind } from "@/server/integrations/publishers";
import { publicRefusal, REFUSALS, scrubRefusal } from "@/shared/publish-refusal";
import { MAX_PICTURE_BYTES } from "@/server/integrations/linkedin";
import { providerConfig } from "@/server/integrations/providers";
import { X_MAX_PICTURE_BYTES } from "@/server/integrations/x";
import { xPremium } from "@/server/integrations/x-api";
import { linkedinWasOpen } from "@/server/integrations/linkedin-open";
import type { YouTubeAccess, YouTubeUpload } from "@/server/integrations/youtube";
import { enqueueJob, holdsLease, type Lease } from "@/server/jobs/queue";
import { accessToken, markReconnect, ReconnectNeeded, xAccessToken } from "@/server/services/connections";
import { endFault, faultLive, reportFault } from "@/server/services/our-faults";
import { resetAiLabel } from "@/server/content/ai-label";
import { channelsOff, type FramesOut, offByItself, offWhere, ownSwitchName, restSwitchedOff, switchedOff } from "@/server/services/x-allowed";
import { releaseXSpend, reserveXSpend, overXLimit, xLimitReached, xPostCost, xSpendView } from "@/server/services/x-spend";
import { loginProblem } from "@/server/services/reconnect-needed";
import { postDateMode, postDateRefusal, type PostDateChange } from "@/shared/post-date";
import { ALSO, approvedMedia, autoPublishNeedsAccount, CAPTION_LIMITS, CHAT_CHANNELS, CHANNEL_IMAGES, CHANNEL_SPEC, CHANNEL_TEXT_MAX, channelForTick, cleanPinLink, countedHashtags, EDITABLE_STATUSES, facebookReelProblem, isReelChannel, NEW_POST_CHANNELS, payloadText, pinDestination, pinTitleOf, PLATFORM_CHANNELS, POST_NAME_MAX, postedLength, postGroup, postsByHand, publishContent, REEL_POST_CHANNEL, reelPostProblem, renameRefusal, safeHttpUrl, tickOfChannel, writtenPostProblem, youtubeProblem, type PostTick, type WrittenPostChannel, type XPostView, type YouTubePrivacy, type YouTubeSettings } from "@/shared";
import { brandMemberPerms, effectivePermissions, hasOtherApprover, isClientMember, keyHolders, OWN_WORK_KEY, requirePermission } from "@/server/auth/permissions";
import { rolePermissions, type PermissionKey } from "@/server/auth/permissions.catalog";
import { linkedProducts, storedProductIds } from "@/server/catalog/linked";
import { recordDateChange, sameInstant } from "@/server/services/date-history";
import { goalBrief } from "@/server/content/post-brief";
import { draftText, gateIssues, linkedIds, type LinkedProduct, overrideOf, type PriceEntry, ProductOverride, productRows, type ProductRow, saidOf, snapshotOf, type TextIssue, withoutSaid } from "@/server/content/product-checks";
import { HAND_REEL } from "@/server/agents/chain";
import { bodyForType, briefForType, changeTypesIn, isStory, savedTypeChanges, typeChanges, typeOfVersion } from "@/server/content/post-type";
import { draftStanding, draftStandings, draftWords, MAIN_VERSION, mainChoices, type MainChoice, noteFor, personDrafts } from "@/server/content/draft-author";
import { campaignsById } from "@/server/catalog/campaigns";
import { type CampaignRow, campaignKind, isWithdrawn, offerIssues, offerRows, offerSnapshotOf, wallTime } from "@/server/content/offer-checks";
import { liveOfferFor, offerStated, productIdsForPhotos, productPhotos } from "@/server/content/knowledge";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { brandRefusalLanguage, CANT_HELP, refusedRequest } from "@/server/ai/refusal";
import { listProjectPeople } from "@/server/services/project-members";
import { personName, TEAM_MEMBER } from "@/server/content/person-name";
import { getMediaBytes, getMediaRange, mediaExists, mediaSize, signedMediaUrl } from "@/server/storage/media";
import { decryptCredentials, encryptCredentials } from "@/server/crypto/credentials";
import type { StoryBody } from "@/server/stories/body";
import { attemptOutcome, expiredFrames, type FrameProgress, nextFramesToPublish, publishingLimitRoom, settleStoryFrame, unconfirmedMessage, withFrame } from "@/server/stories/publish";
import { enqueueStoryRead } from "@/server/data/story-metrics";
import { publishReadiness, REFUSE } from "@/server/services/publish-readiness";
import { cleanMessage } from "@/server/text";

/**
 * Approval → publishing (design §6 "sealed package", DEC-015/016). Rules:
 * - An approval binds to one ContentVersion and the sha256 of exactly what will be posted.
 *   A newer draft voids it; publishing re-checks at the moment of posting.
 * - Decisions are append-only. The author of a draft can't approve it, unless nobody else in the workspace can (decide).
 * - One live attempt per (version, account). A platform refusal is FAILED (retry allowed); a
 *   timeout or 5xx is PENDING_VERIFY and is never retried blindly: a person checks the account.
 */
export const PUBLISH_JOB = "content.publish";

export class PublishingError extends Error {
  constructor(
    message: string,
    readonly status = 409,
    /** Stable string clients can switch on; story refusals always carry one. */ readonly code?: string,
    /** Extra fields for the problem JSON (e.g. `expiredFrames`), so apps needn't parse the message. */ readonly data?: Record<string, number | string | boolean>,
  ) {
    super(message);
  }
}

type Body = { hook?: string; caption?: string; hashtags?: string[]; pinTitle?: string; altText?: string; pinLink?: string; aiDisclosure?: boolean; presenter?: string; voice?: string; language?: string };

export const CHANNEL_PROVIDER: Record<ContentChannel, IntegrationProvider | null> = {
  FACEBOOK_POST: "META",
  FACEBOOK_REEL: "META",
  FACEBOOK_STORY: "META",
  INSTAGRAM_POST: "INSTAGRAM",
  THREADS_POST: "THREADS",
  PINTEREST_PIN: "PINTEREST",
  INSTAGRAM_CAROUSEL: "INSTAGRAM",
  INSTAGRAM_REEL: "INSTAGRAM",
  INSTAGRAM_STORY: "INSTAGRAM",
  LINKEDIN_POST: "LINKEDIN", // by hand while the brand has no Page connected (byHandNow)
  X_POST: "X", // by hand while the brand has no X account connected (byHandNow)
  YOUTUBE_VIDEO: "YOUTUBE",
};
// How many images each channel takes [min, max] (shared with New post); Reels take a video, stories their frames.
const IMAGES: Record<ContentChannel, readonly [number, number]> = CHANNEL_IMAGES;
const TEXT_LIMIT: Partial<Record<ContentChannel, number>> = CHANNEL_TEXT_MAX;

// approvedMedia, pinTitleOf and pinDestination live in shared/publish-content.ts (the Post Preview uses them too).
export { approvedMedia, pinDestination, pinTitleOf };
/** The same keys in the same order. */
export const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((k, i) => k === b[i]);
/** The refusal of pictures or links a request or a booking names besides the approved draft's own. */
const NOT_APPROVED = "Post the photos on the approved draft, or edit the post first";
/** The channel's picture cap when `keys` is over it (only channels that post pictures; a reel's cover isn't counted), else null. */
function overCap(channel: ContentChannel, keys: readonly string[]) {
  const max = IMAGES[channel][1];
  return max > 0 && keys.length > max ? max : null;
}
/** An attempt that is scheduled, going out or out (the post's account is taken). */
export const LIVE_STATUSES = ["SCHEDULED", "PUBLISHING", "PUBLISHED", "PENDING_VERIFY", "PARTIAL"] as const;
const LIVE: Prisma.EnumPublicationStatusFilter = { in: [...LIVE_STATUSES] };

/** postsByHand for a workspace: an account of a channel that is off for it (channelsOff) counts as none. */
export const byHandNow = (channel: ContentChannel, connections: readonly { provider: IntegrationProvider; status: ConnectionStatus }[], off: (provider: IntegrationProvider) => boolean) =>
  postsByHand(channel, connections.filter((c) => !off(c.provider)));
/** A brand's connections (not the revoked ones) and the channels off for its workspace. */
export async function brandConnections(scope: { workspaceId: string; brandId: string }, db: Prisma.TransactionClient = prisma) {
  const [connections, off] = await Promise.all([
    db.integrationConnection.findMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, status: { not: "REVOKED" } }, select: { id: true, provider: true, status: true, xTier: true } }),
    channelsOff(scope.workspaceId, db),
  ]);
  return { connections, off };
}
/** byHandNow for a brand, its connections read once (`read`: when the caller is reading them already). */
export async function handChannels(scope: { workspaceId: string; brandId: string }, db: Prisma.TransactionClient = prisma, read = brandConnections(scope, db)) {
  const { connections, off } = await read;
  return (channel: ContentChannel) => byHandNow(channel, connections, off);
}
/** For one channel: nothing is read where the connections don't matter. */
export const channelByHand = async (scope: { workspaceId: string; brandId: string }, channel: ContentChannel, db?: Prisma.TransactionClient) =>
  CHANNEL_SPEC[channel].handWhenUnconnected ? (await handChannels(scope, db))(channel) : byHandNow(channel, [], publishingOff);

/**
 * By hand, for one post (`now`: channelByHand): on LinkedIn and X one that is booked or out keeps the way it went, whatever is
 * connected or switched off since. `booked`: it has an attempt that is LIVE_STATUSES; out without one, a person posted it.
 */
export const postByHand = (post: { channel: ContentChannel; status: ContentStatus }, booked: boolean, now: boolean) =>
  CHANNEL_SPEC[post.channel].handWhenUnconnected && (booked || post.status === "PUBLISHED" || post.status === "REVIEWED") ? !booked : now;

/** `byHand` (channelByHand, postByHand): the brand posts this channel by hand, so there is no provider to publish through. */
export function publishRequirements(channel: ContentChannel, byHand = false) {
  const [minImages, maxImages] = IMAGES[channel];
  const base = { provider: byHand ? null : CHANNEL_PROVIDER[channel], needsImage: minImages > 0, minImages, maxImages, needsVideo: isReelChannel(channel), needsBoard: channel === "PINTEREST_PIN" };
  return isStory(channel) ? { ...base, frames: [3, 5] as [number, number] } : base;
}

/** Where the post's media lives: our private uploads (signed at posting time) and/or public links. */
type Target = { boardId: string | null; imageUrl?: string | null; media?: string[]; links?: string[]; videoUrl?: string | null; videoKey?: string | null; /** An X post's "Made with AI" label and its cost (x-spend.ts), as booked. */ x?: { madeWithAi: boolean; cost: number } };
/**
 * A story attempt posts the frames of its sealed version (no media in the target). `progress`: every frame this
 * attempt or an earlier one of the same story posted, and the one in flight (see server/stories/publish.ts).
 * `errorCode`: the stable code of the attempt's refusal, for the apps.
 */
type StoryTarget = { story: true; frames: number; progress: FrameProgress; errorCode?: string };
export const storyTargetOf = (t: unknown): StoryTarget | null => (t && typeof t === "object" && (t as StoryTarget).story === true && Array.isArray((t as StoryTarget).progress) ? (t as StoryTarget) : null);
/**
 * A YouTube attempt's upload session (encrypted with the credentials key: whoever holds the URL can upload to the
 * channel) and how many times a lost job has picked it up again.
 */
export type YouTubeProgress = { session: string; resumes: number };
export const youtubeProgressOf = (t: unknown): YouTubeProgress | null => {
  const y = (t as { youtube?: Partial<YouTubeProgress> } | null)?.youtube;
  return y && typeof y.session === "string" && typeof y.resumes === "number" ? (y as YouTubeProgress) : null;
};
/** How many times one YouTube upload is picked up again after its job is lost, before a person is asked to check. */
export const YOUTUBE_RESUMES = 3;

/**
 * The channel's access while its upload runs: read again before each chunk (accessToken refreshes it 30 minutes before
 * it expires, so an upload longer than that keeps going) and refreshed whatever its expiry after a 401. A refresh
 * Google refuses marks the account for reconnect (accessToken); a disconnect midway stops the upload. `onToken` hears
 * of every token handed out, so a refusal marks the account by the one that was refused.
 */
const youtubeAccess = (connectionId: string, onToken: (token: string) => void): YouTubeAccess => {
  const fresh = async (force: boolean) => {
    const conn = await prisma.integrationConnection.findFirst({ where: { id: connectionId, status: "ACTIVE" } });
    if (!conn?.encryptedCredentials) throw new ReconnectNeeded("The account was disconnected");
    const token = await accessToken(conn, { force });
    onToken(token);
    return token;
  };
  return { current: () => fresh(false), renew: () => fresh(true) };
};

/** The YouTube upload of an approved body, its file read from storage in ranges; null when the file is missing. */
async function youtubePayload(body: Body, target: Target): Promise<YouTubeUpload | null> {
  const b = body as Body & { youtube?: YouTubeSettings };
  const key = target.videoKey;
  const bytes = key && b.youtube ? await mediaSize(key).catch(() => null) : null;
  if (!key || !b.youtube || bytes === null) return null;
  return {
    title: b.youtube.title, description: postText(body), tags: b.youtube.tags, privacy: b.youtube.privacy, madeForKids: b.youtube.madeForKids, short: b.youtube.short,
    syntheticMedia: body.aiDisclosure ?? needsAiDisclosure(body),
    video: { bytes, contentType: /\.mov$/i.test(key) ? "video/quicktime" : "video/mp4", read: (start, end) => getMediaRange(key, start, end) },
  };
}

export const postedCount = (progress: FrameProgress) => progress.filter((f) => f.state === "published").length;
/** An attempt's frames that are out, from its target; null for anything but a story. */
export const framesOut = (target: unknown): FramesOut | null => {
  const st = storyTargetOf(target);
  return st && { posted: postedCount(st.progress), total: st.frames };
};

/** The story's frames as approved, refused unless every one has its rendered file. Nothing is sent before this holds. */
function readyFrames(body: unknown) {
  const frames = (body as Partial<StoryBody> | null)?.frames ?? [];
  if (!frames.length || frames.some((f) => !f.renderedKey)) {
    throw new PublishingError(REFUSE.framesNotReady, 409, "story.framesNotReady");
  }
  return frames as (StoryBody["frames"][number] & { renderedKey: string })[];
}
const BUSINESS_ONLY = "Instagram only lets business accounts post stories this way. Post it by hand, or switch the account to Business.";
// ponytail: Graph's wording for a non-business account isn't documented for stories; matched loosely, checked on the first live run.
const NOT_BUSINESS = /business|professional account|creator account/i;

/** The platform's own words for a refusal, for the server log only (the message never carries a URL or a token). */
function logRefusal(attemptId: string, provider: IntegrationProvider, raw: string, e: unknown) {
  const err = (e instanceof PublishRefused ? (e.answer?.body as { error?: { code?: unknown; type?: unknown; error_subcode?: unknown } } | null)?.error : null) ?? null;
  console.warn("[publish] refused", attemptId, provider, raw, err ? { code: err.code, type: err.type, subcode: err.error_subcode } : "");
}

/**
 * What a publish error leaves on the attempt and the account. A refusal of a kind (refusalKind) gets its plain message
 * and code (shared/publish-refusal.ts), and marks the account for reconnect when the kind asks. Anything else keeps the
 * platform's text with Meta's ids and links masked (scrubRefusal), and an old-style token refusal ("401 …", "access
 * token") still marks the account, as before. The account keeps the cause alone (loginProblem, or that Meta refuses it for our app), never this message.
 * Meta's raw text goes to the server log only. `token`: the one it posted with; an account reconnected since (a post can
 * take minutes) is left alone.
 */
async function settleRefusal(attempt: { id: string; provider: IntegrationProvider }, conn: { id: string }, e: unknown, token: string) {
  const raw = e instanceof Error ? e.message.slice(0, 300) : "Unknown error";
  const kind = refusalKind(attempt.provider, e);
  const message = kind ? REFUSALS[kind].message(attempt.provider) : scrubRefusal(attempt.provider, raw);
  if (message !== raw) logRefusal(attempt.id, attempt.provider, raw, e);
  if (kind ? REFUSALS[kind].reconnect : attempt.provider !== "X" && e instanceof PublishRefused && /^401 |access token|OAuthException/i.test(raw)) {
    const answer = e instanceof PublishRefused ? (e.answer?.body as { error?: unknown } | null | undefined) : null;
    await markReconnect(conn.id, kind === "app-access" ? "meta-app-access" : loginProblem(attempt.provider, answer?.error), undefined, token);
  }
  return { message, code: kind ? REFUSALS[kind].code : null };
}

// The posted text lives in server/content/post-text.ts (the Quality rules count the same characters).
export { postText };

export function packageHash(item: { id: string; channel: string }, version: { id: string; body: unknown }) {
  return createHash("sha256").update(JSON.stringify([item.id, item.channel, version.id, version.body])).digest("hex");
}

export async function loadItem(scope: { workspaceId: string; brandId: string }, itemId: string, db: Prisma.TransactionClient = prisma) {
  const item = await db.contentItem.findFirst({
    where: { id: itemId, workspaceId: scope.workspaceId, brandId: scope.brandId },
    include: { versions: { orderBy: { version: "desc" }, take: 1, include: { checks: { orderBy: { createdAt: "desc" }, take: 1 } } } },
  });
  if (!item) throw new PublishingError("Post not found", 404);
  return { item, latest: item.versions[0] ?? null };
}

/** The statuses the post view offers Approve at (releaseState works out approveRefusal only there). */
const APPROVABLE: readonly string[] = ["AWAITING_APPROVAL", "APPROVED"];
/** A type change the post can't have (changeTypes), when saving and when previewing. */
export const TYPE_NOT_HERE = "This post can't change to that type.";

/** decide's refusal of the four-eyes rule; the post view (releaseState's approveRefusal) shows it before anyone presses Approve. */
export const OWN_DRAFT_REFUSAL = "You wrote this draft, so someone else has to approve it";

/**
 * The four-eyes rule: `userId` wrote `latest` and someone else could approve it. Studio reels are made and sent by the
 * same person (owner's call, 2026-10-30); a one-person business has nobody else (owner's call, 2026-11-02). A client
 * reviewer's approval doesn't count as someone else (hasOtherApprover). Nor does it hold for whoever runs the project
 * (OWN_WORK_KEY: Owner, Admin, Project admin; owner's call, 2026-12-16). Reads permissions and every member only for the
 * author's own draft. `perms`: the person's keys on the brand, when the caller has them.
 */
async function ownDraftNeedsOther(scope: { workspaceId: string; brandId: string }, item: { studio: boolean }, latest: { createdBy: string } | null, userId: string | undefined, perms?: ReadonlySet<string>) {
  if (!userId || !latest || latest.createdBy !== userId || item.studio) return false;
  if ((perms ?? (await effectivePermissions(scope.workspaceId, userId, scope.brandId))).has(OWN_WORK_KEY)) return false;
  return hasOtherApprover(scope.workspaceId, scope.brandId, userId);
}

/** The approval that currently lets this post go out, or null. */
export async function currentApproval(itemId: string, latest: { id: string; body: unknown } | null, channel: string, db: Prisma.TransactionClient = prisma) {
  if (!latest) return null;
  const last = await db.approvalDecision.findFirst({ where: { contentItemId: itemId }, orderBy: { createdAt: "desc" } });
  const ok = last?.verdict === "APPROVED" && last.contentVersionId === latest.id && last.packageHash === packageHash({ id: itemId, channel }, latest);
  return ok ? last : null;
}

/** `at`: the moment the post would go out (decide: later of now and scheduledFor; schedule: runAt; publish: now). */
type Loaded = {
  latest: { body: unknown; checks: { results: unknown }[] } | null;
  approval: { productOverride: unknown } | null;
  at: Date;
  /** The post, for a draft not approved yet: its text is then also judged on the products and offer as they are now (textIssues). */
  item?: { id: string; campaignId: string | null; channel: string; studio: boolean };
};
/**
 * The gate (approval, scheduling, publishing, the post view): every issue on the version's linked products, each with
 * its name, then its offer's issues; `refuses` ones stop the post. The approval's productOverride covers the
 * `overridable` ones (availability, an ended offer). The price and offer snapshots (`snapshotOf`, `offerSnapshotOf`) are
 * read from the rows a person's version was saved with (`saidOf`, first: they are the older ones) and from its latest
 * check's. The offer is the one those rows judged; no offer row raises nothing.
 * A person's draft saved before its version kept such rows, and never checked, is approved on the prices as they are
 * then, kept on its approval (`said`); a price no linked product has, or a linked offer, needs the check first
 * (textIssues): nobody can say whether those changed since it was written.
 */
export async function productGate(db: Prisma.TransactionClient, scope: { workspaceId: string; brandId: string }, loaded: Loaded) {
  return (await gateWithLinks(db, scope, loaded)).issues;
}
/**
 * `productGate` plus the linked products and campaigns it read (releaseState names overrides from them; `campaignIds`:
 * more to read; `zone`: the brand's zone when the caller already has it, so it isn't read again).
 */
async function gateWithLinks(db: Prisma.TransactionClient, scope: { workspaceId: string; brandId: string }, loaded: Loaded, campaignIds: (string | null)[] = [], zone?: string) {
  const ids = linkedIds(loaded.latest?.body);
  const check = loaded.latest?.checks[0];
  const parsed = ProductOverride.safeParse(loaded.approval?.productOverride);
  const override = parsed.success ? parsed.data : null;
  const kept = saidOf(loaded.latest?.body);
  // Studio reels and stories keep their check as it is: their text isn't judged again here.
  const draft = loaded.latest && !loaded.approval && loaded.item && !loaded.item.studio && !isStory(loaded.item.channel) ? loaded.item : null;
  const unkept = draft && !check && !kept ? draft : null;
  const rows = kept || check ? [...(kept ?? []), ...(Array.isArray(check?.results) ? check.results : [])] : override?.said;
  // Offer posts often link no product (whole-catalogue and category offers): their issues don't need any.
  const [linked, { campaigns, timeZone }, earlier] = await Promise.all([
    ids.length ? linkedProducts(db, scope, ids) : [],
    campaignsById(db, scope, [draft?.campaignId, offerSnapshotOf(rows)?.campaignId, ...campaignIds], zone),
    unkept && ids.length ? earlierPrices(db, unkept.id) : [],
  ]);
  const campaign = draft?.campaignId ? campaigns.get(draft.campaignId) : null;
  const said = unkept ? productRows(linked, draftText(loaded.latest!.body), earlier).filter((r) => snapshotOf([r]).length > 0) : [];
  const results = unkept ? said : rows;
  const prices = uniquePrices(snapshotOf(results));
  const offer = offerSnapshotOf(results);
  const offers = offer ? offerIssues(campaigns.get(offer.campaignId), offer, override, loaded.at, timeZone) : [];
  const byId = new Map(linked.map((l) => [l.id, l]));
  const products = gateIssues(linked, prices, override).map((i) => ({ ...i, name: byId.get(i.productId)!.name, state: byId.get(i.productId)!.state }));
  const text = draft ? textIssues(draftText(loaded.latest!.body), linked, campaign, loaded.at, timeZone, check ? null : prices, !!unkept) : [];
  return { issues: [...products, ...offers, ...text], linked, campaigns, timeZone, said };
}
/**
 * What a draft's own text says that nothing backs now. A discount no linked offer and no linked product's was-price has
 * refuses, for everyone and past any override. `prices` (a person's draft without a check; with one the check's rows
 * show it): an amount no linked product has is only named. `unkept`: that, or a linked offer, asks for the check instead.
 */
function textIssues(text: string, linked: LinkedProduct[], campaign: CampaignRow | null | undefined, at: Date, timeZone: string, prices: PriceEntry[] | null, unkept: boolean): TextIssue[] {
  const issue = (message: string, refuses: boolean): TextIssue => ({ kind: "text", message, refuses, overridable: false });
  const discounts = offerRows(campaign, [], linked, text, at, timeZone).filter((r) => r.status === "blocker").map((r) => issue(r.note, true));
  const unknown = prices ? productRows(linked, text, prices).filter((r) => r.kind === "price" && !r.productId) : [];
  if (unkept && (unknown.length || campaign?.offer)) return [...discounts, issue("This draft names a price or an offer that wasn't recorded when it was written. Run the quality check, then approve.", true)];
  return [...discounts, ...unknown.map((r) => issue(r.note, false))];
}
const uniquePrices = (entries: PriceEntry[]) => [...new Map(entries.map((e) => [`${e.productId}|${e.field}|${e.amount}`, e])).values()];
/**
 * The rows to keep with a version a person writes (`body.said`): what its text says about prices and its offer now,
 * judged with Quality's own rules, no AI. `before`: the post and the version it replaces. A price said earlier that is
 * still in the text stays as it was said, and so do the offer's terms while the words that go out are the same, so a
 * change since then isn't forgotten by saving again.
 */
export async function saidOn(
  db: Prisma.TransactionClient, scope: { workspaceId: string; brandId: string },
  draft: { channel: string; campaignId: string | null; scheduledFor: Date | null; body: unknown },
  before?: { itemId: string; latest: { body: unknown; checks: { results: unknown }[] } | null },
) {
  const ids = linkedIds(draft.body);
  const last = before?.latest;
  const [linked, { campaigns, timeZone }, prices] = await Promise.all([
    ids.length ? linkedProducts(db, scope, ids) : [],
    campaignsById(db, scope, [draft.campaignId]),
    before && ids.length ? earlierPrices(db, before.itemId) : [],
  ]);
  const text = draftText(draft.body);
  const lastRows = last ? [...(saidOf(last.body) ?? []), ...(Array.isArray(last.checks[0]?.results) ? last.checks[0].results : [])] : [];
  const isOffer = (r: unknown) => offerSnapshotOf([r]) !== null;
  const offer = last && draftWords(draft.channel, last.body) === draftWords(draft.channel, draft.body) ? lastRows.find(isOffer) : undefined;
  const at = new Date(Math.max(Date.now(), draft.scheduledFor?.getTime() ?? 0));
  return [
    ...productRows(linked, text, uniquePrices([...snapshotOf(saidOf(last?.body)), ...prices])).filter((r) => snapshotOf([r]).length > 0),
    ...(offer ? [offer] : offerRows(draft.campaignId ? campaigns.get(draft.campaignId) : null, [], linked, text, at, timeZone).filter(isOffer)),
  ];
}
/** The prices the post's newest check and its last approval recorded as said about its products. */
async function earlierPrices(db: Prisma.TransactionClient, itemId: string): Promise<PriceEntry[]> {
  const [check, approved] = await Promise.all([
    db.qualityCheck.findFirst({ where: { version: { contentItemId: itemId } }, orderBy: [{ version: { version: "desc" } }, { createdAt: "desc" }], select: { results: true } }),
    db.approvalDecision.findFirst({ where: { contentItemId: itemId, verdict: "APPROVED" }, orderBy: { createdAt: "desc" }, select: { productOverride: true } }),
  ]);
  const kept = ProductOverride.safeParse(approved?.productOverride);
  return uniquePrices([...snapshotOf(check?.results), ...snapshotOf(kept.success ? kept.data.said : null)]);
}

/** A check's blockers by name and note. */
const blockersOf = (results: unknown) =>
  (Array.isArray(results) ? results : []).flatMap((r: { check?: unknown; status?: unknown; note?: unknown } | null) => (r?.status === "blocker" && typeof r.check === "string" ? [{ check: r.check, note: typeof r.note === "string" ? r.note : "" }] : []));

/**
 * What the channel itself would refuse in a draft's text (CHANNEL_SPEC), as its quality check words it: nobody can
 * approve past it, whoever wrote the draft, and scheduling refuses it again. Pictures are checked apart: too many at the
 * approval, too few or a wrong type when scheduling, where they can still be added. Facebook has no limit of ours.
 * `approved`: its approval holds (scheduling), see hashtagsOver.
 */
function textRefusal(channel: ContentChannel, body: Body & { youtube?: YouTubeSettings }, itemTitle: string, approved = false): PublishingError | null {
  if (channel === "YOUTUBE_VIDEO") {
    const problem = body.youtube ? youtubeProblem({ ...body.youtube, description: postText(body) }) : REFUSE.youtubeNoSettings;
    return problem ? new PublishingError(problem, 400, "post.invalid") : null;
  }
  if (!(body.caption ?? "").trim()) return new PublishingError(REFUSE.captionEmpty, 400, "post.invalid");
  const limit = TEXT_LIMIT[channel];
  if (limit && postedLength(channel, postText(body)) > limit) return new PublishingError(REFUSE.textOver(limit), 400, "text.tooLong");
  const tags = hashtagsOver(channel, body, approved);
  if (tags) return new PublishingError(REFUSE.hashtagsOver(tags), 400, "text.tooLong");
  const { fields } = CHANNEL_SPEC[channel];
  if (fields.pinTitle && pinTitleOf(body, itemTitle).length > fields.pinTitle) return new PublishingError(REFUSE.pinTitleOver(fields.pinTitle), 400, "text.tooLong");
  if (fields.altText && (body.altText ?? "").length > fields.altText) return new PublishingError(REFUSE.altTextOver(fields.altText), 400, "text.tooLong");
  return null;
}
/**
 * The platform's own hashtag limit when the draft is over it (Instagram's; elsewhere the limit is advice), else null.
 * The hashtags typed into the caption count too (countedHashtags), but only until it is approved: a draft approved
 * before they did is still scheduled and goes out, held to its list alone, entry by
 * entry as it was approved.
 */
export const hashtagsOver = (channel: ContentChannel, body: { caption?: string; hashtags?: unknown }, approved = false) => {
  const { max, over } = CHANNEL_SPEC[channel].hashtags;
  const list = Array.isArray(body.hashtags) ? body.hashtags.map(String) : [];
  return over === "blocker" && (approved ? list.length : countedHashtags(channel, { caption: body.caption, hashtags: list })) > max ? max : null;
};

// Callers queue on the per-post lock; allow for a slow database link before giving up.
export const TX = { maxWait: 10_000, timeout: 20_000 };
/** Per-row lock for the transaction: posts (people and agents alike) and tasks. */
export const lockRow = (tx: Prisma.TransactionClient, kind: "content" | "task", id: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${kind}:${id}`}))`;
/**
 * lockRow for many ids in ONE round trip, taken in the order given (callers pass ids sorted the way the other
 * multi-row lockers do, so two of them can't deadlock). WITH ORDINALITY + OFFSET 0 keep that order in the plan.
 */
export const lockRows = (tx: Prisma.TransactionClient, kind: "content" | "task", ids: string[]) =>
  tx.$queryRaw`SELECT count(pg_advisory_xact_lock(hashtext(${kind} || ':' || u.id))) FROM (SELECT id FROM unnest(${ids}::text[]) WITH ORDINALITY AS u(id, n) ORDER BY n OFFSET 0) u`;
/** Per-post lock shared by people (edit, approve, publish) and agents (Creator, Quality). */
export const lock = (tx: Prisma.TransactionClient, itemId: string) => lockRow(tx, "content", itemId);

const CHOOSE_CLIP = "Choose a video uploaded and checked for this brand";
/** `videoKey`: a non-Studio reel's video, a VERIFIED clip upload of this brand (clipProblem). */
export type DraftInput = { hook: string; caption: string; hashtags: string[]; slides: string[]; script: string[]; pinTitle: string; altText: string; photoKeys?: string[]; pinLink?: string; videoKey?: string; youtube?: Partial<YouTubeSettings>; productIds?: string[] };
/** The most products a person may link to one post when they change its products (owner, 2026-12-03). A list kept as it was isn't capped. */
export const MAX_EDIT_PRODUCTS = 10;

/**
 * A new post's products: the ones its pictures name, then the one the person chose with it (New post under the calendar's
 * product filter), checked and stored as an added product is (productChange). `chosen` goes in the
 * brief, so a copy with other pictures keeps it (addChannel).
 */
export async function withChosen(scope: { workspaceId: string; brandId: string }, named: string[], productId?: string): Promise<{ productIds: string[]; chosen: { chosenProduct?: string } }> {
  if (!productId) return { productIds: named, chosen: {} };
  const [id] = await productChange(prisma, scope, [], [productId]);
  const productIds = [...new Set([...named, id!])];
  if (productIds.length > MAX_EDIT_PRODUCTS) throw new PublishingError(`A post links at most ${MAX_EDIT_PRODUCTS} products, and its pictures already name that many. Take the calendar filter's product off, or use fewer pictures.`, 400, "product.tooMany");
  return { productIds, chosen: { chosenProduct: id } };
}

/**
 * A YouTube post's settings after an edit: title, privacy, made for kids and tags as sent, over the version's; the
 * Short flag stays what the video made it (youtube/posts.ts), and the video itself isn't in the editor at all.
 */
export function mergeYouTube(previous: unknown, sent: Partial<YouTubeSettings> | undefined): YouTubeSettings {
  const prev = (previous ?? {}) as Partial<YouTubeSettings>;
  return {
    title: (sent?.title ?? prev.title ?? "").trim(),
    privacy: (sent?.privacy ?? prev.privacy ?? "private") as YouTubePrivacy,
    madeForKids: (sent?.madeForKids ?? prev.madeForKids) as boolean,
    short: prev.short ?? false,
    tags: [...new Set((sent?.tags ?? prev.tags ?? []).map((t) => t.trim()))],
  };
}

export const APP_GOALS = { newArrival: "awareness", productFeature: "saves", specialOffer: "sales" } as const;
/** postAiAllowed's count, for a caller that gives a hit back. */
export const postAiKey = (workspaceId: string) => `post-ai:${workspaceId}`;
/**
 * Writing and checking posts from the app is free (event runs), so cap it per workspace per day.
 * ponytail: one flat cap shared by create, edit and re-generate; per-plan allowances come with billing.
 */
export async function postAiAllowed(workspaceId: string) {
  return (await hitRateLimit(postAiKey(workspaceId), 60, 86_400_000)).allowed;
}

/** `scheduledFor`: the day and time it is planned for (the calendar's empty day); omitted, it is unscheduled. */
export type NewPost = { channel: "INSTAGRAM_POST" | "INSTAGRAM_CAROUSEL"; goal: keyof typeof APP_GOALS; product: { title: string; photoKey: string }; direction?: string; /** withChosen. */ productId?: string; requestId?: string; scheduledFor?: Date };

/**
 * The post or story already made for this request id in this brand, if it still exists. Posts and stories share one
 * request-id space per brand; `channel` narrows it (a story lookup never finds a post's id, and the other way round).
 * ponytail: brief->requestId is a JSON-path match with no index, so it scans the brand's posts of that channel; fine
 * per brand. Store requestId in a column with a (brandId, requestId) unique index if a brand gets tens of thousands.
 */
export async function itemForRequest(scope: { workspaceId: string; brandId: string }, requestId: string, opts: { channel?: ContentChannel | ContentChannel[] } = {}, db: Prisma.TransactionClient | typeof prisma = prisma) {
  const { channel } = opts;
  return db.contentItem.findFirst({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, ...(channel ? { channel: Array.isArray(channel) ? { in: channel } : channel } : {}), brief: { path: ["requestId"], equals: requestId } },
    select: { id: true },
  });
}

/** One lock per (brand, request id) for new posts and stories alike, so two requests with one id at once make one item. */
export const requestLockKey = (scope: { workspaceId: string; brandId: string }, requestId: string) => `content-request:${scope.workspaceId}:${scope.brandId}:${requestId}`;

/** The request id of a group's copy for a tick: the tick, not the post type, as Instagram's type follows the picture count. */
export const alsoKey = (group: string, tick: PostTick) => `${ALSO}${group}:${tick}`;
/**
 * The posts made together (shared postGroup): those that store the group, the first post when the group is its id, and
 * copies made before groups were stored (`also:<id>`), of the group or of `itemId` itself.
 * ponytail: brief JSON paths with no index, so it scans the brand's posts, as itemForRequest does; fine at today's
 * sizes. A column with a (brandId, group) index if a brand gets tens of thousands.
 */
export const groupWhere = (scope: { workspaceId: string; brandId: string }, group: string, itemId = group) => ({
  workspaceId: scope.workspaceId, brandId: scope.brandId,
  OR: [{ id: group }, { brief: { path: ["group"], equals: group } }, ...[...new Set([group, itemId])].map((id) => ({ brief: { path: ["requestId"], equals: ALSO + id } }))],
}) satisfies Prisma.ContentItemWhereInput;
/** The group's post on a tick, whatever its type now (a post changed to a carousel or a Reel is still Instagram's). */
export const onTick = (db: Prisma.TransactionClient | typeof prisma, where: Prisma.ContentItemWhereInput, tick: PostTick) =>
  db.contentItem.findFirst({ where: { ...where, channel: { in: [...PLATFORM_CHANNELS[tick]] } }, orderBy: { createdAt: "asc" }, select: { id: true } });

/**
 * A post the person asks for in the app (P06): its brief is what they chose, so it skips the Brief writer;
 * the caller starts the Creator on it. Unscheduled until they pick a slot (P05), unless it comes with `scheduledFor`
 * (New post from a calendar day), which, like a scheduled publish's time, must not be in the past.
 * With a requestId (the web sends one), a repeat gets the same post back (`repeated`) and the caller starts no second run.
 * A post deleted since is gone: its requestId then makes a new one. Without a requestId nothing is looked up (the app's old behaviour).
 */
export async function createPost(input: { workspaceId: string; brandId: string; userId: string } & NewPost): Promise<{ item: { id: string }; repeated: boolean }> {
  if (!ownMediaKey(input, input.product.photoKey)) throw new PublishingError("Unknown image", 400);
  if (input.scheduledFor && input.scheduledFor.getTime() < Date.now() - 60_000) throw new PublishingError("Pick a time in the future", 400);
  const direction = input.direction?.trim() || null;
  const named = await productIdsForPhotos(input.workspaceId, input.brandId, [input.product.photoKey]);
  const { productIds, chosen } = await withChosen(input, named, input.productId);
  // What the goal is about (post-brief.ts): the photo's product, or the one chosen with an upload. A library photo of a
  // product the catalogue doesn't have isn't of the chosen one.
  const upload = !named.length && !!input.productId && !(await productPhotos(input.workspaceId, input.brandId)).some((p) => p.key === input.product.photoKey && p.url);
  const pickedProducts = upload ? productIds : named;
  // A special offer links the live offer covering the photo's product, so the Creator gets its facts.
  const campaignId = input.goal === "specialOffer" ? await liveOfferFor(input, productIds) : null;
  // Every product the post is linked to, the photo's first: it is written about all of them.
  const products = productIds.length > 1 ? (await linkedProducts(prisma, input, productIds)).map((l) => l.name) : [input.product.title];
  return prisma.$transaction(async (tx) => {
    if (input.requestId) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${requestLockKey(input, input.requestId)}))`;
      const existing = await itemForRequest(input, input.requestId, { channel: [...NEW_POST_CHANNELS] }, tx);
      if (existing) return { item: existing, repeated: true };
    }
    const item = await tx.contentItem.create({
      data: {
        workspaceId: input.workspaceId, brandId: input.brandId, title: input.product.title, channel: input.channel, status: "BRIEF_READY", productIds, campaignId, ownerId: input.userId,
        ...(input.scheduledFor ? { scheduledFor: input.scheduledFor } : {}),
        brief: { goal: APP_GOALS[input.goal], products, keyMessage: direction ?? "", angle: input.goal, photoKeys: [input.product.photoKey], pickedProducts, ...chosen, ...(input.requestId ? { requestId: input.requestId } : {}) },
      },
    });
    await tx.auditEvent.create({
      data: { workspaceId: input.workspaceId, brandId: input.brandId, actorUserId: input.userId, action: "content.create", entityType: "ContentItem", entityId: item.id, metadata: { channel: input.channel, goal: input.goal, ...(input.requestId ? { requestId: input.requestId } : {}) } },
    });
    // The date it was created with starts its date history (no notice: nobody has approved it yet).
    if (input.scheduledFor) await recordDateChange(tx, { workspaceId: input.workspaceId, brandId: input.brandId, userId: input.userId, item, from: null, to: input.scheduledFor, source: "create" });
    return { item, repeated: false };
  }, TX);
}

/**
 * A post the person writes in New post (Facebook, Instagram, Pinterest, Threads, LinkedIn, X, or a reel);
 * `text` is its caption (a pin's description). `videoKey`: the reel's checked clip (clipProblem), absent when the person
 * adds it later (decide and scheduling refuse a reel without one); ignored on any other channel, as `alsoFacebook` is:
 * the person means the Instagram reel for Facebook too, which addChannel makes.
 */
export type WrittenPost = { channel: WrittenPostChannel | typeof REEL_POST_CHANNEL | "FACEBOOK_REEL"; text: string; pinTitle?: string; pinLink?: string; videoKey?: string; alsoFacebook?: true; photoKeys: string[]; /** A copy keeps its first post's (addChannel); left out: the text's own title, the pictures' products, the offer the text states. */ title?: string; campaignId?: string | null; productIds?: string[]; /** withChosen. */ productId?: string; /** A copy's, from its first post's brief (addChannel): already in productIds, so not checked again. */ chosenProduct?: string; /** A copy's: the goal chosen with its first post (goalBrief). */ goal?: Record<string, unknown>; altText?: string; /** The posts made together (shared postGroup); one post per platform in it. */ group?: string; /** A pin's planned board, saved with it; left out, it is chosen when scheduling (setPlannedBoard changes it). */ board?: { id: string; name: string }; requestId?: string; scheduledFor?: Date };

/**
 * A written post: the item and its first version (by the person) in one transaction, waiting for approval at once:
 * the quality check is optional for what a person writes (draft-author.ts). It never sits at BRIEF_READY, so the Creator
 * never writes over it; like any person's draft, the Creator rewrites it only when an approver asks for changes (a reel
 * never: it is marked HAND_REEL, so the person edits it). requestId and scheduledFor as createPost.
 */
export async function createWrittenPost(input: { workspaceId: string; brandId: string; userId: string } & WrittenPost): Promise<{ item: { id: string }; version: number; repeated: boolean }> {
  const pin = input.channel === "PINTEREST_PIN";
  const reel = isReelChannel(input.channel);
  if (offByItself(input.workspaceId, input.channel)) throw new PublishingError(`${ownSwitchName(input.channel)} can't be made here: they are switched off ${offWhere("META", input.channel)}.`, 400, "channel.off");
  const problem = input.channel === REEL_POST_CHANNEL || input.channel === "FACEBOOK_REEL" ? reelPostProblem({ text: input.text }, input.channel) : writtenPostProblem(input.channel, { text: input.text, pinTitle: input.pinTitle, pinLink: input.pinLink, photos: new Set(input.photoKeys).size });
  if (problem) throw new PublishingError(problem, 400, "post.invalid");
  if (input.scheduledFor && input.scheduledFor.getTime() < Date.now() - 60_000) throw new PublishingError("Pick a time in the future", 400);
  if (input.channel.startsWith("INSTAGRAM") && input.photoKeys.some((k) => !/\.jpe?g$/i.test(k))) throw new PublishingError("Instagram only accepts JPEG photos. Upload a .jpg instead.", 400);
  const body = cleanDraft(input, {
    hook: "", caption: input.text, hashtags: [], slides: [], script: [], pinTitle: pin ? (input.pinTitle ?? "") : "", altText: input.altText ?? "",
    photoKeys: input.photoKeys, ...(pin && input.pinLink?.trim() ? { pinLink: input.pinLink } : {}), ...(reel ? { videoKey: input.videoKey } : {}),
  });
  // Every picture's product, so each one is checked before it goes out. A picture has one at most, so ten pictures stay
  // within MAX_EDIT_PRODUCTS.
  const { productIds, chosen } = await withChosen(input, input.productIds ?? (await productIdsForPhotos(input.workspaceId, input.brandId, body.photoKeys ?? [])), input.productId);
  // What the text says about prices and an offer is kept with the version (saidOn); an offer whose discount it states is linked.
  const at = new Date(Math.max(Date.now(), input.scheduledFor?.getTime() ?? 0));
  const campaignId = input.campaignId ?? (await offerStated(input, draftText(body), productIds, at));
  const said = await saidOn(prisma, input, { channel: input.channel, campaignId, scheduledFor: input.scheduledFor ?? null, body: { ...body, productIds } });
  // The calendar's name for it: the pin's title, else the text's first line.
  const firstLine = body.caption.split("\n")[0]!.trim();
  const title = input.title ?? (pin ? body.pinTitle : firstLine.length > 80 ? `${firstLine.slice(0, 79).trimEnd()}…` : firstLine);
  const made = await prisma.$transaction(async (tx) => {
    if (input.requestId) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${requestLockKey(input, input.requestId)}))`;
      const existing = await itemForRequest(input, input.requestId, { channel: [...NEW_POST_CHANNELS] }, tx);
      if (existing) return { item: existing, version: 0, repeated: true };
    }
    const tick = input.group ? tickOfChannel(input.channel) : null;
    if (input.group && tick) {
      // Its own lock: two requests with different ids (two tabs, New post beside Add channel) still make one post per tick.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${requestLockKey(input, alsoKey(input.group, tick))}))`;
      const taken = await onTick(tx, groupWhere(input, input.group), tick);
      if (taken) throw new PublishingError("This post is already on that channel. Open that one to change it.", 409, "group.channelTaken", { id: taken.id });
    }
    const clip = reel && body.videoKey !== undefined ? await clipProblem(tx, input, body.videoKey, input.channel) : null;
    if (clip) throw clip;
    const item = await tx.contentItem.create({
      data: {
        workspaceId: input.workspaceId, brandId: input.brandId, title, channel: input.channel, status: "AWAITING_APPROVAL", productIds, campaignId, ownerId: input.userId,
        ...(input.scheduledFor ? { scheduledFor: input.scheduledFor } : {}),
        ...(pin && input.board ? { plannedBoardId: input.board.id, plannedBoardName: input.board.name } : {}),
        brief: { written: true, ...input.goal, ...(input.chosenProduct ? { chosenProduct: input.chosenProduct } : {}), ...chosen, ...(input.group ? { group: input.group } : {}), ...(reel ? HAND_REEL : {}), ...(input.channel === REEL_POST_CHANNEL && input.alsoFacebook ? { alsoFacebook: true } : {}), ...(input.requestId ? { requestId: input.requestId } : {}) },
      },
    });
    await tx.contentVersion.create({ data: { contentItemId: item.id, version: 1, body: { ...body, productIds, said } as Prisma.InputJsonValue, createdBy: input.userId } });
    await tx.auditEvent.create({
      data: { workspaceId: input.workspaceId, brandId: input.brandId, actorUserId: input.userId, action: "content.create", entityType: "ContentItem", entityId: item.id, metadata: { channel: input.channel, written: true, ...(input.requestId ? { requestId: input.requestId } : {}) } },
    });
    // The date it was created with starts its date history (no notice: nobody has approved it yet).
    if (input.scheduledFor) await recordDateChange(tx, { workspaceId: input.workspaceId, brandId: input.brandId, userId: input.userId, item, from: null, to: input.scheduledFor, source: "create" });
    return { item, version: 1, repeated: false };
  }, TX);
  await tellWaiting(input, { id: made.item.id });
  return made;
}

/** What a copy gets of its own (addChannel); what is left out comes from the first post. `pinTitle`, `pinLink`, `board`: Pinterest's; only the title is needed, as for a pin made alone. */
export type ChannelCopy = { tick?: PostTick; text?: string; photoKeys?: string[]; pinTitle?: string; pinLink?: string; board?: { id: string; name: string } };

/**
 * Puts a post on another channel too (`tick`; left out, as older apps do, the other of Instagram and Facebook): a new
 * post there from its saved draft, or from the text and pictures given, approved and edited apart, with a date still to
 * come. Not before its check and not once turned down, or the copy, a person's post, would skip both. `version`: the
 * draft the person was shown.
 * An Instagram Reel (not a Studio one) gets its own Facebook Reel with the tick facebook, where those are on, with the
 * same clip when Facebook takes it; else without one, and `needsClip` says why. Without a tick it is only marked as
 * meant for Facebook too (`off` unmarks it), as older apps do; its Facebook Reel takes the mark off.
 * A copy names no account, so auto-publish leaves a LinkedIn one to a person (autoPublishNeedsAccount).
 *
 * One post per tick in a group (postGroup), from whichever of its posts this is asked:
 * - pressed twice, in two tabs, or tried again after a partial save: the one already made comes back (`repeated`),
 *   unchanged, so a text edited since is not in it and the person edits that post;
 * - the first post deleted: the copies keep the group, so they still find each other, and its channel can be added again;
 * - a copy deleted: adding its channel makes a new one.
 */
export async function addChannel(scope: { workspaceId: string; brandId: string; userId: string }, itemId: string, { version, off, tick, ...own }: { version?: number; off?: boolean } & ChannelCopy = {}): Promise<{ id: string; repeated: boolean; needsClip?: string }> {
  const { item, latest } = await loadItem(scope, itemId);
  if (item.channel === REEL_POST_CHANNEL && !tick) {
    await markForFacebook(item.id, !off);
    return { id: item.id, repeated: false };
  }
  const asReel = item.channel === REEL_POST_CHANNEL && tick === "facebook" && !item.studio && facebookReelsOn(scope.workspaceId);
  const from = asReel || CHANNEL_SPEC[item.channel].media.kind === "pictures" ? tickOfChannel(item.channel) : null;
  if (!tick && from !== "instagram" && from !== "facebook") throw new PublishingError("Only Instagram and Facebook posts can be put on the other one.", 400);
  if (!from) throw new PublishingError("Only a post with text and pictures can be put on other channels.", 400);
  const to = tick ?? (from === "instagram" ? "facebook" : "instagram");
  const group = postGroup(item);
  const made = await onTick(prisma, groupWhere(scope, group, item.id), to);
  if (made) return asReel ? facebookReelMade(scope, item, latest?.body, made.id, true) : { id: made.id, repeated: true };
  if (!latest) throw new PublishingError("This post has no draft yet.", 409);
  if (version !== undefined && latest.version !== version) throw new PublishingError("This post has a newer draft. Reload it.", 409);
  // As the calendar shows it: some drafts people wrote are stored as in review though they wait for approval.
  const status = (await draftStandings(prisma, [item.id])).get(item.id)?.status ?? item.status;
  if (NOT_COPIED.includes(status)) throw new PublishingError("This post isn't ready to copy: it must be waiting for approval or approved.", 409);
  const body = latest.body as { caption?: string; hashtags?: string[]; photoKeys?: string[]; altText?: string; needsConfirmation?: string[] };
  // Only the check shows the writer's claims to confirm, and the copy has none: the approval answers them first.
  if (status === "AWAITING_APPROVAL" && body.needsConfirmation?.length) throw new PublishingError("Approve this post first: it has claims to confirm.", 409);
  // Kept by the copy as well, so one made from it still knows.
  const chosenProduct = (item.brief as { chosenProduct?: string } | null)?.chosenProduct;
  if (asReel) {
    const { videoKey, videoCarried } = latest.body as { videoKey?: string; videoCarried?: boolean };
    // Nor does the copy ask whether a video the Creator carried over still fits (decide): the approval answers that first too.
    if (status === "AWAITING_APPROVAL" && videoCarried) throw new PublishingError("Approve this post first: its video is from an earlier draft.", 409);
    const fits = videoKey !== undefined && !(await clipProblem(prisma, scope, videoKey, "FACEBOOK_REEL"));
    const reel = await copyTo(group, to, {
      ...scope, channel: "FACEBOOK_REEL", group, text: own.text ?? postText(body), photoKeys: [], productIds: item.productIds, chosenProduct, campaignId: item.campaignId, title: item.title,
      ...(fits ? { videoKey } : {}), ...laterDate(item),
    });
    return facebookReelMade(scope, item, latest.body, reel.id, reel.repeated);
  }
  const photoKeys = own.photoKeys ?? body.photoKeys ?? [];
  const channel = channelForTick(to, new Set(photoKeys).size);
  // Other pictures bring their own products, and those only the left-out pictures name go. One no picture names (an
  // agent's post, one linked by hand) stays, so its stock and price are still checked; so does the one chosen with the post.
  const firstKeys = body.photoKeys ?? [];
  let productIds = item.productIds;
  if (photoKeys.join() !== firstKeys.join()) {
    const [named, before] = await Promise.all([photoKeys, firstKeys].map((keys) => productIdsForPhotos(scope.workspaceId, scope.brandId, keys)));
    productIds = [...new Set([...named!, ...item.productIds.filter((id) => id === chosenProduct || !before!.includes(id))])];
  }
  return copyTo(group, to, {
    ...scope, channel, group, text: own.text ?? postText(body), photoKeys, productIds, chosenProduct, goal: goalBrief(item.brief),
    // Whatever its words, as an edit keeps it: when the offer ends, both stop (owner, 2026-12-18).
    campaignId: item.campaignId,
    // A pin is named by its own title; alt text describes the first picture, so it goes with that one only.
    ...(channel === "PINTEREST_PIN" ? { pinTitle: own.pinTitle, pinLink: own.pinLink, board: own.board } : { title: item.title }),
    ...(photoKeys[0] === firstKeys[0] ? { altText: body.altText } : {}),
    ...laterDate(item),
  });
}
/** Not ready to be copied to another channel (addChannel, copyStoryToFacebook). */
export const NOT_COPIED: string[] = ["PLANNED", "BRIEF_READY", "DRAFT_REVIEW", "BLOCKED", "REJECTED", "CANCELLED"];
export const laterDate = (item: { scheduledFor: Date | null }) => (item.scheduledFor && item.scheduledFor.getTime() > Date.now() ? { scheduledFor: item.scheduledFor } : {});
/** Makes a group's post on `tick`, or gives the one another request put there since addChannel looked, as for any repeat. */
async function copyTo(group: string, tick: PostTick, post: Parameters<typeof createWrittenPost>[0]): Promise<{ id: string; repeated: boolean }> {
  try {
    const { item, repeated } = await createWrittenPost({ ...post, requestId: alsoKey(group, tick) });
    return { id: item.id, repeated };
  } catch (e) {
    if (e instanceof PublishingError && e.code === "group.channelTaken") return { id: String(e.data!.id), repeated: true };
    throw e;
  }
}
/** An Instagram reel's mark as meant for Facebook too, on or off, whatever its brief holds. */
const markForFacebook = (itemId: string, on: boolean) =>
  prisma.$executeRaw`UPDATE "ContentItem" SET "updatedAt" = now(), brief = (CASE WHEN jsonb_typeof(brief) = 'object' THEN brief ELSE '{}'::jsonb END - 'alsoFacebook') || ${on ? '{"alsoFacebook":true}' : "{}"}::jsonb WHERE id = ${itemId}`;
/**
 * addChannel's answer for an Instagram reel's Facebook post, made now or there already: the mark comes off either way (a
 * server that stopped between the two leaves it for the next try), and a Facebook Reel without a video says why:
 * the Instagram clip doesn't fit, or there is none.
 */
async function facebookReelMade(scope: { workspaceId: string; brandId: string }, instagram: { id: string; brief: unknown }, body: unknown, id: string, repeated: boolean) {
  if ((instagram.brief as { alsoFacebook?: unknown } | null)?.alsoFacebook) await markForFacebook(instagram.id, false);
  const made = await prisma.contentItem.findFirst({ where: { id, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { channel: true, versions: { orderBy: { version: "desc" }, take: 1, select: { body: true } } } });
  if (made?.channel !== "FACEBOOK_REEL" || (made.versions[0]?.body as { videoKey?: unknown } | undefined)?.videoKey) return { id, repeated };
  const key = (body as { videoKey?: unknown } | null | undefined)?.videoKey;
  return { id, repeated, needsClip: (key ? (await clipProblem(prisma, scope, key, "FACEBOOK_REEL"))?.message : undefined) ?? REFUSE.reelNoVideo };
}

/** The other posts made together with this one, for "Also on" and the channels still to add; any date or none. */
async function alsoOn(scope: { workspaceId: string; brandId: string }, item: { id: string; brief: unknown }) {
  const rows = await prisma.contentItem.findMany({ where: { ...groupWhere(scope, postGroup(item), item.id), id: { not: item.id }, status: { not: "CANCELLED" } }, orderBy: { createdAt: "asc" }, select: { id: true, channel: true, status: true, scheduledFor: true } });
  const standings = await draftStandings(prisma, rows.map((r) => r.id));
  return rows.map((r) => ({ ...r, status: standings.get(r.id)?.status ?? r.status }));
}

/**
 * The people a post can be given to: everyone with brand.read on the brand (workspace roles and project grants), once each.
 * Names only, never emails: the list is open to anyone who can create posts. `reveal` (the caller holds
 * project.members.manage): nameless people by their email's local part; else "A team member", "A team member (2)", …
 * so the picker can tell them apart. Client reviewers review the work, they don't own it: their grants are left out.
 * `key` (default brand.read): the permission a person must hold on the brand, e.g. tasks.read for task names (one more
 * read of the workspace roles holding it). `includeClients`: keep client-reviewer grants that hold `key`.
 * ponytail: reads every member of the workspace; fine for small teams.
 */
export async function brandOwners(
  scope: { workspaceId: string; brandId: string },
  { reveal = false, key = "brand.read", includeClients = false }: { reveal?: boolean; key?: PermissionKey; includeClients?: boolean } = {},
) {
  const [{ viaWorkspace, people }, roles] = await Promise.all([
    listProjectPeople(scope.workspaceId, scope.brandId),
    // listProjectPeople's workspace list is already the brand.read holders; another key, or telling clients apart, needs the roles.
    key === "brand.read" && !includeClients
      ? null
      : prisma.workspaceMember.findMany({ where: { workspaceId: scope.workspaceId }, select: { userId: true, roleRef: { select: { isSystem: true, slug: true, permissions: true } } } }),
  ]);
  const roleOf = new Map((roles ?? []).map((r) => [r.userId, r.roleRef ? rolePermissions(r.roleRef) : []]));
  const viaRole = key === "brand.read" ? null : new Set([...roleOf].filter(([, perms]) => perms.includes(key)).map(([userId]) => userId));
  // With includeClients, each person says whether they are a client here (isClientMember).
  const clients = new Set(includeClients ? people.filter((g) => isClientMember(g.client, roleOf.get(g.userId) ?? [])).map((g) => g.userId) : []);
  const byId = new Map<string, { id: string; name: string; named: boolean }>();
  // Project roles are free-form: a grant counts only when its role holds `key`. Disabled and deleted people never do.
  const reach = [
    ...viaWorkspace.filter((p) => !viaRole || viaRole.has(p.userId)),
    ...people.filter((g) => g.role.permissions.includes(key) && (includeClients || !g.client)),
  ].filter((p) => p.active);
  for (const p of reach) {
    const named = !!p.name?.trim();
    const seen = byId.get(p.userId);
    // The same person on both lists: keep a real name over the fallback.
    if (!seen || (!seen.named && named)) byId.set(p.userId, { id: p.userId, name: personName(p, { reveal }), named });
  }
  let nameless = 0;
  return [...byId.values()].map(({ id, name, named }): { id: string; name: string; client?: boolean } => {
    const client = includeClients ? { client: clients.has(id) } : {};
    if (named || reveal) return { id, name, ...client };
    nameless++;
    return { id, name: nameless === 1 ? TEAM_MEMBER : `${TEAM_MEMBER} (${nameless})`, ...client };
  });
}

/** Give a post to someone with access to the brand, or to nobody (null). An unknown user and one without access get the same 400. */
export async function setOwner(scope: { workspaceId: string; brandId: string; userId: string }, itemId: string, userId: string | null) {
  // ponytail: checked outside the transaction, so removing the member in the same instant can still let one assignment through; a lock on membership if that matters.
  // brand.read through the workspace role or a project grant that is not the client-reviewer role, and the person is active.
  if (userId && !(await brandMemberPerms(prisma, scope, userId, "brand.read"))) {
    throw new PublishingError("Pick someone who works on this brand.", 400, "owner.invalid");
  }
  await prisma.$transaction(async (tx) => {
    await lock(tx, itemId);
    const item = await tx.contentItem.findFirst({ where: { id: itemId, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { id: true, ownerId: true } });
    if (!item) throw new PublishingError("Post not found", 404);
    if (item.ownerId === userId) return;
    await tx.contentItem.update({ where: { id: item.id }, data: { ownerId: userId } });
    await tx.auditEvent.create({
      data: { workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action: "content.owner", entityType: "ContentItem", entityId: item.id, metadata: { from: item.ownerId, to: userId } },
    });
  }, TX);
}

/**
 * Change a post's name (its title in the app), at any status: no new version, no other status, no agent; an approval
 * holds. Refused where the name itself goes out (renameRefusal). `from`: the name the person saw (compare-and-set); a
 * retry of a change that was saved is no change.
 */
export async function renamePost(scope: { workspaceId: string; brandId: string; userId: string }, itemId: string, from: string, to: string) {
  const title = cleanMessage(to).replace(/\s+/g, " ");
  return prisma.$transaction(async (tx) => {
    await lock(tx, itemId);
    const { item, latest } = await loadItem(scope, itemId, tx);
    // Untouched, before the checks: a name from before them, or a longer one an agent gave, isn't refused.
    if (item.title === to || item.title === title) return item.title;
    if (!title) throw new PublishingError("Give the post a name.", 400, "name.invalid");
    if (title.length > POST_NAME_MAX) throw new PublishingError(`The name takes ${POST_NAME_MAX} characters at most.`, 400, "name.invalid");
    if (item.title !== from) throw new PublishingError(`The name was changed to “${item.title}” meanwhile. Save again to replace it.`, 409, "name.stale", { name: item.title });
    const refusal = renameRefusal(item, latest?.body);
    if (refusal) throw new PublishingError(refusal, 409, "name.public");
    await tx.contentItem.update({ where: { id: item.id }, data: { title } });
    await tx.auditEvent.create({
      data: { workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action: "content.rename", entityType: "ContentItem", entityId: item.id, metadata: { from: item.title, to: title } },
    });
    return title;
  }, TX);
}

/** The titles posts were planned with, by id: what the first rename of each replaced (its audit row), else the one it has. */
export async function plannedTitles(tx: Prisma.TransactionClient, posts: readonly { id: string; title: string }[]): Promise<Map<string, string>> {
  const renames = await tx.auditEvent.findMany({ where: { entityType: "ContentItem", entityId: { in: posts.map((p) => p.id) }, action: "content.rename" }, orderBy: { createdAt: "desc" }, select: { entityId: true, metadata: true } });
  return new Map([...posts.map((p) => [p.id, p.title] as const), ...renames.map((r) => [r.entityId, (r.metadata as { from: string }).from] as const)]);
}

/**
 * Plan (or clear, null) the board a Pinterest Pin goes to, ahead of scheduling. Anyone who can edit the post can; the
 * board comes from the boards the post view lists (GET content/[id]). Its name is stored as given, so cards never call
 * Pinterest: the server can't check it without a Pinterest call, and a stale or wrong name only labels the card (the
 * board actually used is the one chosen when scheduling, which moves the plan to it).
 */
export async function setPlannedBoard(scope: { workspaceId: string; brandId: string; userId: string }, itemId: string, board: { id: string; name: string } | null) {
  await prisma.$transaction(async (tx) => {
    await lock(tx, itemId);
    const item = await tx.contentItem.findFirst({ where: { id: itemId, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { id: true, channel: true, status: true, plannedBoardId: true, plannedBoardName: true } });
    if (!item) throw new PublishingError("Post not found", 404);
    if (item.channel !== "PINTEREST_PIN") throw new PublishingError("Only a Pinterest Pin has a board", 400, "board.notPin");
    if (!EDITABLE.includes(item.status)) throw new PublishingError(item.status === "SCHEDULED" ? "Cancel the schedule first to change the board." : "This post can't be changed any more.", 409);
    if (item.plannedBoardId === (board?.id ?? null) && item.plannedBoardName === (board?.name ?? null)) return;
    await tx.contentItem.update({ where: { id: item.id }, data: { plannedBoardId: board?.id ?? null, plannedBoardName: board?.name ?? null } });
    await tx.auditEvent.create({
      data: { workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action: "content.board", entityType: "ContentItem", entityId: item.id, metadata: { from: item.plannedBoardId, to: board?.id ?? null } },
    });
  }, TX);
}

/** X's "Made with AI" label on a draft's pictures: as a person set it, else on when one comes from the photoshoot (shoot.ts names them). */
const madeWithAiOf = (item: { madeWithAi: boolean | null }, pictures: readonly string[]) => item.madeWithAi ?? pictures.some((k) => /\/shoot-[^/]*$/.test(k));

/** The label changed since the person was shown it (`shown`; not sent: nothing to compare). Called under the post's lock. X posts only. */
function assertLabelShown(item: { channel: string; madeWithAi: boolean | null }, body: unknown, shown: boolean | undefined) {
  if (shown === undefined || item.channel !== "X_POST") return;
  const pictures = approvedMedia(item.channel, body);
  if (shown !== (pictures.length > 0 && madeWithAiOf(item, pictures))) throw new PublishingError("The \"Made with AI\" label was changed meanwhile. Check it and try again.", 409, "x.labelChanged");
}

/** Who may set the label: whoever approves or publishes, and once the post is approved only who approves (owner, 2026-12-18). */
const mayLabel = (perms: ReadonlySet<string>, status: string) => perms.has("content.approve") || (status !== "APPROVED" && perms.has("publish.execute"));

/**
 * Sets an X post's "Made with AI" label (null: the default), by mayLabel's people, until it is booked: the booking
 * keeps the value it goes out with. It isn't part of the draft, so an approval holds.
 */
export async function setMadeWithAi(scope: { workspaceId: string; brandId: string; userId: string; perms: ReadonlySet<string> }, itemId: string, value: boolean | null) {
  await prisma.$transaction(async (tx) => {
    await lock(tx, itemId);
    const item = await tx.contentItem.findFirst({ where: { id: itemId, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { id: true, channel: true, status: true, madeWithAi: true } });
    if (!item) throw new PublishingError("Post not found", 404);
    if (item.channel !== "X_POST") throw new PublishingError("Only an X post has this label", 400, "madeWithAi.notX");
    if (!mayLabel(scope.perms, item.status)) throw new PublishingError(scope.perms.has("publish.execute") ? "This post is approved. Only someone who approves posts can change this now." : "Only people who approve or publish posts can change this.", 403, "madeWithAi.forbidden");
    if (!EDITABLE.includes(item.status)) throw new PublishingError(item.status === "SCHEDULED" ? "Cancel the schedule first to change this." : "This post can't be changed any more.", 409, "madeWithAi.booked");
    if (item.madeWithAi === value) return;
    await tx.contentItem.update({ where: { id: item.id }, data: { madeWithAi: value } });
    await tx.auditEvent.create({
      data: { workspaceId: scope.workspaceId, brandId: scope.brandId, actorUserId: scope.userId, action: "content.madeWithAi", entityType: "ContentItem", entityId: item.id, metadata: { from: item.madeWithAi, to: value } },
    });
  }, TX);
}

/** A picture this brand owns: one of its uploads (uuid.jpg|png) or Research's product photos, never another brand's file. */
export const ownMediaKey = (scope: { workspaceId: string; brandId: string }, key: string) => {
  const prefix = `${scope.workspaceId}/${scope.brandId}/`;
  return key.startsWith(prefix) && /^[A-Za-z0-9][A-Za-z0-9._-]*\.(jpg|png)$/.test(key.slice(prefix.length)) && !key.includes("..");
};
/** ownMediaKey for a video (a reel's render, a verified clip upload): this brand's folder, an .mp4 or .mov name. */
export const ownVideoKey = (scope: { workspaceId: string; brandId: string }, key: string) => {
  const prefix = `${scope.workspaceId}/${scope.brandId}/`;
  return key.startsWith(prefix) && /^[A-Za-z0-9][A-Za-z0-9._-]*\.(mp4|mov)$/.test(key.slice(prefix.length)) && !key.includes("..");
};
/**
 * A non-Studio reel's video (owner's rule, 2026-12-03): this brand's own key, with a VERIFIED reel upload of this
 * brand behind it (kind "reel": checked against Instagram's Reel limits when uploaded, youtube/uploads.ts).
 * Asked when a draft names it, when scheduling and again just before posting. A Studio reel's render has no upload
 * row: its video is the one the reel page made (render.ts), so this isn't asked of it.
 *
 * On a Facebook Reel the clip must also fit Facebook's own rule (facebookReelProblem): a clip can be fine for Instagram
 * and not for it, so approving asks there too. The refusal, or null; `unknown` words the one for a clip that isn't ours.
 */
export async function clipProblem(db: Prisma.TransactionClient, scope: { workspaceId: string; brandId: string }, key: unknown, channel: ContentChannel, unknown: string = CHOOSE_CLIP): Promise<PublishingError | null> {
  const row = typeof key === "string" && ownVideoKey(scope, key)
    ? await db.mediaUpload.findFirst({ where: { key, workspaceId: scope.workspaceId, brandId: scope.brandId, status: "VERIFIED", kind: "reel" }, select: { durationSec: true, width: true, height: true } })
    : null;
  if (!row) return new PublishingError(unknown, 400, "reel.videoUnknown");
  const unfit = channel === "FACEBOOK_REEL" ? facebookReelProblem(row) : null;
  return unfit ? new PublishingError(unfit, 400, "reel.videoUnfit") : null;
}
/** What readiness says about a draft's clip (clipProblem), worded as booking refuses it. */
export async function clipFacts(db: Prisma.TransactionClient, scope: { workspaceId: string; brandId: string }, item: { channel: ContentChannel; studio: boolean }, key: unknown) {
  const refused = isReelChannel(item.channel) && !item.studio && key ? await clipProblem(db, scope, key, item.channel) : null;
  return { videoVerified: refused?.code !== "reel.videoUnknown", videoUnfit: refused?.code === "reel.videoUnfit" ? refused.message : null };
}
// A person can edit until the post is handed to a platform; a scheduled post must be cancelled first (shared with the web).
export const EDITABLE = EDITABLE_STATUSES;

// cleanPinLink lives in shared/ (New post checks a pin link with it too).
export { cleanPinLink };

/**
 * Slide notes as stored, each trimmed. A carousel's notes pair with its pictures by position, so a blank note between
 * others keeps its picture's place (only trailing blanks go); elsewhere blank lines are dropped.
 */
export function cleanSlides(slides: readonly string[], channel?: ContentChannel): string[] {
  const trimmed = slides.map((s) => s.trim());
  if (channel !== "INSTAGRAM_CAROUSEL") return trimmed.filter(Boolean);
  let end = trimmed.length;
  while (end > 0 && !trimmed[end - 1]) end--;
  return trimmed.slice(0, end);
}

/** A person's draft as it is stored: trimmed, hashtags with one #, the pin link checked, only this brand's photos. */
export function cleanDraft(scope: { workspaceId: string; brandId: string }, raw: DraftInput): DraftInput {
  const body: DraftInput = {
    hook: raw.hook.trim(),
    caption: raw.caption.trim(),
    hashtags: [...new Set(raw.hashtags.map((h) => h.trim().replace(/^#*/, "")).filter(Boolean).map((h) => `#${h}`))],
    slides: cleanSlides(raw.slides),
    script: raw.script.map((s) => s.trim()).filter(Boolean),
    pinTitle: raw.pinTitle.trim(),
    altText: raw.altText.trim(),
    ...(raw.pinLink?.trim() ? { pinLink: raw.pinLink.trim() } : {}),
    ...(raw.photoKeys === undefined ? {} : { photoKeys: [...new Set(raw.photoKeys)] }),
    ...(raw.videoKey === undefined ? {} : { videoKey: raw.videoKey.trim() }),
  };
  if (!body.caption) throw new PublishingError("The caption can't be empty", 400);
  if (body.photoKeys?.some((k) => !ownMediaKey(scope, k))) throw new PublishingError("Unknown image", 400);
  if (body.pinLink !== undefined) {
    const href = cleanPinLink(body.pinLink);
    if (!href) throw new PublishingError("The pin's link must be a full https:// address (no password in it, 2000 characters at most).", 400);
    body.pinLink = href;
  }
  return body;
}

/**
 * A person saves a draft: always a new immutable version (any approval of the old one stops
 * holding). Words the person wrote wait for approval at once; an agent's words (only its pictures, alt text, video or
 * products changed) go back to draft review for the Quality check, which the caller starts (`status`). The editor can't approve it themselves when someone else can.
 * `version` is the one they edited (0 when writing the first draft); a newer one means they'd overwrite it.
 * `channel`: the type the post becomes with this version (changeTypes), written with it under the post's lock; left out,
 * or the one it has, is no change. Judged by the new type throughout, and always a new version: packageHash has the
 * channel in it, so no approval of the old type holds.
 */
export async function saveDraft(input: { workspaceId: string; brandId: string; userId: string; itemId: string; version: number; body: DraftInput; channel?: ContentChannel }) {
  const body = cleanDraft(input, input.body);
  const saved = await prisma.$transaction(async (tx) => {
    await lock(tx, input.itemId);
    const { item, latest } = await loadItem(input, input.itemId, tx);
    // A story version is only ever made by createStoryVersion, after its frames are rendered (server/stories/service.ts).
    if (isStory(item.channel)) throw new PublishingError("Stories are saved with editStory", 400, "story.useEditStory");
    const channel = input.channel ?? item.channel;
    const newType = channel !== item.channel;
    if (newType && !changeTypesIn(input.workspaceId, item).includes(channel)) throw new PublishingError(TYPE_NOT_HERE, 400, "type.notHere");
    // Only now is the channel known: a carousel keeps a blank note between others (cleanSlides).
    if (channel === "INSTAGRAM_CAROUSEL") body.slides = cleanSlides(input.body.slides, channel);
    if ((latest?.version ?? 0) !== input.version) throw new PublishingError("Someone saved a newer draft while you were editing. Copy your changes, reload and try again.", 409, "draft.changed");
    if (item.status === "SCHEDULED") throw new PublishingError("This post is scheduled. Cancel it first, then edit.");
    if (!EDITABLE.includes(item.status)) throw new PublishingError("A published post can't be edited");
    // A video named on the draft: the version's own (an app sending the whole body back) carries over; another one is
    // taken only by a non-Studio reel, and only as a verified clip of this brand. Being in the body, a new video makes
    // a new version, which goes through Quality and needs a fresh approval.
    const hadVideo = (latest?.body as { videoKey?: unknown } | undefined)?.videoKey;
    const newVideo = body.videoKey !== undefined && (body.videoKey !== hadVideo || (newType && isReelChannel(channel)));
    if (newVideo) {
      if (!isReelChannel(channel) || item.studio) throw new PublishingError(item.studio ? "This reel posts its own video" : "Only a reel takes a video here", 400, "video.notEditable");
      const clip = await clipProblem(tx, input, body.videoKey, channel);
      if (clip) throw clip;
    }
    // A studio reel's plan is its scenes: hook and script follow them whatever was sent, and the caption keeps the plan's
    // limits (plan.ts), or the new version would stop parsing as a plan and the reel page would lose it.
    const scenes = (latest?.body as { scenes?: { onScreenText?: string; voiceText: string }[] } | undefined)?.scenes;
    if (item.studio && scenes) {
      const { hashtagLengthMax, captionMax } = CAPTION_LIMITS;
      const hashtagsMax = CHANNEL_SPEC[item.channel].hashtags.max;
      if (countedHashtags(item.channel, body) > hashtagsMax) throw new PublishingError(`A reel takes at most ${hashtagsMax} hashtags.`, 400);
      if (body.hashtags.some((h) => h.length > hashtagLengthMax)) throw new PublishingError(`A hashtag takes at most ${hashtagLengthMax} characters.`, 400);
      if (body.caption.length > captionMax) throw new PublishingError(`The caption is over ${captionMax} characters.`, 400);
      body.hook = scenes[0]?.onScreenText ?? "";
      body.script = scenes.map((s) => s.voiceText);
    }
    // The linked products (what the product gate, the card and the calendar filter read): left out or sent unchanged (an
    // app sending the whole body back), they carry over, archived ones included. A changed list is the person's choice:
    // at most MAX_EDIT_PRODUCTS, and each added id a live product of this brand, stored as the id posts store
    // (storedProductIds). Part of the body, so a change makes a new version, re-runs Quality and needs a fresh approval.
    // Compared as sets: a list that only maps back to what it had (a variant id of a linked product, a legacy list with
    // duplicates sent back without them) is no change, so it doesn't make a version or drop the approval.
    const hadIds = latest ? linkedIds(latest.body) : item.productIds;
    const hadSet = [...new Set(hadIds)];
    const sentIds = input.body.productIds === undefined ? undefined : [...new Set(input.body.productIds)];
    const changed = sentIds && !sameSet(sentIds, hadSet) ? await productChange(tx, input, hadIds, sentIds) : undefined;
    const newIds = changed && !sameSet(changed, hadSet) ? changed : undefined;
    // An emptied link field (sent as "") takes the link off; one left out keeps what the version had.
    // The rows kept with the earlier version (saidOf) aren't its content: worked out anew below.
    const stored: Record<string, unknown> = { ...(withoutSaid(latest?.body as object | undefined) ?? {}) };
    // Another type: what it doesn't have comes off, and off the comparison below too, so it isn't a change of the text.
    const before = newType ? bodyForType(stored, channel) : stored;
    const merged: Record<string, unknown> = { ...((latest && before) ?? { productIds: item.productIds }), ...(newType ? { ...bodyForType(body, channel), ...(newVideo ? { videoKey: body.videoKey } : {}) } : body), ...(newIds ? { productIds: newIds } : {}) };
    if (input.body.pinLink !== undefined && !body.pinLink) delete merged.pinLink;
    // A new video chosen settles a video the Creator carried over from an earlier draft (videoCarried, decide).
    if (newVideo) delete merged.videoCarried;
    if (item.channel === "YOUTUBE_VIDEO") {
      merged.youtube = mergeYouTube((latest?.body as { youtube?: unknown } | undefined)?.youtube, input.body.youtube);
      const problem = youtubeProblem({ ...(merged.youtube as YouTubeSettings), description: postText(merged as Body) });
      if (problem) throw new PublishingError(problem, 400, "post.invalid");
    }
    // The Creator's claims to confirm are the person's to settle once they change the text: their own version is what
    // they stand behind. Pictures added alone (a short carousel's, from the publish form) leave the text, and its claims,
    // as they were. Taken off for the comparison too, so saving an unchanged draft is still "Nothing changed".
    const textOf = (b: Record<string, unknown>) => JSON.stringify({ ...b, photoKeys: undefined, videoKey: undefined, videoCarried: undefined, needsConfirmation: undefined, productIds: undefined });
    if (textOf(merged) !== textOf(before)) delete merged.needsConfirmation;
    else if (before.needsConfirmation !== undefined) merged.needsConfirmation = before.needsConfirmation;
    if (latest && !newType && textOf(merged) === textOf(before) && JSON.stringify(merged.photoKeys) === JSON.stringify(before.photoKeys) && merged.videoKey === before.videoKey && !newIds) throw new PublishingError("Nothing changed", 400);
    // Instagram takes JPEG only: a picture added to an Instagram draft must be one (pictures it already had stay).
    const had = (before.photoKeys as string[] | undefined) ?? [];
    if (item.channel.startsWith("INSTAGRAM") && body.photoKeys?.some((k) => !had.includes(k) && !/\.jpe?g$/i.test(k))) {
      throw new PublishingError("Instagram only accepts JPEG photos. Upload a .jpg instead.", 400);
    }
    // No more pictures than the channel posts, judged on the pictures sent and only when one is added: a whole body
    // sent back unchanged, or pictures taken off an over-full draft (an older one), still saves. A channel that posts
    // none (reels, stories, YouTube) isn't capped: a reel's picture is its calendar cover, never posted.
    // Another type's limit is for every picture: none of them was accepted for it before.
    const most = newType ? overCap(channel, (merged.photoKeys as string[] | undefined) ?? []) : body.photoKeys ? overCap(channel, body.photoKeys) : null;
    if (newType && most === 1) throw new PublishingError("An Instagram post takes 1 picture.", 400, "media.tooMany");
    if (most !== null && (newType || body.photoKeys!.some((k) => !had.includes(k)))) {
      throw new PublishingError(`This channel posts ${most} picture${most === 1 ? "" : "s"} at most. Remove one before adding another.`, 400, "media.tooMany");
    }
    // Pictures taken off the draft (the drawer's Remove, Instagram's non-JPEGs dropped when adding, an editor's save):
    // their 0-based positions on the version they came off.
    const kept = Array.isArray(merged.photoKeys) ? (merged.photoKeys as string[]) : had;
    const removed = had.flatMap((k, n) => (kept.includes(k) ? [] : [n]));
    // A carousel's slide notes pair with its pictures by position (the drawer's preview): a removed picture takes its
    // note with it, so the notes after it stay beside their own pictures (owner, 2026-12-04). Only when the slides were
    // sent back as they were: a person who changed them in the same save chose them. In practice only the drawer's
    // Preview remove reaches this; the full-page editor moves the notes with every picture change itself. Taken from the version's stored
    // notes, blanks kept, so a blank note still holds its picture's place. Done after the claims and "Nothing changed"
    // checks, so the dropped note alone neither clears the Creator's claims to confirm nor counts as a text edit. A new
    // array: the earlier version's body is never touched.
    const hadSlides = Array.isArray(before.slides) ? (before.slides as unknown[]).map((s) => (typeof s === "string" ? s : "")) : [];
    const sameSlides = JSON.stringify(body.slides) === JSON.stringify(cleanSlides(hadSlides, channel));
    if (channel === "INSTAGRAM_CAROUSEL" && removed.some((n) => n < hadSlides.length) && sameSlides) {
      merged.slides = hadSlides.filter((_, n) => !removed.includes(n));
    }
    const byPerson = (await personDrafts(tx, [{ id: item.id, channel, studio: item.studio, versions: [{ createdBy: input.userId, body: merged }] }])).has(item.id);
    // Their words: what they say about prices and the offer is kept with them. An agent's words get a check, which keeps its own.
    const at = new Date(Math.max(Date.now(), item.scheduledFor?.getTime() ?? 0));
    const offerId = byPerson && !item.campaignId ? await offerStated(input, draftText(merged), linkedIds(merged), at, tx) : null;
    if (byPerson) merged.said = await saidOn(tx, input, { channel, campaignId: item.campaignId ?? offerId, scheduledFor: item.scheduledFor, body: merged }, { itemId: item.id, latest });
    // Fields the editor doesn't show (a studio reel's scenes and video, the linked products) carry over to the new
    // version; the first one takes the products the brief linked.
    const version = await tx.contentVersion.create({
      data: { contentItemId: item.id, version: (latest?.version ?? 0) + 1, body: merged as Prisma.InputJsonValue, createdBy: input.userId },
    });
    const status = byPerson ? ("AWAITING_APPROVAL" as const) : ("DRAFT_REVIEW" as const);
    await resetAiLabel(tx, item, latest?.body, merged, input.userId);
    // The item's own list follows the version's (the calendar's product filter reads it), in the same transaction.
    await tx.contentItem.update({ where: { id: item.id }, data: { status, ...(newType ? { channel, brief: briefForType(item.brief, channel) } : {}), ...(newIds ? { productIds: newIds } : {}), ...(offerId ? { campaignId: offerId } : {}) } });
    await tx.auditEvent.create({
      data: {
        workspaceId: input.workspaceId, brandId: input.brandId, actorUserId: input.userId,
        action: "content.edit", entityType: "ContentItem", entityId: item.id, metadata: { version: version.version, from: item.status, ...(newType ? { type: { from: item.channel, to: channel, version: version.version } } : {}), ...(newIds ? { products: { from: hadIds, to: newIds } } : {}) },
      },
    });
    // Pictures taken off the draft (removed, above): who, which (1-based, on the version they came off) and from which
    // version to which, for the post's history and the next approval (owner, 2026-12-03).
    if (removed.length && latest) {
      await tx.auditEvent.create({
        data: {
          workspaceId: input.workspaceId, brandId: input.brandId, actorUserId: input.userId,
          action: "content.photo.removed", entityType: "ContentItem", entityId: item.id, metadata: { pictures: removed.map((n) => n + 1), from: latest.version, to: version.version },
        },
      });
    }
    return { ...version, status };
  }, TX);
  await tellWaiting(input, { id: input.itemId });
  return saved;
}

/**
 * Why this post's main version (the latest) can't be changed now, or null. The posts that keep their own way (Studio
 * reels, stories) and a post that is booked, going out or out: an attempt of another version isn't seen as a duplicate
 * by scheduling (it looks at the version), so a new version mustn't be approved straight away beside one.
 */
export function mainVersionRefusal(item: { status: string; channel: string; studio: boolean }, attempts: readonly { status: string }[]): PublishingError | null {
  if (item.studio || isStory(item.channel)) return new PublishingError("Reels made in the Studio and stories don't have a main version to choose", 400, "main.notHere");
  if (item.status === "SCHEDULED") return new PublishingError("This post is scheduled. Cancel it first, then choose the main version.", 409, "main.notNow");
  if (!EDITABLE.includes(item.status) || attempts.some((a) => (LIVE_STATUSES as readonly string[]).includes(a.status))) return new PublishingError("This post is out or going out. Its main version can't change.", 409, "main.notNow");
  return null;
}

/**
 * "Make this the main version" (owner, 2026-12-16): the latest version is what goes out everywhere, so an older one is
 * taken back as a new version with its exact body (`from` stays in the history, and so does the one it replaces). The
 * copy keeps who wrote it (createdBy, so the optional check and the four-eyes rule read it as they read `from`) and
 * `from`'s latest check: an agent's blocked version is blocked again.
 *
 * Approval: the copy has its own packageHash (the version id is in it), so an approval of `from` is carried over as a
 * decision of its own on the copy, by the same approver, but only where it would hold for `from` today: the newest
 * decision on this content is that approval and nobody sent the post back or rejected it since, whatever the version;
 * the planned date is still the one approved (none recorded, as on older decisions or an undated post: not kept); its
 * media is still stored; and nothing about its products and offer, held to what was recorded for `from`, or the
 * channel's limits refuses it. Never for an X post with pictures (its label) or a pin that posts its name (renamePost). Otherwise it waits for approval (or its check).
 * Nothing is scheduled: the person does that.
 *
 * The post becomes the type `from` was saved as again (typeOfVersion), and all of the above is judged as that type: the
 * same draft saved as another type is another version, and one's approval isn't the other's.
 *
 * `version`: the latest the person was shown; two people at once: the second gets a 409. Failure modes: a repeated
 * request is that same 409; a storage error reads as missing media, so it asks for an approval rather than keep one.
 */
export async function makeMainVersion(input: { workspaceId: string; brandId: string; userId: string; itemId: string; version: number; from: number; clientReviewer?: boolean }) {
  if (input.clientReviewer) throw new PublishingError("Only the team can choose the main version", 403, "main.client");
  // Storage is asked before the lock (a version's body never changes), not inside the transaction.
  const kept = await prisma.contentVersion.findFirst({ where: { contentItemId: input.itemId, version: input.from, item: { workspaceId: input.workspaceId, brandId: input.brandId } }, select: { body: true, item: { select: { channel: true } } } });
  // Read after the post: a change saved in between is then in the list, and the type of an older version stays the same.
  const keptType = kept ? typeOfVersion(await typeChanges(prisma, input.itemId), input.from, kept.item.channel) : null;
  const keptBody = (kept?.body ?? {}) as { videoKey?: unknown };
  const stored = kept && keptType ? [...approvedMedia(keptType, kept.body), ...(publishRequirements(keptType).needsVideo || keptType === "YOUTUBE_VIDEO" ? [String(keptBody.videoKey ?? "")] : [])] : [];
  const mediaThere = (await Promise.all(stored.map((k) => (k ? mediaExists(k).catch(() => false) : false)))).every(Boolean);
  const main = await prisma.$transaction(async (tx) => {
    await lock(tx, input.itemId);
    const { item: now, latest } = await loadItem(input, input.itemId, tx);
    const changes = await typeChanges(tx, now.id);
    const item = { ...now, channel: typeOfVersion(changes, input.from, now.channel) };
    const newType = item.channel !== now.channel;
    // A type that can't be made now doesn't come back through the history either (saveDraft refuses it).
    if (newType && offByItself(input.workspaceId, item.channel)) throw new PublishingError(`${ownSwitchName(item.channel)} are switched off ${offWhere("META", item.channel)}, so this version can't be the main one.`, 409, "channel.off");
    const attempts = await tx.publicationAttempt.findMany({ where: { contentItemId: item.id, status: LIVE }, select: { status: true } });
    const refusal = mainVersionRefusal(now, attempts);
    if (refusal) throw refusal;
    if (latest && latest.version !== input.version) throw new PublishingError("Someone saved a newer draft meanwhile. Reload the post and choose again.", 409, "draft.changed");
    const versions = await tx.contentVersion.findMany({ where: { contentItemId: item.id }, include: { checks: { orderBy: { createdAt: "desc" }, take: 1 } } });
    const from = versions.find((v) => v.version === input.from);
    if (!latest || !from) throw new PublishingError("This version doesn't exist", 404, "main.noVersion");
    // Stored as jsonb, whose key order is its own: the same content reads as the same text.
    const content = (b: unknown) => JSON.stringify(b);
    if (!newType && content(from.body) === content(latest.body)) throw new PublishingError(`v${from.version} is already the main version`, 400, "main.already");

    const same = versions.filter((v) => content(v.body) === content(from.body) && typeOfVersion(changes, v.version, now.channel) === item.channel);
    const last = await tx.approvalDecision.findFirst({ where: { contentItemId: item.id, contentVersionId: { in: same.map((v) => v.id) } }, orderBy: { createdAt: "desc" } });
    const approvedOn = last?.verdict === "APPROVED" ? same.find((v) => v.id === last.contentVersionId) : undefined;
    const turnedDown = approvedOn && (await tx.approvalDecision.findFirst({ where: { contentItemId: item.id, verdict: { not: "APPROVED" }, createdAt: { gte: last!.createdAt } }, select: { id: true } }));
    // X's "Made with AI" label isn't part of the draft, so it may not be what that approval saw any more: an X post with
    // pictures is approved again.
    const labelled = item.channel === "X_POST" && approvedMedia(item.channel, from.body).length > 0;
    // Nor is the name, which a pin without a title posts: it may have changed too.
    const named = renameRefusal(item, from.body) !== null;
    const holds =
      !labelled && !named && !!last && !!approvedOn && !turnedDown && last.packageHash === packageHash(item, approvedOn) && last.scheduledFor !== null && sameInstant(last.scheduledFor, item.scheduledFor) && mediaThere &&
      !textRefusal(item.channel, from.body as Body, item.title) && overCap(item.channel, approvedMedia(item.channel, from.body)) === null &&
      !(await productGate(tx, input, { latest: approvedOn, approval: last, at: new Date(Math.max(Date.now(), item.scheduledFor?.getTime() ?? 0)) })).some((i) => i.refuses);

    const version = latest.version + 1;
    const check = from.checks[0];
    const made = await tx.contentVersion.create({
      data: {
        contentItemId: item.id, version, body: from.body as Prisma.InputJsonValue, createdBy: from.createdBy, model: from.model,
        ...(check ? { checks: { create: { overall: check.overall, results: check.results as Prisma.InputJsonValue, agentRunId: check.agentRunId, createdAt: check.createdAt } } } : {}),
      },
    });
    const byPerson = (await personDrafts(tx, [{ id: item.id, channel: item.channel, studio: item.studio, versions: [made] }])).has(item.id);
    const status = holds ? ("APPROVED" as const) : byPerson || (check && check.overall !== "BLOCKER") ? ("AWAITING_APPROVAL" as const) : ("DRAFT_REVIEW" as const);
    await resetAiLabel(tx, item, latest.body, from.body, input.userId);
    const body = from.body as { productIds?: unknown } | null;
    await tx.contentItem.update({ where: { id: item.id }, data: { status, ...(newType ? { channel: item.channel, brief: briefForType(item.brief, item.channel) } : {}), ...(Array.isArray(body?.productIds) ? { productIds: linkedIds(from.body) } : {}) } });
    await tx.auditEvent.create({
      data: {
        workspaceId: input.workspaceId, brandId: input.brandId, actorUserId: input.userId,
        action: MAIN_VERSION, entityType: "ContentItem", entityId: item.id, metadata: { version, from: from.version, replaced: latest.version, approvalKept: holds, ...(newType ? { type: { from: now.channel, to: item.channel, version } } : {}) } satisfies MainChoice,
      },
    });
    // Last, once everything it stands on is written. What it overrode and who gave it stay as they were.
    if (holds) {
      const { id, createdAt: _at, contentVersionId: _v, packageHash: _h, productOverride, ...decision } = last;
      const override = ProductOverride.parse({ ...((productOverride as object | null) ?? { productIds: [], states: {}, anyway: false }), carried: { decisionId: id, from: from.version } });
      await tx.approvalDecision.create({ data: { ...decision, contentVersionId: made.id, packageHash: packageHash(item, made), productOverride: override as Prisma.InputJsonValue } });
    }
    return { version, from: from.version, status, approvalKept: holds, checked: !!check };
  }, TX);
  await tellWaiting(input, { id: input.itemId }, { by: input.userId });
  return main;
}

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * A person's new product list (saveDraft): ids already linked stay as they are, even archived ones (they are judged by the
 * product gate, not here); each added one must be a live product of this brand, stored as storedProductIds maps it.
 */
async function productChange(tx: Prisma.TransactionClient, scope: { workspaceId: string; brandId: string }, had: readonly string[], sent: string[]) {
  if (sent.length > MAX_EDIT_PRODUCTS) throw new PublishingError(`A post links at most ${MAX_EDIT_PRODUCTS} products.`, 400, "product.tooMany");
  const added = sent.filter((id) => !had.includes(id));
  const stored = added.length ? await storedProductIds(tx, scope, added) : [];
  if (!stored) throw new PublishingError("A chosen product isn't in this brand's catalogue. Take it off, or reload the products, and try again.", 400, "product.unknown");
  const next = [...new Set([...sent.filter((id) => had.includes(id)), ...stored])];
  if (next.length > MAX_EDIT_PRODUCTS) throw new PublishingError(`A post links at most ${MAX_EDIT_PRODUCTS} products.`, 400, "product.tooMany");
  return next;
}

export async function decide(input: {
  workspaceId: string;
  brandId: string;
  userId: string;
  itemId: string;
  version: number; // the version the approver was looking at
  verdict: ApprovalVerdict;
  note?: string;
  /**
   * "Approve anyway": approve past the overridable issues there are now (product availability, an ended offer) and past
   * a quality blocker on an agent's draft. Needs rules.approve and a note; never past what the platform would refuse.
   */
  override?: boolean;
  /** CHANGES_REQUESTED: the Creator may link another product instead. */
  switchProducts?: boolean;
  /**
   * CHANGES_REQUESTED: the person was told that a scheduled post comes off the schedule (owner, 2026-12-25: whoever may
   * approve may, clients too). Its booking is cancelled in the decision's transaction. Without it such a post is refused.
   */
  cancelSchedule?: boolean;
  /**
   * The packageHash of the draft the person was shown (the content list's latest.packageHash): another one gets a 409
   * "approval.stale". Optional: the phone sends none, and then the version number alone pins it.
   */
  packageHash?: string;
  /**
   * APPROVED on a reel version whose video the Creator carried over from an earlier draft (body.videoCarried): the
   * approver says to keep that video (owner's call, 2026-12-03). Without it, such an approval is refused.
   */
  keepVideo?: boolean;
  /**
   * APPROVED: the planned date the approver was shown (null: none), the post's schedule as an optimistic-concurrency
   * token. Required for an approval (fail closed, review L9): missing (undefined) is a 409 "approval.dateUnknown", never a
   * pass. Another date now gets a 409 "approval.dateChanged" (owner's call, 2026-12-03: a date changed during review
   * refuses the approval), naming the change, unless `dateOverride`. Compared under the post's lock, in the transaction
   * that writes the decision. A send-back or rejection approves no date and ignores it.
   */
  seenScheduledFor?: Date | null;
  /** Approve although the date changed since it was shown (the 409's Override): needs content.approveDateChange. */
  dateOverride?: boolean;
  /**
   * With `dateOverride`: the date the 409 showed (null: none). Required with it: Override approves that date, not
   * whatever it is by the time of the click; moved again meanwhile, it is a 409 again (review L3).
   */
  overrideScheduledFor?: Date | null;
  /**
   * Decided as the client (the route's `clientReviewer`): kept on the decision (the writer labels a client's note,
   * examples skip a client's approvals, the apps say "by client"), and limits what they can send back.
   */
  byClient: boolean;
  /** APPROVED, an X post: the "Made with AI" label the approver was shown (assertLabelShown). */
  shownMadeWithAi?: boolean;
  /**
   * Runs once the decision is known to be possible (a send-back: also within the send-back limits), before
   * anything is written: the route spends the workspace's post-AI allowance here, so a made-up id or a send-back that
   * can't happen spends nothing. Throw to refuse. `stops`: a send-back that stops an approved or scheduled post, which
   * no limit on rewrites may refuse; `limited`: this person's hour of rewrites is used up.
   */
  beforeWrite?: (item: { studio: boolean; channel: ContentChannel; brief: unknown }, limits: { stops: boolean; limited: boolean }) => Promise<void>;
}) {
  const note = input.note?.trim() || null;
  if (input.verdict !== "APPROVED" && !note) throw new PublishingError("Say what needs to change", 400);
  // Owner's refusal rule (server/ai/refusal.ts): a change request asking the writer to reveal or ignore its
  // instructions is refused here, before anything is spent. Asking for a discount or promo in the post passes.
  if (input.verdict === "CHANGES_REQUESTED" && refusedRequest(note, "team")) throw new PublishingError(CANT_HELP[await brandRefusalLanguage(note!, input)], 400, "ai.refused");
  if (input.override && input.verdict !== "APPROVED") throw new PublishingError("Only an approval can go past an issue", 400);
  if (input.override && (!note || note.length > 500)) throw new PublishingError("Say why it can go out anyway (500 characters at most)", 400);
  if (input.switchProducts && input.verdict !== "CHANGES_REQUESTED") throw new PublishingError("Only a request for changes can ask for another product", 400);
  if (input.cancelSchedule && input.verdict !== "CHANGES_REQUESTED") throw new PublishingError("Only a request for changes can take a post off the schedule", 400);
  // Checked here, not only in the route: reels and future callers call decide too.
  if (input.override) await requirePermission(input.workspaceId, input.userId, "rules.approve", input.brandId);
  if (input.dateOverride && input.verdict !== "APPROVED") throw new PublishingError("Only an approval can override a date change", 400);
  if (input.dateOverride && input.overrideScheduledFor === undefined) throw new PublishingError("Say which date the override approves", 400);
  if (input.dateOverride) await requirePermission(input.workspaceId, input.userId, "content.approveDateChange", input.brandId);
  // An approval says which date it approves: without one there is nothing to compare, so it is refused, not passed.
  // Checked before anything is spent. A client from before the token (the phone until it is updated) gets this 409.
  if (input.verdict === "APPROVED" && input.seenScheduledFor === undefined) {
    throw new PublishingError("This post's date may have changed. Reload the post before approving.", 409, "approval.dateUnknown");
  }
  // Checked first outside the transaction (and again inside it): a missing post or a decision that can't happen spends
  // no send-back or AI allowance.
  const pre = await loadItem(input, input.itemId);
  const { latest: preLatest } = await assertDecidable(pre.item, pre.latest, input);
  // Whether someone else could approve, for self-approval below: read outside the transaction (it reads every member),
  // and only when it matters, someone approving their own draft. The version number is checked again inside, so the
  // draft (and its author) is the same one.
  const otherApprover = input.verdict === "APPROVED" && (await ownDraftNeedsOther(input, pre.item, preLatest, input.userId));
  // Each send-back starts a free rewrite: capped per brand for its clients (so they can't use up the workspace's post-AI
  // allowance), then per person, so one reviewer can't loop the writer. One after the other: a send-back refused by the
  // first cap spends nothing from the second. On an approved or scheduled post only the clients' cap refuses (it keeps one
  // client from emptying the calendar): a post with a mistake must be possible to stop, so past the other one it isn't
  // rewritten.
  const stops = input.verdict === "CHANGES_REQUESTED" && ["APPROVED", "SCHEDULED"].includes(pre.item.status);
  let limited = false;
  if (input.verdict === "CHANGES_REQUESTED") {
    if (input.byClient && !(await hitRateLimit(`client-send-back:${input.workspaceId}:${input.brandId}`, 20, 86_400_000)).allowed) {
      throw new PublishingError(`This project's clients have sent back a lot of posts today. ${stops ? "Ask the team to stop this post." : "Try again tomorrow."}`, 429);
    }
    limited = !(await hitRateLimit(`send-back:${input.userId}`, 30, 3_600_000)).allowed;
    if (limited && !stops) throw new PublishingError("You've sent back a lot of posts this hour. Try again later.", 429);
  }
  await input.beforeWrite?.(pre.item, { stops, limited });
  const { byClient } = input;
  return prisma.$transaction(async (tx) => {
    await lock(tx, input.itemId);
    // The worker takes no post lock. Holding its booking's row, before the post is read, keeps it from claiming or
    // settling the booking meanwhile: the post and its booking are read as of one moment, however the booking ended.
    // Booking first, then post: the worker's own order, so neither waits for the other.
    await tx.$executeRaw`SELECT "id" FROM "PublicationAttempt" WHERE "contentItemId" = ${input.itemId} ORDER BY "createdAt" DESC LIMIT 1 FOR UPDATE`;
    const { item, latest: loaded } = await loadItem(input, input.itemId, tx);
    const { latest, standing, booking, approvedBy } = await assertDecidable(item, loaded, input, tx);
    if (booking && !(await cancelBooking(tx, booking, input.userId))) throw new PublishingError(GOING_OUT);
    let productOverride: ProductOverride | undefined;
    // The date shown isn't the post's date any more (someone changed it while this was open): refused, so nobody
    // approves a post to go out at a time they never saw, unless they override it knowingly. Read under the lock.
    const dateMoved = input.verdict === "APPROVED" && !sameInstant(input.seenScheduledFor ?? null, item.scheduledFor);
    if (dateMoved && !input.dateOverride) throw await dateChangedError(tx, input, item);
    // Override approves the date the refusal showed: another one by now is refused the same way, naming it.
    if (dateMoved && !sameInstant(input.overrideScheduledFor ?? null, item.scheduledFor)) throw await dateChangedError(tx, { ...input, seenScheduledFor: input.overrideScheduledFor }, item);
    if (input.verdict === "APPROVED") {
      // An agent's draft needs its check, and to pass it unless a person approves it anyway (not a client, a Studio reel
      // or a story). A person's draft needs none: its check, if any, is advice.
      const check = latest.checks[0];
      const blockers = check?.overall === "BLOCKER" && !standing.checkOptional ? blockersOf(check.results).map((b) => b.check) : null;
      const quality = blockers && input.override && !input.byClient && !item.studio && !isStory(item.channel) ? [...new Set(blockers.length ? blockers : ["Quality check"])] : [];
      if (!standing.checkOptional && (!check || (blockers && !quality.length))) throw new PublishingError("The quality check must pass before approval");
      // What the platform would refuse stays refused, whoever wrote it and whatever was overridden.
      if (!item.studio && !isStory(item.channel)) {
        const body = latest.body as Body & { videoKey?: string; youtube?: YouTubeSettings };
        const refused = textRefusal(item.channel, body, item.title);
        if (refused) throw refused;
        if (publishRequirements(item.channel).needsVideo && !body.videoKey) throw new PublishingError(REFUSE.reelNoVideo, 400, "reel.noVideo");
        // Facebook's own clip rule. An Instagram Reel's clip is left to scheduling, as before.
        const clip = item.channel === "FACEBOOK_REEL" ? await clipProblem(tx, input, body.videoKey, item.channel, REFUSE.reelVideoUnknown) : null;
        if (clip) throw clip;
        if (item.channel === "YOUTUBE_VIDEO" && !body.videoKey) throw new PublishingError(REFUSE.youtubeNoVideo, 400, "youtube.noVideo");
      }
      // More pictures than the channel posts can't be approved: some would never go out. Too few, or a PNG on
      // Instagram, is left to scheduling (pictures can be added after approval, which makes a new version anyway).
      const most = overCap(item.channel, approvedMedia(item.channel, latest.body));
      if (most !== null) throw new PublishingError(`This draft has more pictures than this channel posts (${most} at most). Remove the extra ones, then approve.`, 409, "media.tooMany");
      // A rewrite kept the earlier draft's video: approving says whether that video still goes with the new text.
      if ((latest.body as { videoCarried?: unknown } | null)?.videoCarried === true && !input.keepVideo) {
        throw new PublishingError("The rewrite kept the earlier draft's video. Say to keep this video, or choose a new one.", 409, "approval.keepVideo");
      }
      // The four-eyes rule (ownDraftNeedsOther), judged above on the same version.
      if (latest.createdBy === input.userId && !item.studio && otherApprover) {
        throw new PublishingError(OWN_DRAFT_REFUSAL, 403);
      }
      // Judged as if there were no override: only the latest decision counts, so an override lists every
      // overridable issue there is now (already covered or new) at its current state. At the post's own time: an
      // ended override is given only once the offer has ended by then.
      const at = new Date(Math.max(Date.now(), item.scheduledFor?.getTime() ?? 0));
      const { issues, said } = await gateWithLinks(tx, input, { latest, approval: null, at, item });
      if (input.override) {
        const products = issues.flatMap((i) => (i.overridable && (i.kind === "availability" || i.kind === "price") ? [i] : []));
        const offers = issues.flatMap((i) => (i.overridable && i.kind === "offer" ? [i.campaignId] : []));
        if (!products.length && !offers.length && !quality.length) throw new PublishingError("There's nothing to approve anyway", 400);
        productOverride = ProductOverride.parse({
          productIds: products.map((i) => i.productId), states: Object.fromEntries(products.map((i) => [i.productId, i.state])), ...(offers.length ? { offers } : {}), ...(quality.length ? { quality } : {}),
        });
      }
      const refused = issues.find((i) => i.refuses && !(productOverride && i.overridable));
      if (refused) throw new PublishingError(refused.message);
      // A draft whose version kept nothing (saidOf) and that had no check: the prices it says are kept with the approval,
      // so a later change still stops it at scheduling and posting.
      if (said.length) productOverride = ProductOverride.parse({ ...(productOverride ?? { productIds: [], states: {}, anyway: false }), said });
    }
    const overrode = overrideOf(productOverride);
    const decision = await tx.approvalDecision.create({
      data: {
        workspaceId: input.workspaceId,
        brandId: input.brandId,
        contentItemId: item.id,
        contentVersionId: latest.id,
        packageHash: packageHash(item, latest),
        verdict: input.verdict,
        note,
        userId: input.userId,
        ...(productOverride ? { productOverride: productOverride as Prisma.InputJsonValue } : {}),
        switchProducts: Boolean(input.switchProducts),
        byClient,
        // The planned date when it was decided: what the approval was given for.
        scheduledFor: item.scheduledFor,
      },
    });
    const status = input.verdict === "APPROVED" ? "APPROVED" : input.verdict === "REJECTED" ? "REJECTED" : "DRAFT_REVIEW";
    // Leaving APPROVED ends a story's Post by hand (only stories ever set byHand).
    await tx.contentItem.update({ where: { id: item.id }, data: { status, ...(item.byHand && status !== "APPROVED" ? { byHand: false } : {}) } });
    await tx.auditEvent.create({
      data: {
        workspaceId: input.workspaceId, brandId: input.brandId, actorUserId: input.userId,
        action: `content.${input.verdict.toLowerCase()}`, entityType: "ContentItem", entityId: item.id,
        metadata: {
          version: latest.version, packageHash: decision.packageHash, scheduledFor: item.scheduledFor?.toISOString() ?? null,
          ...(input.verdict === "APPROVED" && input.keepVideo ? { keepVideo: true } : {}),
          ...(dateMoved ? { dateOverride: true, seenScheduledFor: input.seenScheduledFor?.toISOString() ?? null } : {}),
        },
      },
    });
    if (overrode && (overrode.productIds.length || overrode.offers?.length)) {
      await tx.auditEvent.create({
        data: {
          workspaceId: input.workspaceId, brandId: input.brandId, actorUserId: input.userId,
          action: "approval.product_override", entityType: "ContentItem", entityId: item.id,
          metadata: { versionId: latest.id, productIds: overrode.productIds, states: overrode.states, offers: overrode.offers, note },
        },
      });
    }
    if (overrode?.quality?.length) {
      await tx.auditEvent.create({
        data: {
          workspaceId: input.workspaceId, brandId: input.brandId, actorUserId: input.userId,
          action: "approval.quality_override", entityType: "ContentItem", entityId: item.id,
          metadata: { versionId: latest.id, version: latest.version, blockers: overrode.quality, note },
        },
      });
    }
    // For the notices (tellDecided): whose approval and whose booking a send-back undid.
    return { ...decision, undone: approvedBy ? { approvedBy, bookedBy: booking?.createdByUserId ?? null } : null };
  }, TX);
}

const GOING_OUT = "It's already going out, so it can't be sent back.";
/** Why a scheduled post can't be sent back any more, from its newest booking; null while it can. */
function sendBackRefusal(booking: { status: string; target: unknown } | null | undefined): string | null {
  if (booking?.status === "PUBLISHING") return GOING_OUT;
  if (booking?.status === "PENDING_VERIFY") return "Check the account first. It may already be out.";
  // Also the rest of such a story, booked again.
  return booking?.status === "PARTIAL" || (booking?.status === "SCHEDULED" && storyTargetOf(booking.target)?.progress.some((f) => f.state === "published")) ? "Part of this story is already out." : null;
}

/**
 * decide's refusal when the date changed since the approver saw it: what it is now and who changed it last (the latest
 * date-history row), so the app can say what happened and offer Reload, or Override to those who may.
 */
async function dateChangedError(db: Prisma.TransactionClient, input: { workspaceId: string; brandId: string; seenScheduledFor?: Date | null }, item: { id: string; scheduledFor: Date | null }) {
  const last = await db.auditEvent.findFirst({ where: { workspaceId: input.workspaceId, brandId: input.brandId, entityType: "ContentItem", entityId: item.id, action: { startsWith: "content.date." } }, orderBy: { createdAt: "desc" } });
  const by = last?.actorUserId ? await db.user.findUnique({ where: { id: last.actorUserId }, select: { name: true, email: true } }) : null;
  const data: Record<string, string> = {
    seenScheduledFor: input.seenScheduledFor?.toISOString() ?? "",
    scheduledFor: item.scheduledFor?.toISOString() ?? "",
    ...(last ? { changedAt: last.createdAt.toISOString() } : {}),
    ...(by ? { changedBy: personName(by, { reveal: false }) } : {}),
  };
  return new PublishingError("The post's date changed while you were reviewing it. Reload to see the new date, then approve.", 409, "approval.dateChanged", data);
}

/** The latest version, if the decision can be made on it now; else the reason it can't. */
async function assertDecidable<V extends { id: string; version: number; body: unknown; createdBy: string; checks: { overall: string }[] }>(
  item: { id: string; status: string; channel: string; studio: boolean; madeWithAi: boolean | null },
  latest: V | null,
  input: { version: number; verdict: ApprovalVerdict; override?: boolean; cancelSchedule?: boolean; userId: string; byClient: boolean; packageHash?: string; shownMadeWithAi?: boolean },
  db: Prisma.TransactionClient = prisma,
): Promise<{ latest: V; standing: Awaited<ReturnType<typeof draftStanding>>; booking?: PublicationAttempt | null; approvedBy?: string }> {
  // The draft the person was shown isn't the latest any more (a new version arrived while they reviewed): the decision
  // would be on something they never saw. Checked before anything is spent, and again under the lock.
  if (input.packageHash !== undefined && (!latest || input.packageHash !== packageHash(item, latest))) {
    throw new PublishingError("A new draft arrived while you were reviewing. Review the latest version.", 409, "approval.stale");
  }
  if (!latest || latest.version !== input.version) throw new PublishingError("A newer draft exists. Review the latest version.");
  if (input.verdict === "APPROVED") assertLabelShown(item, latest.body, input.shownMadeWithAi);
  // An approved, not yet scheduled post can still be approved anyway or sent back (a product sold out since),
  // as long as its approval holds. Clients too, whoever approved it (owner, 2026-12-25).
  let approvedBy: string | undefined;
  const afterApproval = item.status === "APPROVED" && (input.override || input.verdict === "CHANGES_REQUESTED");
  if (afterApproval) {
    const approval = await currentApproval(item.id, latest, item.channel, db);
    if (!approval) throw new PublishingError("The approval no longer holds. Review the latest version.");
    approvedBy = approval.userId;
  }
  // A blocked agent draft is the team's to decide; a client waits for one that passed, as before.
  const standing = await draftStanding(db, item, latest);
  if (item.status === "SCHEDULED" && input.verdict === "CHANGES_REQUESTED") {
    // With a code, so the website reloads and asks about the schedule; an older one shows the sentence.
    if (!input.cancelSchedule) throw new PublishingError("This post isn't waiting for approval", 409, "approval.scheduled");
    // Whether its approval still holds doesn't matter: it must be possible to stop it.
    const booking = await db.publicationAttempt.findFirst({ where: { contentItemId: item.id }, orderBy: { createdAt: "desc" } });
    const refused = sendBackRefusal(booking);
    if (refused) throw new PublishingError(refused);
    const last = await db.approvalDecision.findFirst({ where: { contentItemId: item.id, verdict: "APPROVED" }, orderBy: { createdAt: "desc" }, select: { userId: true } });
    return { latest, standing, booking: booking?.status === "SCHEDULED" ? booking : null, approvedBy: last?.userId };
  }
  if (standing.status !== "AWAITING_APPROVAL" && !afterApproval && !(standing.blocked && !input.byClient)) throw new PublishingError("This post isn't waiting for approval");
  return { latest, standing, approvedBy };
}

export async function schedulePublication(input: {
  workspaceId: string;
  brandId: string;
  userId: string;
  itemId: string;
  version: number;
  connectionId: string;
  boardId?: string;
  boardName?: string; // the chosen board's name as listed, kept as the post's planned board
  imageUrl?: string; // a public link (one-image channels)
  imageLinks?: string[];
  mediaKeys?: string[]; // files uploaded to this brand's media storage
  videoUrl?: string;
  runAt?: Date; // omitted = now
  shownMadeWithAi?: boolean; // an X post: the "Made with AI" label the person was shown (assertLabelShown)
}) {
  const asked = input.runAt ?? new Date();
  if (asked.getTime() < Date.now() - 60_000) throw new PublishingError("Pick a time in the future", 400);
  // Asked of storage before the post is locked; one not read here (a draft saved meanwhile) is checked when it is sent.
  const sizes = await xPictureSizes(input);
  const attempt = await prisma.$transaction(async (tx) => {
    await lock(tx, input.itemId);
    const { item, latest } = await loadItem(input, input.itemId, tx);
    // A time in the planned date's minute is the planned date (forms pick whole minutes; a planned date with seconds,
    // from an API client or an old row, stays as it is): scheduling as prefilled doesn't move it or tell the approver.
    const runAt = input.runAt && item.scheduledFor && Math.floor(item.scheduledFor.getTime() / 60_000) === Math.floor(asked.getTime() / 60_000) ? item.scheduledFor : asked;
    if (!latest || latest.version !== input.version) throw new PublishingError("A newer draft exists. It needs approval first.");
    const approval = await currentApproval(item.id, latest, item.channel, tx);
    if (item.status === "SCHEDULED") throw new PublishingError(REFUSE.scheduled);
    if (item.status === "PUBLISHED") throw new PublishingError(REFUSE.published);
    if (!approval || item.status !== "APPROVED") throw new PublishingError(REFUSE.approval);
    assertLabelShown(item, latest.body, input.shownMadeWithAi);
    const refused = (await productGate(tx, input, { latest, approval, at: runAt })).find((i) => i.refuses);
    if (refused) throw new PublishingError(refused.message);

    const req = publishRequirements(item.channel, await channelByHand(input, item.channel, tx));
    if (!req.provider) throw new PublishingError(REFUSE.manual, 400);
    // A channel off by itself (offByItself); one whose provider is off is posted by hand and stopped above.
    if ((await channelsOff(input.workspaceId, tx))(req.provider, item.channel)) throw new PublishingError(switchedOffNow(req.provider, item.channel), 409, "channel.off");
    const conn = await tx.integrationConnection.findFirst({
      where: { id: input.connectionId, brandId: input.brandId, provider: req.provider, status: "ACTIVE" },
    });
    if (!conn) throw new PublishingError("Choose a connected account for this channel", 400);
    const story = isStory(item.channel);
    let target: Target | StoryTarget;
    if (story) {
      if (input.boardId || input.imageUrl?.trim() || input.imageLinks?.length || input.mediaKeys?.length || input.videoUrl?.trim()) throw new PublishingError("A story posts its own frames", 400, "story.ownFrames");
      target = { story: true, frames: readyFrames(latest.body).length, progress: [] };
    } else if (item.channel === "YOUTUBE_VIDEO") {
      // The approved body names the video and its settings; nothing else is taken.
      if (input.boardId || input.imageUrl?.trim() || input.imageLinks?.length || input.mediaKeys?.length || input.videoUrl?.trim()) throw new PublishingError("A YouTube post uploads its own video", 400, "youtube.ownVideo");
      const b = latest.body as Body & { videoKey?: string; youtube?: YouTubeSettings };
      if (!b.videoKey || !ownVideoKey(input, b.videoKey)) throw new PublishingError(REFUSE.youtubeNoVideo, 400, "youtube.noVideo");
      const refusal = textRefusal(item.channel, b, item.title, true);
      if (refusal) throw refusal;
      target = { boardId: null, media: [], links: [], videoUrl: null, videoKey: b.videoKey } satisfies Target;
    } else {
      const https = (u: string) => {
        const h = safeHttpUrl(u.trim())?.href;
        return h?.startsWith("https://") ? h : null;
      };
      const rawLinks = [...(input.imageLinks ?? []), ...(input.imageUrl?.trim() ? [input.imageUrl] : [])].filter((u) => u.trim());
      const links = rawLinks.map(https);
      if (links.some((l) => !l)) throw new PublishingError("Image links must be public https:// addresses", 400);
      // Exactly the approved version's pictures go out, in its order (approvedMedia): the approval covered them, not
      // other files, links, a subset or another order. A draft that names none (an older one) posts none; its pictures
      // are added as a new draft that is approved again. The list's own problems are named first, then what was sent.
      if (links.length) throw new PublishingError(NOT_APPROVED, 400, "media.notApproved");
      const media = approvedMedia(item.channel, latest.body);
      if (media.some((k) => !ownMediaKey(input, k))) throw new PublishingError("Unknown image", 400);
      if (media.length < req.minImages) throw new PublishingError(req.minImages === 1 ? REFUSE.needsImage : REFUSE.minImages(req.minImages), 400);
      if (media.length > req.maxImages) throw new PublishingError(REFUSE.maxImages(req.maxImages), 400);
      // The file types the channel takes (CHANNEL_SPEC): Instagram JPEG only.
      const types = CHANNEL_SPEC[item.channel].media.types;
      if (media.some((k) => !types.includes(/\.jpe?g$/i.test(k) ? "jpg" : "png"))) throw new PublishingError(REFUSE.jpegOnly, 400);
      // `mediaKeys` is optional (the approved list is posted either way); sent, it must be that list exactly. The
      // phone sends the full ordered list. Reels take none (their picture is the calendar cover).
      const sent = input.mediaKeys;
      if (sent?.some((k) => !ownMediaKey(input, k))) throw new PublishingError("Unknown image", 400);
      if (sent && new Set(sent).size !== sent.length) throw new PublishingError("Each picture can be posted once", 400);
      if (sent && !sameList(sent, media)) throw new PublishingError(req.maxImages === 0 ? REFUSE.maxImages(0) : NOT_APPROVED, 400, "media.notApproved");
      // A reel posts the video on its approved draft (videoKey), from our storage, signed at posting time; no channel
      // takes a video link at publish time (the approval never saw it). A non-Studio reel's video must still be a
      // verified clip of this brand (clipProblem); a Studio reel's is its render.
      if (input.videoUrl?.trim()) throw new PublishingError(item.studio ? "This reel posts its own video" : req.needsVideo ? "A reel posts the video on its approved draft. To use another video, add it to the post as a new draft." : "This post doesn't take a video", 400, "video.notApproved");
      const videoKey = req.needsVideo ? ((latest.body as { videoKey?: string }).videoKey ?? null) : null;
      if (req.needsVideo && !videoKey) throw new PublishingError(REFUSE.reelNoVideo, 400, "reel.noVideo");
      const clip = req.needsVideo && !item.studio ? await clipProblem(tx, input, videoKey, item.channel, REFUSE.reelVideoUnknown) : null;
      if (clip) throw clip;
      if (req.needsBoard && !input.boardId) throw new PublishingError(REFUSE.chooseBoard, 400);
      // The posted text and a Pin's other fields against CHANNEL_SPEC: refused here rather than cut short by the
      // publisher (nothing is ever trimmed silently). publishReadiness says the same.
      const refusal = textRefusal(item.channel, latest.body as Body, item.title, true);
      if (refusal) throw refusal;
      const x = conn.provider === "X" ? xBooking(item, conn, postText(latest.body as Body), media, sizes) : null;
      target = { boardId: input.boardId ?? null, imageUrl: null, media, links: [], videoUrl: null, videoKey, ...(x && { x }) } satisfies Target;
    }

    const live = await tx.publicationAttempt.findFirst({ where: { contentVersionId: latest.id, connectionId: conn.id, status: LIVE } });
    if (live?.status === "PARTIAL") throw new PublishingError("Part of this story is already posted. Post the rest or mark it done.", 409, "story.partlyPosted");
    if (live) throw new PublishingError(live.status === "PUBLISHED" ? "Already published to this account" : "Already scheduled for this account");

    const a = await tx.publicationAttempt.create({
      data: {
        workspaceId: input.workspaceId, brandId: input.brandId, contentItemId: item.id, contentVersionId: latest.id,
        packageHash: approval.packageHash, connectionId: conn.id, provider: conn.provider,
        target, runAt, createdByUserId: input.userId,
      },
    });
    // Scheduling a story ends its Post by hand. A pin scheduled on another board than planned takes that board as its
    // plan, so its card names the board it goes to (no name given, e.g. an older app: the plan is cleared, not left wrong).
    const boardName = input.boardName?.trim() || null;
    const replan = req.needsBoard && input.boardId !== item.plannedBoardId ? { plannedBoardId: boardName ? input.boardId : null, plannedBoardName: boardName } : {};
    await tx.contentItem.update({ where: { id: item.id }, data: { status: "SCHEDULED", scheduledFor: runAt, ...(story ? { byHand: false } : {}), ...replan } });
    // Booking sets the planned date to the run time: recorded in the date history. The approver hears of a future time
    // someone else chose; Publish now (no runAt) is the post going out, not a new plan, so it sends no notice.
    if (!sameInstant(item.scheduledFor, runAt)) {
      await recordDateChange(tx, {
        workspaceId: input.workspaceId, brandId: input.brandId, userId: input.userId, item, from: item.scheduledFor, to: runAt, source: input.runAt ? "schedule" : "publishNow",
        attemptId: a.id, version: latest.version, approverId: approval.userId, notify: Boolean(input.runAt) && runAt.getTime() > Date.now(),
      });
    }
    await enqueueJob({ type: PUBLISH_JOB, workspaceId: input.workspaceId, brandId: input.brandId, payload: { attemptId: a.id }, runAt, maxAttempts: 1, idempotencyKey: `publish:${a.id}` }, tx);
    return a;
  }, TX);
  return attempt;
}

const RECONNECT_REST = "Nothing more was posted. Reconnect it in Settings → Connections. Then press Post the rest.";
const switchedOffNow = (provider: IntegrationProvider, channel?: ContentChannel) => `${switchedOff(provider, channel)} Nothing was posted. Post it by hand.`;
/** What booking an X post checks besides the rest (over 280 only with X Premium, pictures X takes), and what the booking keeps. */
function xBooking(item: { madeWithAi: boolean | null }, conn: { xTier: string | null }, text: string, media: string[], sizes: ReadonlyMap<string, number>) {
  if (postedLength("X_POST", text) > CAPTION_LIMITS.xMax && !xPremium(conn.xTier)) throw new PublishingError(REFUSE.needsPremium, 409, "x.needsPremium");
  const big = media.findIndex((k) => (sizes.get(k) ?? 0) > X_MAX_PICTURE_BYTES);
  if (big >= 0) throw new PublishingError(`Picture ${big + 1} is too large for X (5 MB at most). Use a smaller one.`, 400, "media.tooLarge");
  return { madeWithAi: media.length > 0 && madeWithAiOf(item, media), cost: xPostCost(text) };
}
/** The sizes of an X draft's pictures, as far as storage tells them; none for other channels. */
async function xPictureSizes(input: { workspaceId: string; brandId: string; itemId: string }): Promise<ReadonlyMap<string, number>> {
  const { item, latest } = await loadItem(input, input.itemId);
  const own = item.channel === "X_POST" && latest ? approvedMedia(item.channel, latest.body).filter((k) => ownMediaKey(input, k)) : [];
  return new Map(await Promise.all(own.map(async (k) => [k, await mediaSize(k).catch(() => 0)] as const)));
}

/**
 * A PUBLISH_PROBLEM notice for whoever booked or owns each post whose booking is gone or didn't go out, one per booking,
 * and for `others`. Only people who can still open the brand. With `cause` the apps show `message` whole.
 */
export async function notifyNotGoingOut(
  db: Prisma.TransactionClient,
  scope: { workspaceId: string; brandId: string },
  bookings: readonly { id: string; contentItemId: string; createdByUserId: string; item: { title: string; ownerId: string | null } }[],
  message: string,
  others: readonly string[] = [],
) {
  if (!bookings.length) return;
  const people = new Set(await alertRecipients(scope, ["brand.read"], db));
  await db.notification.createMany({
    data: bookings.flatMap((a) => [...new Set([a.createdByUserId, a.item.ownerId, ...others])].flatMap((userId) => (userId && people.has(userId) ? [{
      userId, workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "PUBLISH_PROBLEM" as const,
      data: { itemId: a.contentItemId, title: a.item.title, message, cause: "disconnected" },
      dedupeKey: `PUBLISH_PROBLEM:${userId}:${a.contentItemId}:disconnected:${a.id}`,
    }] : []))),
    skipDuplicates: true,
  });
}

/**
 * A booking that failed, isn't confirmed or went out only in part: whoever booked or owns the post and the team's
 * publishers hear why, as nobody may be looking when its time comes. Read from the booking, so it can be called again
 * for one loss; any other status sends nothing. `failed`: other words for a failure. A notice that fails changes nothing.
 */
async function tellPublishOutcome(attemptId: string, failed?: string) {
  try {
    const a = await prisma.publicationAttempt.findFirst({
      where: { id: attemptId, status: { in: ["FAILED", "PENDING_VERIFY", "PARTIAL"] } },
      select: { id: true, workspaceId: true, brandId: true, contentItemId: true, createdByUserId: true, status: true, error: true, createdAt: true, item: { select: { title: true, ownerId: true } } },
    });
    if (!a) return;
    // Sent back since: settled, and tellDecided has taken its lines away.
    if (a.status === "FAILED" && (await prisma.approvalDecision.findFirst({ where: { contentItemId: a.contentItemId, verdict: "CHANGES_REQUESTED", createdAt: { gt: a.createdAt } }, select: { id: true } }))) return;
    const publishers = await keyHolders(prisma, a.workspaceId, a.brandId, ["brand.read", "publish.execute"], { clients: false, activeOnly: true });
    await notifyNotGoingOut(prisma, a, [a], (a.status === "FAILED" && failed) || a.error || "This post didn't go out.", publishers);
  } catch (e) {
    console.error("[notifications] publishing problem not told", attemptId, e);
  }
}

/** beforePublish stopped the post before the platform's final call: nothing was sent. */
class PublishStopped extends Error {}

/** Job handler. Never throws: a retry could double-post, so every outcome is recorded instead, and a problem told. */
export async function executePublication(payload: unknown, lease?: Lease) {
  const told = await runPublication(payload, lease);
  await tellPublishOutcome((payload as { attemptId: string }).attemptId, told || undefined);
}

/** Publishes one booking and records how it ended. Returns other words for the notice, where the reason isn't them. */
async function runPublication(payload: unknown, lease?: Lease): Promise<string | void> {
  const { attemptId, resume } = payload as { attemptId: string; resume?: number };
  // `resume`: a YouTube upload whose job was lost midway, picked up again (onPublishJobLost). It claims the attempt
  // still PUBLISHING with that resume number, so two pick-ups of one loss can't both run.
  const claimed = resume === undefined
    ? await prisma.publicationAttempt.updateMany({ where: { id: attemptId, status: "SCHEDULED" }, data: { status: "PUBLISHING" } })
    : await prisma.publicationAttempt.updateMany({ where: { id: attemptId, status: "PUBLISHING", provider: "YOUTUBE", target: { path: ["youtube", "resumes"], equals: resume } }, data: { updatedAt: new Date() } });
  if (claimed.count !== 1) return; // cancelled, or already handled
  const a = await prisma.publicationAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  let overrideUsed = false;
  // A YouTube upload whose session is kept can be picked up again (youtubeJobLost moves target.youtube.resumes on).
  // From then on the attempt is the pick-up's: every write of this runner also needs its own resume number still
  // there (0 for the first run), so a runner that lost its job but is still going can't settle, save or post over it.
  // Before the session is kept, nothing is picked up again (youtubeJobLost fails it), so the status alone decides.
  let ytRun: number | null = resume ?? null;
  const ours = (): Prisma.PublicationAttemptWhereInput =>
    ({ id: a.id, status: "PUBLISHING", ...(ytRun === null ? {} : { target: { path: ["youtube", "resumes"], equals: ytRun } }) });
  type ItemStatus = "PUBLISHED" | "APPROVED" | "SCHEDULED" | "AWAITING_APPROVAL";
  // Only while still PUBLISHING: a slow worker must not overwrite PENDING_VERIFY or a person's settle (then reschedule).
  const finish = async (status: "PUBLISHED" | "FAILED" | "PENDING_VERIFY", data: Prisma.PublicationAttemptUpdateManyMutationInput, itemStatus: ItemStatus) => {
    await prisma.$transaction(async (tx) => {
      // FAILED: X didn't post it, so it costs nothing, also when the attempt was declared lost meanwhile.
      if (status === "FAILED" && a.provider === "X") await releaseXSpend(tx, a.id);
      const { count } = await tx.publicationAttempt.updateMany({ where: ours(), data: { status, ...data } });
      if (count !== 1) return;
      await tx.contentItem.update({ where: { id: a.contentItemId }, data: { status: itemStatus } });
      await tx.auditEvent.create({
        data: { workspaceId: a.workspaceId, brandId: a.brandId, actorUserId: a.createdByUserId, action: `content.publish.${status.toLowerCase()}`, entityType: "PublicationAttempt", entityId: a.id, metadata: { provider: a.provider, overrideUsed } },
      });
    }, TX);
  };
  // A story records its frames as it goes. Its every write needs the attempt still PUBLISHING: once the lost-job
  // handler has settled it, a worker that is somehow still running can neither post another frame nor overwrite that.
  const storyT = storyTargetOf(a.target);
  let progress: FrameProgress = storyT?.progress ?? [];
  // A story settled with frames out gets its one numbers read queued (story-metrics.ts; it never throws).
  const finishStory = (status: "PUBLISHED" | "PARTIAL" | "FAILED" | "PENDING_VERIFY", data: Prisma.PublicationAttemptUpdateManyMutationInput, itemStatus: ItemStatus, errorCode?: string) =>
    settleStory(status, data, itemStatus, errorCode).then(async () => {
      if (status === "PUBLISHED" || status === "PARTIAL") await enqueueStoryRead(a.id);
    });
  const settleStory = (status: "PUBLISHED" | "PARTIAL" | "FAILED" | "PENDING_VERIFY", data: Prisma.PublicationAttemptUpdateManyMutationInput, itemStatus: ItemStatus, errorCode?: string) =>
    prisma.$transaction(async (tx) => {
      const { errorCode: _old, ...rest } = storyT!;
      const target = { ...rest, progress, ...(errorCode ? { errorCode } : {}) };
      const { count } = await tx.publicationAttempt.updateMany({ where: { id: a.id, status: "PUBLISHING" }, data: { status, ...data, target } });
      if (count !== 1) return;
      await tx.contentItem.update({ where: { id: a.contentItemId }, data: { status: itemStatus } });
      await tx.auditEvent.create({
        data: {
          workspaceId: a.workspaceId, brandId: a.brandId, actorUserId: a.createdByUserId, action: `content.publish.${status.toLowerCase()}`, entityType: "PublicationAttempt", entityId: a.id,
          metadata: { provider: a.provider, overrideUsed, posted: postedCount(progress), total: storyT!.frames },
        },
      });
    }, TX);
  /**
   * Stopped before anything new was sent. A story attempt carrying frames posted earlier (Post the rest) stays PARTIAL
   * and its item SCHEDULED, so Post the rest and Mark as done stay available; otherwise it is a plain FAILED.
   */
  const fail = (error: string, itemStatus: ItemStatus, errorCode?: string) =>
    !storyT ? finish("FAILED", { error }, itemStatus)
    : postedCount(progress) ? finishStory("PARTIAL", { error: `${postedCount(progress)} of ${storyT.frames} frames are posted. ${error}` }, "SCHEDULED", errorCode)
    : finishStory("FAILED", { error }, itemStatus, errorCode);
  // The rest of a Facebook story: its reasons never say nothing was posted, nor to post or publish it again, as that
  // would post the frames that are out twice. Instagram's texts stay as they were.
  const out = a.provider === "META" ? framesOut(a.target) : null;
  const say = (none: string, rest: string) => (out?.posted ? rest : none);

  // Immediately before the platform's irreversible call, the CAS a story makes per frame (save): this attempt must
  // still be PUBLISHING and this runner must still hold its job. Otherwise it was declared lost while the containers
  // processed (releaseState after 10 minutes, onPublishJobLost after a lost lease), and a person may already have said
  // "it didn't post" and booked it again: posting now would post it twice. The CAS also moves updatedAt, so
  // releaseState's 10 minutes start over for the one call left (30 s timeout). The lease must have a minute to spare,
  // longer than that call. A check that fails, or throws (a pool timeout), stops before anything is sent.
  // YouTube runs it before every chunk of its upload.
  const beforePublish = async () => {
    const live = await prisma.$transaction(async (tx) =>
      (!lease || (await holdsLease(tx, lease, 60))) && (await tx.publicationAttempt.updateMany({ where: ours(), data: { updatedAt: new Date() } })).count === 1)
      .catch(() => false);
    if (!live) throw new PublishStopped();
  };
  if (resume !== undefined) return resumeYouTube();

  // Re-check the seal at the moment of posting: an edit after scheduling voids the approval.
  const { item, latest } = await loadItem(a, a.contentItemId);
  const approval = await currentApproval(item.id, latest, item.channel);
  if (!latest || latest.id !== a.contentVersionId || approval?.packageHash !== a.packageHash) {
    await fail(say("The draft changed after approval. Approve the new version, then publish again.", "The draft changed, so the rest can't be posted. Mark the story as done."), "AWAITING_APPROVAL");
    await tellWaiting(a, { id: item.id });
    return;
  }
  // Exactly the approved version's pictures go out, in its order: checked again here for attempts booked before that
  // rule (or carried by a Move), whose target may carry pasted links, other uploads, a subset or another order.
  // Nothing has been sent yet. A channel switched off says so instead (below, once the products are checked).
  const off = (await channelsOff(a.workspaceId))(a.provider, item.channel);
  if (!storyT) {
    const t = a.target as Target;
    // The video too: never a link (attempts booked before that rule may carry one), and a reel's must be the one its
    // approved draft names, still a verified clip of this brand for a non-Studio reel.
    const reel = isReelChannel(item.channel) && !off;
    const approvedVideo = reel ? ((latest.body as { videoKey?: string }).videoKey ?? null) : null;
    const clip = reel && !item.studio ? await clipProblem(prisma, a, approvedVideo, item.channel) : null;
    if (t.videoUrl || (reel && (!approvedVideo || t.videoKey !== approvedVideo || clip?.code === "reel.videoUnknown"))) {
      await fail("This post's video isn't the approved draft's. Nothing was posted. Add the video to the post as a new draft, approve it, then publish again.", "APPROVED");
      return;
    }
    if (clip) {
      await fail(`${clip.message} Nothing was posted. Add another video to the post as a new draft, approve it, then publish again.`, "APPROVED");
      return;
    }
    if (t.links?.length || t.imageUrl || !sameList(t.media ?? [], approvedMedia(item.channel, latest.body))) {
      await fail("This post's pictures aren't the approved draft's. Nothing was posted. Add them to the post as a new draft, approve it, then publish again.", "APPROVED");
      return;
    }
  }
  overrideUsed = overrideOf(approval.productOverride) !== null;
  // Products and the offer are checked again at the moment of posting (stock, prices, an offer that ended or changed).
  // Nothing has been sent, so a refusal or an error here is a plain FAILED, never PENDING_VERIFY.
  let refusal: string | null;
  try {
    const refused = (await productGate(prisma, a, { latest, approval, at: new Date() })).find((i) => i.refuses);
    refusal = refused ? `${refused.message.replace(/\.$/, "")}. ${say("Nothing was posted.", "Nothing more was posted. Fix that first. Then press Post the rest.")}` : null;
  } catch {
    refusal = `Couldn't check the linked products. ${say("Nothing was posted. Try again.", "Nothing more was posted. Wait a moment. Then press Post the rest.")}`;
  }
  if (refusal) {
    await fail(refusal, "APPROVED");
    return;
  }
  if (off) {
    const rest = out?.posted ? restSwitchedOff(out) : null;
    if (rest) await finishStory("PARTIAL", { error: rest }, "SCHEDULED");
    else await fail(switchedOffNow(a.provider, item.channel), "APPROVED");
    return postedCount(progress) ? undefined : "Posting to this channel was switched off, so this post didn't go out. Nothing was posted. Post it by hand.";
  }
  const conn = await prisma.integrationConnection.findFirst({ where: { id: a.connectionId, status: "ACTIVE" } });
  const publisher = PUBLISHERS[a.provider];
  if (!conn?.encryptedCredentials || !publisher) {
    await fail(`The account was disconnected or needs reconnecting. ${say("Reconnect it in Settings → Connections, then publish again.", RECONNECT_REST)}`, "APPROVED");
    return;
  }
  // Refresh an expiring token before posting. Nothing has been sent yet, so any failure here is safe to retry.
  // Ceiling: publishing has one try (runner.ts), so a post taken by a server that lacks the provider's app keys fails for
  // good, though another server could have sent it; the account isn't marked. Upgrade: hand the job back, a limited
  // number of times, on CredentialsUnavailable.
  let token: string;
  try {
    token = await accessToken(conn);
  } catch (e) {
    const error = e instanceof ReconnectNeeded
      ? `${conn.displayName}'s access expired. ${say("Reconnect it in Settings → Connections, then publish again.", RECONNECT_REST)}`
      : `Couldn't reach the platform to refresh the account's access. ${say("Nothing was posted. Try again.", "Nothing more was posted. Wait a moment. Then press Post the rest.")}`;
    await fail(error, "APPROVED");
    return;
  }
  if (storyT) {
    await publishStory();
    return;
  }
  const body = latest.body as Body;
  const target = a.target as Target;
  const profile = await prisma.brandProfile.findFirst({ where: { brandId: a.brandId }, select: { websiteUrl: true } });
  // A YouTube video is read from storage a chunk at a time (never a link: YouTube takes the bytes). A file that has gone
  // missing stops it here, before anything is sent. Its upload session is kept (encrypted) on the attempt before the
  // first chunk, so a job lost midway is picked up again where YouTube stopped (onPublishJobLost) instead of restarting.
  let youtube: YouTubeUpload | undefined;
  if (a.provider === "YOUTUBE") {
    const y = await youtubePayload(body, target);
    if (!y) {
      await fail("The post's video couldn't be read from storage. Nothing was posted. Try again, or make the post again from its video.", "APPROVED");
      return;
    }
    youtube = { ...y, session: { save: saveSession }, access: youtubeAccess(conn.id, (t) => { token = t; }) };
  }
  // A non-Studio reel's video must be in storage before the platform is asked to fetch it: a signed link is made for any
  // key, so a missing file would only show as the platform's refusal. Missing: stop, nothing sent, someone attaches it again.
  if (isReelChannel(item.channel) && !item.studio && target.videoKey) {
    const stored = await mediaExists(target.videoKey).catch(() => null);
    if (!stored) {
      await fail(stored === false ? "The approved video is missing from storage. Nothing was posted. Add the video to the post again as a new draft, approve it, then publish again." : "Couldn't check the approved video in storage. Nothing was posted. Try again.", "APPROVED");
      return;
    }
  }
  // The text fields exactly as the Post Preview shows them (shared/publish-content.ts).
  const content = publishContent({ channel: item.channel, body, itemTitle: item.title, websiteUrl: profile?.websiteUrl });
  // X's cost is kept first, then the check every post makes: whatever stops it from here on gives the cost back (finish).
  // Asked again here: X taken from the workspace (or switched off) meanwhile stops the spending at once.
  const beforeX = async () => {
    if ((await channelsOff(a.workspaceId).catch(() => { throw new PublishStopped(); }))("X")) throw new PublishRefused(switchedOffNow("X"));
    const kept = await reserveXSpend(a, xPostCost(content.text)).catch(() => null);
    if (kept === null) throw new PublishStopped();
    if (!kept) throw new PublishRefused(xLimitReached(), undefined, "x.monthLimit");
    await beforePublish();
  };
  const forX = () => ({
    pictures: (target.media ?? []).map((k) => () => getMediaBytes(k, X_MAX_PICTURE_BYTES)),
    beforePublish: beforeX,
    x: { attemptId: a.id, madeWithAi: target.x?.madeWithAi ?? madeWithAiOf(item, target.media ?? []), renew: async (refused: string) => (token = await xAccessToken(conn, { refused })) },
  });
  await deliver(conn, () => token, async () => {
    // Uploads are private: the platform gets a link valid for an hour, made at the moment of posting.
    const images = [...(await Promise.all((target.media ?? []).map((k) => signedMediaUrl(k, 3600)))), ...(target.links ?? (target.imageUrl ? [target.imageUrl] : []))];
    return publisher(
      { ...payloadText(content), channel: item.channel, imageUrl: images[0] ?? null, imageUrls: images, videoUrl: youtube || !target.videoKey ? null : await signedMediaUrl(target.videoKey, 3600), boardId: target.boardId, beforePublish, youtube, ...(a.provider === "LINKEDIN" && { pictures: (target.media ?? []).map((k) => () => getMediaBytes(k, MAX_PICTURE_BYTES)) }), ...(a.provider === "X" && forX()) },
      { id: conn.externalAccountId, token },
    );
  });

  /** The platform call and its outcome, for every post but a story (and for a YouTube upload picked up again). `used`: the last token it was made with. */
  async function deliver(conn: { id: string; displayName: string }, used: () => string, run: () => Promise<{ externalId: string; externalUrl: string | null }>) {
  try {
    const res = await run();
    await finish("PUBLISHED", { externalId: res.externalId, externalUrl: safeHttpUrl(res.externalUrl)?.href ?? null, publishedAt: new Date(), error: null }, "PUBLISHED");
    if (a.provider === "X") await endFault("x-credits");
  } catch (e) {
    // Nothing was sent. Still PUBLISHING (a lease that is late or lost, or a database error): FAILED, back to APPROVED,
    // so it isn't left for releaseState to call "check the account". Already settled or declared lost: the CAS in
    // finish leaves that as it is.
    if (e instanceof PublishStopped) return void (await finish("FAILED", { error: "Publishing stopped before posting. Nothing was posted. Try again." }, "APPROVED"));
    // A refusal: in plain words when it is of a kind (with its code: never a YouTube attempt's, so a.target is still the
    // row's; only a YouTube upload rewrites it midway), else the platform's text, Meta's ids masked.
    const { message, code: kindCode } = await settleRefusal(a, conn, e, used());
    const code = kindCode ?? (e instanceof PublishRefused ? e.code : undefined);
    if (e instanceof PublishRefused) await finish("FAILED", { error: message, ...(code ? { target: { ...(a.target as object), errorCode: code } } : {}) }, "APPROVED");
    else await finish("PENDING_VERIFY", { error: `We couldn't confirm whether it posted (${message}). Check the account before trying again.` }, "SCHEDULED");
    if (code === "x.paused") await reportFault("x-credits"); // once the result is kept
  }
  }

  /** Keeps the YouTube upload session on the attempt (encrypted: it is a capability), before any byte is sent. */
  async function saveSession(url: string) {
    const target = { ...(a.target as object), youtube: { session: encryptCredentials(url), resumes: 0 } satisfies YouTubeProgress };
    const { count } = await prisma.publicationAttempt.updateMany({ where: ours(), data: { target } });
    if (count !== 1) throw new PublishStopped();
    ytRun = 0;
  }

  /**
   * A YouTube upload whose job was lost midway (a crash, a deploy, a lost lease), picked up again: the same upload
   * session, so it can only ever make the one video. The session says how far it got (or that it is done); the upload
   * goes on from there. Nothing here can tell whether the video is already out until the session answers, so anything
   * that stops it first leaves the attempt for a person to check, never "nothing was posted".
   */
  async function resumeYouTube() {
    const unsure = (why: string) => finish("PENDING_VERIFY", { error: `Publishing stopped midway and couldn't be picked up again (${why}). Check the channel before trying again.` }, "SCHEDULED");
    const target = a.target as Target & { youtube?: YouTubeProgress };
    const progress = target.youtube;
    const version = await prisma.contentVersion.findUnique({ where: { id: a.contentVersionId }, select: { body: true } });
    const conn = await prisma.integrationConnection.findFirst({ where: { id: a.connectionId, status: "ACTIVE" } });
    if (!progress || !version || !conn?.encryptedCredentials) return void (await unsure("the account or the post changed"));
    let token: string;
    let resumeFrom: string;
    try {
      token = await accessToken(conn);
      resumeFrom = decryptCredentials<string>(progress.session);
    } catch {
      return void (await unsure("the account's access couldn't be refreshed"));
    }
    const y = await youtubePayload(version.body as Body, target);
    if (!y) return void (await unsure("the video couldn't be read from storage"));
    await deliver(conn, () => token, () =>
      PUBLISHERS.YOUTUBE!(
        { text: "", title: "", altText: "", link: null, imageUrl: null, imageUrls: [], videoUrl: null, boardId: null, beforePublish, youtube: { ...y, session: { resumeFrom }, access: youtubeAccess(conn.id, (t) => { token = t; }) } },
        { id: conn.externalAccountId, token },
      ),
    );
  }

  /**
   * A story, Instagram's or a Facebook Page's (spec "Going out"): on Instagram the account's daily limit must have room
   * for every frame still to post, then the publisher makes every container (nothing public) and publishes them in
   * order, frame by frame. A frame is recorded "publishing" before its publish call and "published" with its media id
   * after it, so whatever stops us, we know which frames are out and the one we can't be sure of.
   * ponytail: a story holds one of the worker's four job slots until its last frame is out, so many stories booked for
   * the same minute go out one after another, some late. A job per frame if brands do that.
   */
  async function publishStory() {
    const st = storyT!;
    const instagram = a.provider === "INSTAGRAM";
    let frames: ReturnType<typeof readyFrames>;
    let todo: number[];
    try {
      frames = readyFrames(latest!.body);
      if (frames.length !== st.frames) throw new PublishingError("The story's frames changed. Nothing was posted.", 409, "story.framesNotReady");
      todo = nextFramesToPublish(st.frames, progress);
    } catch (e) {
      await fail(say(e instanceof Error ? e.message : "The frames aren't ready. Nothing was posted.", "The story's frames changed, so the rest can't be posted. Mark the story as done."), "APPROVED", e instanceof PublishingError ? e.code : "story.unconfirmed");
      return;
    }
    const account = { id: conn!.externalAccountId, token };
    if (instagram && !(await roomToday())) return;
    const save = async (next: FrameProgress) => {
      const { count } = await prisma.publicationAttempt.updateMany({ where: { id: a.id, status: "PUBLISHING" }, data: { target: { ...st, progress: next } } });
      if (count !== 1) throw new Error("Publishing was stopped");
    };
    try {
      // Signed just before the containers are made (all at once), valid an hour.
      const urls = await Promise.all(frames.map((f, i) => (todo.includes(i) ? signedMediaUrl(f.renderedKey, 3600) : "")));
      const res = await publisher!(
        {
          text: "", title: item.title, altText: "", link: null, imageUrl: null, imageUrls: [], videoUrl: null, boardId: null, channel: item.channel,
          story: {
            frames: frames.map((f, i) => ({ url: urls[i], kind: /\.mp4$/i.test(f.renderedKey) ? "video" : "photo" })),
            skip: frames.map((_, i) => i).filter((i) => !todo.includes(i)),
            // Kept in memory only once stored: if storing fails, the publish call isn't made.
            onPublishing: async (i) => {
              const next = withFrame(progress, i, { state: "publishing" });
              await save(next);
              progress = next;
            },
            // It is out whether or not storing works: kept in memory first.
            onPublished: async (i, mediaId) => {
              progress = withFrame(progress, i, { state: "published", mediaId, at: new Date().toISOString() });
              await save(progress);
            },
          },
        },
        account,
      );
      if (attemptOutcome(st.frames, progress) !== "PUBLISHED") throw new Error("Not every frame was posted");
      // Both describe frame 1: its link comes with the result when this attempt posted it, else it is asked for.
      const first = progress.find((f) => f.i === 0)?.mediaId ?? res.externalId;
      const link = res.externalId === first ? res.externalUrl : instagram ? await instagramPermalink(first, account).catch(() => null) : null;
      await finishStory("PUBLISHED", { externalId: first, externalUrl: safeHttpUrl(link)?.href ?? null, publishedAt: new Date(), error: null }, "PUBLISHED");
    } catch (e) {
      // A non-business account's refusal keeps its own answer (BUSINESS_ONLY below), whatever its error code; any other
      // is settled as a post's (settleRefusal: plain words for a kind, else Meta's ids masked).
      const raw = e instanceof Error ? e.message.slice(0, 300) : "Unknown error";
      const business = instagram && e instanceof PublishRefused && NOT_BUSINESS.test(raw);
      const settled = business ? { message: scrubRefusal(a.provider, raw), code: null } : await settleRefusal(a, conn!, e, token);
      const inFlight = progress.find((f) => f.state === "publishing");
      // A publish call whose answer we didn't get: that frame may be out. A person checks it (settleFrame).
      if (inFlight && !(e instanceof PublishRefused)) {
        await finishStory("PENDING_VERIFY", { error: unconfirmedMessage(progress) }, "SCHEDULED");
        return;
      }
      // The platform refused that frame's publish: it isn't out.
      if (inFlight) progress = withFrame(progress, inFlight.i, { state: "not-posted" });
      const posted = postedCount(progress);
      const msg = !instagram && posted ? settled.message.replace("Nothing was posted", "Nothing more was posted") : settled.message;
      if (!posted && business) await fail(BUSINESS_ONLY, "APPROVED", "story.businessOnly");
      // A refusal of a kind keeps its code, partly posted or not, so the apps offer Reconnect.
      else await fail(posted ? `The next frame wasn't posted (${msg}).` : msg, "APPROVED", settled.code ?? (posted ? "story.partlyPosted" : "story.refused"));
    }

    /** Whether the account may still post every frame today; when not, or Instagram won't say, the story stops here. */
    async function roomToday() {
      let room: number;
      let duration: number;
      try {
        const limit = await instagramPublishingLimit(account);
        room = publishingLimitRoom(limit);
        duration = limit.config.quota_duration;
      } catch (e) {
        const msg = e instanceof Error ? e.message : "";
        if (e instanceof PublishRefused && NOT_BUSINESS.test(msg)) await fail(BUSINESS_ONLY, "APPROVED", "story.businessOnly");
        else if (refusalKind(a.provider, e)) {
          const r = await settleRefusal(a, conn!, e, token);
          await fail(r.message, "APPROVED", r.code!);
        }
        else await fail("Couldn't read Instagram's daily limit. Nothing was posted. Try again.", "APPROVED", "story.limitUnknown");
        return false;
      }
      if (room < todo.length) {
        // A rolling 24 h window, and Instagram doesn't say when each use drops out: after one full window there is room.
        // In the brand's zone, named (UTC when it has none), as the apps show every brand time.
        const after = zonedText(new Date(Date.now() + duration * 1000), (await brandZone(a)).timeZone);
        await fail(`Instagram's daily limit leaves room for ${room} of ${todo.length} frames. Try after ${after}.`, "APPROVED", "story.dailyLimit");
        return false;
      }
      return true;
    }
  }
}

/**
 * The publish job died mid-run (timeout, crash) or lost its lease, and won't be retried: whatever is still PUBLISHING
 * may or may not have posted, so a person checks the account. A runner still going finds this at its beforePublish
 * (or its next story frame) and stops.
 * A job that died before it claimed its attempt left it SCHEDULED, with no job left to run it: nothing was sent, so it
 * fails like a refusal before posting (a story with frames already out goes back to PARTIAL).
 * Told in every case: the process may have stopped after its booking was settled and before anybody heard.
 */
export async function onPublishJobLost(payload: unknown) {
  await settleLostJob(payload);
  await tellPublishOutcome((payload as { attemptId: string }).attemptId);
}

async function settleLostJob(payload: unknown) {
  const { attemptId, resume } = payload as { attemptId: string; resume?: number };
  const a = await prisma.publicationAttempt.findFirst({ where: { id: attemptId, status: { in: ["SCHEDULED", "PUBLISHING"] } } });
  if (a?.status === "SCHEDULED") return publishNeverStarted(a);
  if (storyTargetOf(a?.target)) return storyJobLost(attemptId);
  if (a?.provider === "YOUTUBE" && (await youtubeJobLost(a, resume ?? 0))) return;
  await prisma.publicationAttempt.updateMany({
    where: { id: attemptId, status: "PUBLISHING" },
    data: { status: "PENDING_VERIFY", error: "Publishing stopped midway. Check the account before trying again." },
  });
}

/**
 * A YouTube upload's job stopped midway. With its session kept, it is picked up again (a new job, `resume`), up to
 * YOUTUBE_RESUMES times: the same session can only make one video, so this never double-posts. The resume number is
 * moved in the same transaction as the job is queued, and only from the lost job's own number (`lost`: 0 for the first
 * run, n for pick-up n), so handling one loss twice queues one job. Past the limit:
 * false, and the caller leaves it for a person to check. No session yet: no byte was sent (it is kept before the first
 * chunk), so nothing was posted.
 */
async function youtubeJobLost(a: Prisma.PublicationAttemptGetPayload<object>, lost: number): Promise<boolean> {
  if (a.status !== "PUBLISHING") return false;
  const y = youtubeProgressOf(a.target);
  if (!y) {
    const failed = await prisma.$transaction(async (tx) => {
      const { count } = await tx.publicationAttempt.updateMany({ where: { id: a.id, status: "PUBLISHING", updatedAt: a.updatedAt }, data: { status: "FAILED", error: "Publishing stopped before the upload began. Nothing was posted. Publish it again." } });
      if (count !== 1) return false;
      await tx.contentItem.update({ where: { id: a.contentItemId }, data: { status: "APPROVED" } });
      await tx.auditEvent.create({
        data: { workspaceId: a.workspaceId, brandId: a.brandId, actorUserId: a.createdByUserId, action: "content.publish.failed", entityType: "PublicationAttempt", entityId: a.id, metadata: { provider: a.provider, lost: true, started: false } },
      });
      return true;
    }, TX);
    if (failed) return true;
    // The attempt moved since it was read: the runner may have kept its session in between, so the upload may have
    // begun and only a pick-up can finish it. Read once more: with a session, as above; without one (a runner still
    // going refreshed updatedAt, or it settled), it is left to that runner.
    const now = await prisma.publicationAttempt.findFirst({ where: { id: a.id, status: "PUBLISHING" } });
    return now && youtubeProgressOf(now.target) ? youtubeJobLost(now, lost) : true;
  }
  if (y.resumes !== lost) return true; // this loss was already handled: its pick-up is queued or running
  if (y.resumes >= YOUTUBE_RESUMES) return false;
  const next = y.resumes + 1;
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.publicationAttempt.updateMany({
      where: { id: a.id, status: "PUBLISHING", target: { path: ["youtube", "resumes"], equals: y.resumes } },
      data: { target: { ...(a.target as object), youtube: { ...y, resumes: next } } },
    });
    if (count !== 1) return;
    await enqueueJob({ type: PUBLISH_JOB, workspaceId: a.workspaceId, brandId: a.brandId, payload: { attemptId: a.id, resume: next }, runAt: new Date(), maxAttempts: 1, idempotencyKey: `publish:${a.id}:resume:${next}` }, tx);
  }, TX);
  return true;
}

async function publishNeverStarted(a: Prisma.PublicationAttemptGetPayload<object>) {
  const st = storyTargetOf(a.target);
  const posted = st ? postedCount(st.progress) : 0;
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.publicationAttempt.updateMany({
      where: { id: a.id, status: "SCHEDULED" },
      data: posted ? { status: "PARTIAL", error: `${posted} of ${st!.frames} frames are posted. Posting the rest didn't start.` } : { status: "FAILED", error: "Publishing didn't start. Nothing was posted. Publish it again." },
    });
    if (count !== 1) return;
    if (!posted) await tx.contentItem.update({ where: { id: a.contentItemId }, data: { status: "APPROVED" } });
    await tx.auditEvent.create({
      data: { workspaceId: a.workspaceId, brandId: a.brandId, actorUserId: a.createdByUserId, action: `content.publish.${posted ? "partial" : "failed"}`, entityType: "PublicationAttempt", entityId: a.id, metadata: { provider: a.provider, lost: true, started: false } },
    });
  }, TX);
  if (posted) await enqueueStoryRead(a.id);
}

/**
 * A story's job stopped mid-run. A frame recorded "publishing" may be out: PENDING_VERIFY naming it. Without one, no
 * publish call was in flight (each is recorded first, and every later write needs the attempt still PUBLISHING), so the
 * frames recorded are exactly what's out: PUBLISHED, PARTIAL, or FAILED when none are.
 * The row is locked and read inside the transaction, and the status written from that same read: a worker that is
 * somehow still running waits on the lock to store its next frame, then finds the attempt no longer PUBLISHING.
 */
async function storyJobLost(attemptId: string) {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "PublicationAttempt" WHERE "id" = ${attemptId} FOR UPDATE`;
    const a = await tx.publicationAttempt.findFirst({ where: { id: attemptId, status: "PUBLISHING" } });
    const st = storyTargetOf(a?.target);
    if (!a || !st) return;
    const unsure = st.progress.some((f) => f.state === "publishing");
    const posted = postedCount(st.progress);
    const outcome = attemptOutcome(st.frames, st.progress);
    const status = unsure ? "PENDING_VERIFY" : outcome;
    const error = unsure ? unconfirmedMessage(st.progress) : outcome === "PUBLISHED" ? null : `Publishing stopped midway. ${posted ? `${posted} of ${st.frames} frames are posted.` : "Nothing was posted."}`;
    const done = status === "PUBLISHED" ? { publishedAt: new Date(), externalId: st.progress.find((f) => f.i === 0)?.mediaId ?? null, externalUrl: null } : {};
    const { count } = await tx.publicationAttempt.updateMany({ where: { id: a.id, status: "PUBLISHING" }, data: { status, error, ...done } });
    if (count !== 1) return;
    await tx.contentItem.update({ where: { id: a.contentItemId }, data: { status: status === "FAILED" ? "APPROVED" : status === "PUBLISHED" ? "PUBLISHED" : "SCHEDULED" } });
    await tx.auditEvent.create({
      data: { workspaceId: a.workspaceId, brandId: a.brandId, actorUserId: a.createdByUserId, action: `content.publish.${status.toLowerCase()}`, entityType: "PublicationAttempt", entityId: a.id, metadata: { lost: true, posted, total: st.frames } },
    });
  }, TX);
  // Settled PUBLISHED or PARTIAL: its numbers read (enqueueStoryRead reads the attempt's status back and skips others).
  await enqueueStoryRead(attemptId);
}

/**
 * Take a booking off the schedule, under the post's lock; the caller sets the post's status. False when it is no longer
 * scheduled: the worker's claim (executePublication) takes no lock, so this compare-and-set is the fence against it.
 */
async function cancelBooking(tx: Prisma.TransactionClient, a: PublicationAttempt, userId: string, to: "CANCELLED" | "PARTIAL" = "CANCELLED", metadata: Prisma.InputJsonObject = {}) {
  const { count } = await tx.publicationAttempt.updateMany({ where: { id: a.id, status: "SCHEDULED" }, data: { status: to } });
  if (count !== 1) return false;
  // Its job, if not yet picked up, is retired with it (as Move does); one already picked up finds the attempt no longer
  // SCHEDULED and posts nothing.
  await tx.job.updateMany({ where: { idempotencyKey: `publish:${a.id}`, status: "PENDING" }, data: { status: "COMPLETED", lastError: "Cancelled", updatedAt: new Date() } });
  await tx.auditEvent.create({ data: { workspaceId: a.workspaceId, brandId: a.brandId, actorUserId: userId, action: "content.publish.cancel", entityType: "PublicationAttempt", entityId: a.id, metadata } });
  return true;
}

/** Cancel a scheduled post, or settle a PENDING_VERIFY one after someone looked at the account. */
export async function settlePublication(input: {
  workspaceId: string;
  brandId: string;
  userId: string;
  attemptId: string;
  action: "cancel" | "posted" | "not-posted";
  url?: string;
  /** When given, the attempt must belong to this content item (the one in the URL). */
  itemId?: string;
}) {
  const to = input.action === "posted" ? "PUBLISHED" : "FAILED";
  const where = { id: input.attemptId, workspaceId: input.workspaceId, brandId: input.brandId, ...(input.itemId ? { contentItemId: input.itemId } : {}) };
  // Read once outside only to learn the post to lock; everything below is decided on the row read under the lock.
  const found = await prisma.publicationAttempt.findFirst({ where, select: { contentItemId: true } });
  if (!found) throw new PublishingError("Not found", 404);
  // One transaction under the post's lock (as Move and scheduling take it): the attempt, the post's status and the audit
  // row are written together or not at all, so a failure halfway can't leave a post SCHEDULED with nothing booked.
  await prisma.$transaction(async (tx) => {
    await lock(tx, found.contentItemId);
    const a = await tx.publicationAttempt.findFirst({ where });
    if (!a) throw new PublishingError("Not found", 404);
    const st = storyTargetOf(a.target);
    // A story is settled frame by frame (settleFrame): "it didn't post" could otherwise let posted frames go out again.
    if (st && input.action !== "cancel") throw new PublishingError("Say whether the unconfirmed frame appeared", 409, "story.settleFrame");
    if (input.action === "cancel") {
      // Cancelling Post the rest goes back to the partly posted story, not to an approved one that could post every frame again.
      const posted = st ? postedCount(st.progress) : 0;
      if (!(await cancelBooking(tx, a, input.userId, posted ? "PARTIAL" : "CANCELLED", posted ? { posted, total: st!.frames } : {}))) throw new PublishingError("It's no longer scheduled");
      if (!posted) await tx.contentItem.update({ where: { id: a.contentItemId }, data: { status: "APPROVED" } });
      return;
    }
    const externalUrl = input.url ? safeHttpUrl(input.url)?.href ?? null : null;
    const { count } = await tx.publicationAttempt.updateMany({
      where: { id: a.id, status: "PENDING_VERIFY" },
      data: { status: to, ...(to === "PUBLISHED" ? { publishedAt: new Date(), externalUrl, error: null } : {}), ...(to === "FAILED" ? { error: "Checked: it didn't post. You can publish again." } : {}) },
    });
    if (count !== 1) throw new PublishingError("This was already settled");
    if (input.action === "not-posted") await releaseXSpend(tx, a.id); // a person looked: X didn't post it, so it costs nothing
    await tx.contentItem.update({ where: { id: a.contentItemId }, data: { status: to === "PUBLISHED" ? "PUBLISHED" : "APPROVED" } });
    await tx.auditEvent.create({
      data: { workspaceId: a.workspaceId, brandId: a.brandId, actorUserId: input.userId, action: `content.publish.${input.action}`, entityType: "PublicationAttempt", entityId: a.id, metadata: {} },
    });
  }, TX);
}

type AttemptRef = { workspaceId: string; brandId: string; userId: string; itemId: string; attemptId: string };

/** The item's story attempt, scoped to the brand and the item; 404 otherwise. Call under the item's lock. */
async function storyAttempt(tx: Prisma.TransactionClient, input: AttemptRef) {
  const a = await tx.publicationAttempt.findFirst({ where: { id: input.attemptId, workspaceId: input.workspaceId, brandId: input.brandId, contentItemId: input.itemId } });
  const st = storyTargetOf(a?.target);
  if (!a || !st) throw new PublishingError("Not found", 404);
  return { a, st };
}
const audit = (tx: Prisma.TransactionClient, input: AttemptRef, action: string, entityId: string, metadata: Prisma.InputJsonValue) =>
  tx.auditEvent.create({ data: { workspaceId: input.workspaceId, brandId: input.brandId, actorUserId: input.userId, action, entityType: "PublicationAttempt", entityId, metadata } });

/**
 * A person looked at the account: did the unconfirmed frame (0-based) appear? The attempt becomes PUBLISHED when that
 * was the last frame missing, PARTIAL when some are out, FAILED (item back to APPROVED) when none are.
 */
export async function settleFrame(input: AttemptRef & { frame: number; appeared: boolean }) {
  return prisma.$transaction(async (tx) => {
    await lock(tx, input.itemId);
    const { a, st } = await storyAttempt(tx, input);
    if (a.status !== "PENDING_VERIFY" || !st.progress.some((f) => f.i === input.frame && f.state === "publishing")) {
      throw new PublishingError("This frame was already settled. Reload the story.", 409, "story.alreadyHandled");
    }
    const progress = settleStoryFrame(st.progress, input.frame, input.appeared);
    const status = attemptOutcome(st.frames, progress);
    const posted = postedCount(progress);
    const { count } = await tx.publicationAttempt.updateMany({
      where: { id: a.id, status: "PENDING_VERIFY" },
      data: {
        status, target: { ...st, progress },
        // Frame 1's id; its link isn't known here (no token), so none rather than another frame's.
        ...(status === "PUBLISHED" ? { publishedAt: new Date(), externalId: progress.find((f) => f.i === 0)?.mediaId ?? a.externalId, externalUrl: null, error: null } : {}),
        ...(status === "PARTIAL" ? { error: `${posted} of ${st.frames} frames are posted.` } : {}),
        ...(status === "FAILED" ? { error: "Checked: it didn't post. You can publish again." } : {}),
      },
    });
    if (count !== 1) throw new PublishingError("This frame was already settled. Reload the story.", 409, "story.alreadyHandled");
    await tx.contentItem.update({ where: { id: a.contentItemId }, data: { status: status === "PUBLISHED" ? "PUBLISHED" : status === "PARTIAL" ? "SCHEDULED" : "APPROVED" } });
    await audit(tx, input, "content.publish.settle-frame", a.id, { frame: input.frame + 1, appeared: input.appeared, posted, total: st.frames });
  }, TX).then(() => enqueueStoryRead(input.attemptId).then(() => undefined));
}

/**
 * Post the rest of a partly posted story: a new attempt carrying the frames that are out, which posts only the others
 * after the usual seal and product gate (executePublication). One PARTIAL attempt makes at most one: the first call
 * moves it to CANCELLED, so a second tap gets `story.alreadyHandled`. Frames over 24 h old have expired on Instagram:
 * the person confirms first.
 */
export async function postRest(input: AttemptRef & { confirm?: boolean }) {
  return prisma.$transaction(async (tx) => {
    await lock(tx, input.itemId);
    const { a, st } = await storyAttempt(tx, input);
    if (a.status !== "PARTIAL") throw new PublishingError("This was already handled. Reload the story.", 409, "story.alreadyHandled");
    if (a.provider === "META" && offByItself(a.workspaceId, "FACEBOOK_STORY")) throw new PublishingError(restSwitchedOff({ posted: postedCount(st.progress), total: st.frames }), 409, "channel.off");
    const expired = expiredFrames(st.progress, new Date());
    if (expired > 0 && !input.confirm) {
      const left = st.frames - postedCount(st.progress);
      throw new PublishingError(`${expired === 1 ? "Frame 1 has" : `Frames 1–${expired} have`} expired. Posting the rest makes a story of ${left} frame${left === 1 ? "" : "s"}.`, 409, "story.expiredConfirm", { expiredFrames: expired, remainingFrames: left });
    }
    const { count } = await tx.publicationAttempt.updateMany({ where: { id: a.id, status: "PARTIAL" }, data: { status: "CANCELLED" } });
    if (count !== 1) throw new PublishingError("This was already handled. Reload the story.", 409, "story.alreadyHandled");
    const progress = st.progress.filter((f) => f.state === "published");
    const runAt = new Date();
    const next = await tx.publicationAttempt.create({
      data: {
        workspaceId: a.workspaceId, brandId: a.brandId, contentItemId: a.contentItemId, contentVersionId: a.contentVersionId, packageHash: a.packageHash,
        connectionId: a.connectionId, provider: a.provider, target: { story: true, frames: st.frames, progress } satisfies StoryTarget, runAt, createdByUserId: input.userId,
      },
    });
    await enqueueJob({ type: PUBLISH_JOB, workspaceId: a.workspaceId, brandId: a.brandId, payload: { attemptId: next.id }, runAt, maxAttempts: 1, idempotencyKey: `publish:${next.id}` }, tx);
    await audit(tx, input, "content.publish.post-rest", next.id, { from: a.id, posted: progress.length, total: st.frames, expired });
    return next;
  }, TX);
}

/** Leave a partly posted story as it is: the item counts as published, and the audit says how many frames went out. */
export async function markDone(input: AttemptRef) {
  return prisma.$transaction(async (tx) => {
    await lock(tx, input.itemId);
    const { a, st } = await storyAttempt(tx, input);
    const { count } = await tx.publicationAttempt.updateMany({ where: { id: a.id, status: "PARTIAL" }, data: { status: "CANCELLED" } });
    if (count !== 1) throw new PublishingError("This was already handled. Reload the story.", 409, "story.alreadyHandled");
    await tx.contentItem.update({ where: { id: a.contentItemId }, data: { status: "PUBLISHED" } });
    await audit(tx, input, "content.publish.partial-done", a.id, { posted: postedCount(st.progress), total: st.frames });
  }, TX);
}

/** Everything the post view needs: history, whether approval still holds, and where it can go. */
/** A YouTube post's or non-Studio reel's video as a signed link; null when it has none or storage can't sign it. */
async function draftVideoUrl(scope: { workspaceId: string; brandId: string }, body: unknown) {
  const key = (body as { videoKey?: unknown } | undefined)?.videoKey;
  return typeof key === "string" && ownVideoKey(scope, key) ? signedMediaUrl(key, 3600).catch(() => null) : null;
}

/**
 * `perms`: the caller's brand permissions. Someone without a name shows as their email's local part to people who
 * manage the project, else as "A team member"; the accounts to publish to go only to people who publish.
 */
/** `userId`: the person viewing, for approveRefusal (none: no refusal is worked out). `clientReviewer`: they review as the client, who isn't offered a blocked draft. */
/** A platform as people name it (the approver's summary line: "on Instagram @account"). */
const PLATFORM_NAME: Partial<Record<IntegrationProvider, string>> & Record<"META" | "INSTAGRAM" | "THREADS" | "PINTEREST" | "YOUTUBE" | "LINKEDIN" | "X", string> = { META: "Facebook", INSTAGRAM: "Instagram", THREADS: "Threads", PINTEREST: "Pinterest", YOUTUBE: "YouTube", LINKEDIN: "LinkedIn", X: "X" };

export async function releaseState(scope: { workspaceId: string; brandId: string; clientReviewer?: boolean }, itemId: string, perms: ReadonlySet<string>, userId?: string, /** `group: false`: leave `alsoOn` empty, for a reader that shows none (its read scans the brand's posts). */ { group = true } = {}) {
  const { item, latest } = await loadItem(scope, itemId);
  const standing = await draftStanding(prisma, item, latest);
  // A blocked agent draft the team can decide on (approve anyway, send back, reject).
  const blocked = standing.blocked && !scope.clientReviewer;
  const [decisions, attempts, approval, ownDraft, dateEvents, brandProfile, removals, autoFailed, mains, types, siblings] = await Promise.all([
    prisma.approvalDecision.findMany({ where: { contentItemId: item.id }, orderBy: { createdAt: "desc" }, take: 20 }),
    prisma.publicationAttempt.findMany({ where: { contentItemId: item.id }, orderBy: { createdAt: "desc" }, take: 20 }),
    currentApproval(item.id, latest, item.channel),
    // Only where Approve shows (awaiting approval, or approved and stopped by an issue: approve anyway): the panel
    // polls, and every other status would read every member for nothing.
    perms.has("content.approve") && (blocked || APPROVABLE.includes(standing.status)) && ownDraftNeedsOther(scope, item, latest, userId, perms),
    // The planned-date changes (setPostDate, server/services/post-date.ts), newest first.
    prisma.auditEvent.findMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, entityType: "ContentItem", entityId: item.id, action: { startsWith: "content.date." } }, orderBy: { createdAt: "desc" }, take: 20 }),
    // The brand's zone (resolveBrandZone, as brandZone() reads it) and its website (a Pin's fallback link): one read.
    prisma.brandProfile.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { timeZone: true, websiteUrl: true } }),
    // Pictures taken off the draft (saveDraft), newest first.
    prisma.auditEvent.findMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, entityType: "ContentItem", entityId: item.id, action: "content.photo.removed" }, orderBy: { createdAt: "desc" }, take: 20 }),
    // Auto-publish's latest refusal (automations.ts autoPublishFailed).
    prisma.auditEvent.findMany({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, entityType: "ContentItem", entityId: item.id, action: "content.autopublish.failed" }, orderBy: { createdAt: "desc" }, take: 1 }).then((r) => r[0]),
    mainChoices(prisma, scope, [item.id]),
    typeChanges(prisma, item.id).then(savedTypeChanges),
    group ? alsoOn(scope, item) : [],
  ]);
  const zone = resolveBrandZone(brandProfile?.timeZone);
  // Shown while it is about the latest version and nothing was booked since (a person scheduling it settles it).
  const autoMeta = autoFailed?.metadata as { version?: unknown; message?: unknown } | null | undefined;
  const autoPublishProblem = autoFailed?.action === "content.autopublish.failed" && latest && autoMeta?.version === latest.version && typeof autoMeta.message === "string" && !(attempts[0] && attempts[0].createdAt > autoFailed.createdAt)
    ? { message: autoMeta.message, at: autoFailed.createdAt }
    : null;
  // A worker that died leaves PUBLISHING; after 10 min without a write, treat it as an unknown outcome. The job's lease
  // reclaim (onPublishJobLost) usually gets there first; this covers a queue nobody drains. A live publish rarely takes
  // 10 min (a reel waits for its container for up to 5 min), but this can catch a slow one still running: its
  // beforePublish CAS then finds PENDING_VERIFY and it posts nothing, and the person checks the account and sees
  // nothing there. Safe, at the price of publishing that one again. ponytail: raise the 10 min if that happens often.
  for (const a of attempts) {
    // A YouTube upload with its session kept is picked up again by onPublishJobLost once its lease runs out (5 min):
    // give that half an hour before calling it unknown. Running, it writes before every chunk.
    const stuckAfter = youtubeProgressOf(a.target) ? 30 * 60_000 : 10 * 60_000;
    if (a.status === "PUBLISHING" && Date.now() - a.updatedAt.getTime() > stuckAfter) {
      if (storyTargetOf(a.target)) {
        // A story is settled from its recorded frames (storyJobLost); read back what that decided.
        await storyJobLost(a.id);
        await tellPublishOutcome(a.id);
        Object.assign(a, (await prisma.publicationAttempt.findFirst({ where: { id: a.id } })) ?? {});
        continue;
      }
      await prisma.publicationAttempt.updateMany({ where: { id: a.id, status: "PUBLISHING" }, data: { status: "PENDING_VERIFY", error: "Publishing stopped midway. Check the account before trying again." } });
      a.status = "PENDING_VERIFY";
      await tellPublishOutcome(a.id);
    }
  }
  // Issues only matter while the post can still be approved, scheduled or published. Judged when it would go out:
  // the scheduled run, else as decide does.
  const gated = blocked || ["AWAITING_APPROVAL", "APPROVED", "SCHEDULED"].includes(standing.status);
  const runAt = item.status === "SCHEDULED" ? attempts.find((a) => a.status === "SCHEDULED")?.runAt : undefined;
  const at = runAt ?? new Date(Math.max(Date.now(), item.scheduledFor?.getTime() ?? 0));
  const overrides = new Map(decisions.flatMap((d) => { const o = overrideOf(d.productOverride); return o ? [[d.id, o] as const] : []; }));
  const campaignIds = [item.campaignId, ...[...overrides.values()].flatMap((o) => o.offers ?? [])];
  // The zone read above (one profile read per view, review L4) is passed on, so the campaigns' read doesn't read it again.
  const { issues: productIssues, linked, campaigns } = gated
    ? await gateWithLinks(prisma, scope, { latest, approval, at, item }, campaignIds, zone.timeZone)
    : { issues: [], linked: [], ...(await campaignsById(prisma, scope, campaignIds, zone.timeZone)) };
  const booked = attempts.some((a) => (LIVE_STATUSES as readonly string[]).includes(a.status));
  const req = publishRequirements(item.channel, postByHand(item, booked, await channelByHand(scope, item.channel)));
  const connected = req.provider
    ? await prisma.integrationConnection.findMany({ where: { brandId: item.brandId, provider: req.provider, status: { in: ["ACTIVE", "ERROR"] } }, orderBy: { createdAt: "asc" }, select: { id: true, provider: true, externalAccountId: true, displayName: true, status: true, xTier: true } })
    : [];
  const named = namedApart(connected);
  const accounts = named.filter((c) => c.status === "ACTIVE").map(({ id, displayName }) => ({ id, displayName }));
  // Of a workflow posting to several accounts on this network (the other accounts have their own copies): the account
  // this copy is for, null when draft only, and whether it works now.
  const targets = item.workflowId && req.provider
    ? ((await prisma.contentWorkflow.findFirst({ where: { id: item.workflowId, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { input: true } }))?.input as { targets?: { channel: ContentChannel }[] } | null)?.targets ?? []
    : [];
  const onNetwork = targets.filter((t) => CHANNEL_PROVIDER[t.channel] === req.provider).map((t) => t.channel);
  const seesAccounts = perms.has("publish.execute") || perms.has("content.approve");
  const copyFor = new Set(onNetwork).size < onNetwork.length
    ? {
        account: !item.connectionId || !seesAccounts ? null : named.find((a) => a.id === item.connectionId)?.displayName ?? (await prisma.integrationConnection.findFirst({ where: { id: item.connectionId, workspaceId: scope.workspaceId, brandId: scope.brandId }, select: { displayName: true } }))?.displayName ?? null,
        draftOnly: !item.connectionId,
        ready: accounts.some((a) => a.id === item.connectionId),
      }
    : null;
  const userIds = [...new Set([...decisions.map((d) => d.userId), ...attempts.map((a) => a.createdByUserId), ...[...dateEvents, ...removals].flatMap((e) => (e.actorUserId ? [e.actorUserId] : [])), ...[...mains, ...types].flatMap((m) => (m.by ? [m.by] : []))])];
  // Every decision and attempt names the version it was on, not only one on the latest (one read of their version numbers).
  const versionIds = [...new Set([...decisions.map((d) => d.contentVersionId), ...attempts.map((a) => a.contentVersionId)])];
  const [users, versions] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } }),
    versionIds.length ? prisma.contentVersion.findMany({ where: { id: { in: versionIds }, contentItemId: item.id }, select: { id: true, version: true } }) : [],
  ]);
  const versionOf = new Map(versions.map((v) => [v.id, v.version]));
  // "approved anyway: <names>": the products each override listed, named as linkedProducts names them, then its ended offers.
  const productNames = new Map(linked.map((l) => [l.id, l.name]));
  const missing = [...new Set([...overrides.values()].flatMap((o) => o.productIds))].filter((id) => !productNames.has(id));
  for (const l of missing.length ? await linkedProducts(prisma, scope, missing) : []) productNames.set(l.id, l.name);
  const reveal = perms.has("project.members.manage");
  const who = (id: string) => {
    const u = users.find((x) => x.id === id);
    return u ? personName(u, { reveal }) : "Someone";
  };
  // An attempt's account keeps its name while it is connected, also when it needs reconnecting or LinkedIn is switched off.
  const unnamed = attempts.map((a) => a.connectionId).filter((id) => !accounts.some((a) => a.id === id));
  const others = unnamed.length ? await prisma.integrationConnection.findMany({ where: { id: { in: unnamed }, brandId: item.brandId, status: { not: "REVOKED" } }, select: { id: true, displayName: true } }) : [];
  const accountName = new Map([...others, ...named].map((a) => [a.id, a.displayName]));
  const overrideNames = (o: ProductOverride) => [...o.productIds.map((id) => productNames.get(id) ?? id), ...(o.offers ?? []).map((id) => `${campaigns.get(id)?.name ?? "an offer"} (offer ended)`), ...(o.quality ?? [])];
  const c = item.campaignId ? campaigns.get(item.campaignId) : undefined;
  // Whether it could go out now and every reason it can't, as scheduling words them (publishReadiness). Product issues
  // count only while gated, as above; a non-Studio reel's clip is checked as scheduling checks it (one read, reels only).
  const body = (latest?.body ?? {}) as Body & { photoKeys?: unknown; videoKey?: unknown; frames?: { renderedKey?: string }[]; youtube?: YouTubeSettings };
  const videoKey = typeof body.videoKey === "string" ? body.videoKey : null;
  const pictures = approvedMedia(item.channel, body);
  // X: whether the account takes more than 280, and for people who publish what posts cost this month (shared/x-post.ts).
  const x = item.channel === "X_POST" ? await xView() : null;
  async function xView(): Promise<XPostView> {
    const text = postText(body);
    const premium = connected.length ? connected.some((c) => xPremium(c.xTier)) : null;
    const publishes = !!req.provider && !!latest && perms.has("publish.execute") && !scope.clientReviewer;
    return {
      premium,
      needsPremium: premium === false && postedLength("X_POST", text) > CAPTION_LIMITS.xMax,
      madeWithAi: pictures.length
        ? { value: madeWithAiOf(item, pictures), isDefault: item.madeWithAi === null, canChange: mayLabel(perms, item.status) && EDITABLE.includes(item.status) }
        : null,
      spend: publishes ? await xSpendView(scope.workspaceId, text) : null,
      paused: publishes && (await faultLive("x-credits")),
    };
  }
  // Whether this month's X allowance still holds it, when it would go out this month. Said without amounts to the team;
  // a client reviewer isn't told what the posts cost.
  const spend = x && req.provider && latest && !booked && !scope.clientReviewer ? x.spend ?? (await xSpendView(scope.workspaceId, postText(body))) : null;
  // The publish form asks for the account then. Of several Pinterest accounts it takes the one that has the planned
  // board, which this read doesn't know.
  const chooseAccount = booked || !accounts.length ? null
    : copyFor && !copyFor.ready ? (copyFor.draftOnly ? REFUSE.copyDraftOnly : REFUSE.copyBroken(copyFor.account))
    : item.connectionId
      ? accounts.some((a) => a.id === item.connectionId) || (req.needsBoard && item.plannedBoardId && accounts.length > 1) ? null : REFUSE.accountGone(req.provider === "LINKEDIN" ? "Page" : "account")
      : accounts.length > 1 && autoPublishNeedsAccount(item.channel) ? (req.provider === "LINKEDIN" ? REFUSE.choosePage : REFUSE.chooseX) : null;
  const readiness = publishReadiness({
    status: standing.status,
    provider: req.provider,
    providerName: req.provider ? PLATFORM_NAME[req.provider] ?? null : null,
    hasDraft: !!latest,
    approvalValid: Boolean(approval),
    requirements: req,
    studio: item.studio,
    youtube: item.channel === "YOUTUBE_VIDEO",
    story: isStory(item.channel),
    off: req.provider && ownSwitchName(item.channel) && (await channelsOff(scope.workspaceId))(req.provider, item.channel) ? switchedOff(req.provider, item.channel) : null,
    // What scheduling would post (approvedMedia: a reel's cover never counts), against the channel's spec.
    media: pictures.filter((k) => ownMediaKey(scope, k)),
    mediaTypes: CHANNEL_SPEC[item.channel].media.types,
    hasVideo: item.channel === "YOUTUBE_VIDEO" ? !!videoKey && ownVideoKey(scope, videoKey) : !!videoKey,
    ...(await clipFacts(prisma, scope, item, videoKey)),
    refusingIssues: productIssues.filter((i) => i.refuses),
    activeAccounts: accounts.length,
    needsReconnect: connected.length > 0,
    canConnectPage: !req.provider && item.channel === "LINKEDIN_POST" && (await linkedinWasOpen()),
    canConnectX: !req.provider && item.channel === "X_POST" && providerConfig("X") !== null && !(await channelsOff(scope.workspaceId))("X"),
    needsPremium: x?.needsPremium,
    chooseAccount,
    overXLimit: !!spend && overXLimit(spend, at),
    framesReady: !!body.frames?.length && body.frames.every((f) => !!f.renderedKey),
    textLength: latest ? postedLength(item.channel, postText(body)) : 0,
    textLimit: TEXT_LIMIT[item.channel],
    hashtagsOver: hashtagsOver(item.channel, body, Boolean(approval)),
    fields: CHANNEL_SPEC[item.channel].fields,
    pinTitleLength: pinTitleOf(body, item.title).length,
    altTextLength: (body.altText ?? "").length,
    youtubeProblem: item.channel === "YOUTUBE_VIDEO" ? (body.youtube ? youtubeProblem({ ...body.youtube, description: postText(body) }) : REFUSE.youtubeNoSettings) : null,
  });
  // The post's products for the drawer's product cards (up to 10, owner Q9): the rows the gate already read while gated,
  // else one linkedProducts read. A product gone from the catalogue comes back as gone (no row), never dropped.
  // The draft's own products (what the gate checks and the approval covers); the post's before there is a draft.
  const cardIds = (latest ? linkedIds(latest.body) : item.productIds).slice(0, 10);
  const cardRows = gated ? linked.filter((l) => cardIds.includes(l.id)) : await linkedProducts(prisma, scope, cardIds);
  const products = cardRows.map((l) => {
    const r = l.row as (ProductRow & { sku?: string | null }) | null;
    return {
      id: l.id, name: l.name, state: l.state, gone: !r || !!r.archivedAt,
      imageUrl: r?.imageUrl ?? null, url: r?.url ?? null, sku: r?.sku ?? null,
      price: r?.price != null ? String(r.price) : null, currency: r?.currency ?? null, inStock: r?.inStock ?? null, stockQuantity: r?.stockQuantity ?? null,
    };
  });
  // The text exactly as the publisher sends it (executePublication's payload, publishers.ts): the drawer previews this,
  // so what is approved reads as what goes out. A Pin's title and description are not cut: scheduling refuses them
  // over CHANNEL_SPEC's limits (readiness says so), so the preview shows them whole and its count can go over. Null
  // without a draft.
  const sentText = latest ? postText(body) : null;
  const pin = req.provider === "PINTEREST";
  const posted = sentText === null
    ? null
    : pin
      ? { text: sentText, title: pinTitleOf(body, item.title), link: pinDestination(body.pinLink, brandProfile?.websiteUrl) }
      : { text: sentText };
  return {
    readiness,
    ...(facebookReelsOn(scope.workspaceId) && { facebookReels: true }),
    ...(facebookStoriesOn(scope.workspaceId) && { facebookStories: true }),
    ...(x && { x }),
    posted,
    products,
    latestVersion: latest?.version ?? null,
    // The latest draft's packageHash, for an approve that has no content-list row to pin it from (the reel page).
    latestPackageHash: latest ? packageHash(item, latest) : null,
    byHand: item.byHand,
    postUrl: item.postUrl,
    // A Pinterest Pin's planned board (the schedule step starts on it); null when none is planned or for other channels.
    plannedBoard: item.plannedBoardId && item.plannedBoardName ? { id: item.plannedBoardId, name: item.plannedBoardName } : null,
    // The account a workflow planned the post for (the schedule step starts on it while it's listed); null otherwise.
    // Scheduling still checks whichever account is chosen.
    plannedConnectionId: item.connectionId,
    scheduledFor: item.scheduledFor,
    // The posts made together with it on other channels (none: []), each approved and edited apart.
    alsoOn: siblings,
    // The planned date's controls: free (set, change, clear), move (scheduled) or final; why this person can't; the
    // brand's zone (`timeZone`, UTC when unset; `timeZoneSet`: shared/brand-zone.ts); every change so far (append-only
    // audit rows).
    date: {
      mode: postDateMode(item.status),
      refusal: postDateRefusal(item.status, perms),
      ...zone,
      history: dateEvents.map((e): PostDateChange => {
        const m = e.metadata as { from?: string | null; to?: string | null; timeZone?: string; source?: PostDateChange["source"] };
        return { op: e.action.slice("content.date.".length) as PostDateChange["op"], from: m.from ?? null, to: m.to ?? null, timeZone: m.timeZone ?? "UTC", by: e.actorUserId ? who(e.actorUserId) : "Someone", at: e.createdAt.toISOString(), ...(m.source ? { source: m.source } : {}) };
      }),
    },
    // Pictures people took off the draft: who, which (1-based on the version they came off), from which version to which.
    photoRemovals: removals.map((e) => {
      const m = e.metadata as { pictures?: number[]; from?: number; to?: number };
      return { by: e.actorUserId ? who(e.actorUserId) : "Someone", pictures: m.pictures ?? [], from: m.from ?? null, to: m.to ?? null, at: e.createdAt.toISOString() };
    }),
    // The older versions people made the main one again: which, as which version, over which, and whether its approval held.
    mainVersions: mains.map((m) => ({ by: m.by ? who(m.by) : "Someone", version: m.version, from: m.from, replaced: m.replaced, at: m.at.toISOString(), approvalKept: m.approvalKept })),
    // The post's type changes (post, carousel, reel): who, from which to which, and the version saved with it.
    typeChanges: types.map((t) => ({ ...t, by: t.by ? who(t.by) : "Someone" })),
    // Whether this person can make an older version the main one now (makeMainVersion).
    canMakeMain: perms.has("content.create") && !scope.clientReviewer && mainVersionRefusal(item, attempts) === null,
    // Where an approval sends it (the approver's summary line): the channel, and the account auto-publish would use
    // (the planned one while active, else the first active one; null with none, for a draft only copy beside others, or
    // where auto-publish waits for a person: autoPublishNeedsAccount, taken off the schedule, failed). With several Pinterest
    // accounts a pin goes to its planned board's, which this read doesn't know, so none is named.
    goesOut: { channel: req.provider ? PLATFORM_NAME[req.provider] : CHAT_CHANNELS[item.channel], account: !seesAccounts || ["CANCELLED", "FAILED"].includes(attempts[0]?.status ?? "") || (req.needsBoard && connected.length > 1 && !copyFor && (item.plannedBoardId || !item.connectionId)) ? null : (accounts.find((a) => a.id === item.connectionId) ?? (item.connectionId || copyFor || autoPublishNeedsAccount(item.channel) ? undefined : accounts[0]))?.displayName ?? null },
    ...(copyFor ? { copyFor } : {}),
    approvedVersionId: approval?.contentVersionId ?? null,
    approvalValid: Boolean(approval),
    // This person can send it back although it is approved or scheduled (decide), and in which words they are asked; else null.
    sendBack: perms.has("content.approve") && (item.status === "SCHEDULED" ? !sendBackRefusal(attempts[0]) : item.status === "APPROVED" && !!approval)
      ? { from: item.status === "SCHEDULED" ? "scheduled" as const : "approved" as const, client: !!scope.clientReviewer }
      : null,
    // Why this person can't approve the latest draft (decide's four-eyes rule, the same check), or null. The server
    // still refuses on its own; this only lets the app say so before Approve is pressed.
    approveRefusal: ownDraft ? OWN_DRAFT_REFUSAL : null,
    // A person wrote the latest draft: its quality check is optional and only advice.
    checkOptional: standing.checkOptional,
    // The quality blockers an approver decides about on an agent's draft that failed its check; null when there is no
    // such decision to make here.
    approvalBlockers: blocked ? blockersOf(latest?.checks[0]?.results) : null,
    requirements: { ...req, studio: item.studio },
    // A YouTube post's or non-Studio reel's video, so the approver watches what goes out (signed for an hour, like the
    // reel page's, which shows a Studio reel's own). `hasVideo`: the draft names one, so a null link means it couldn't be shown.
    ...(item.channel === "YOUTUBE_VIDEO" || (isReelChannel(item.channel) && !item.studio)
      ? {
          videoUrl: await draftVideoUrl(scope, latest?.body),
          hasVideo: typeof (latest?.body as { videoKey?: unknown } | undefined)?.videoKey === "string",
          // The Creator carried the video over from an earlier draft: approving asks to keep it (decide's keepVideo).
          videoCarried: (latest?.body as { videoCarried?: unknown } | undefined)?.videoCarried === true,
        }
      : {}),
    // Where it can go: for people who publish (attempts below still name their account; its id only for them too).
    accounts: perms.has("publish.execute") ? accounts : [],
    // An earlier approval of the same package (before an "approve anyway") still holds too.
    decisions: decisions.map((d) => ({
      id: d.id, verdict: d.verdict, note: noteFor({ userId, clientReviewer: scope.clientReviewer }, d), by: who(d.userId), byClient: d.byClient, at: d.createdAt, scheduledFor: d.scheduledFor, current: d.verdict === "APPROVED" && d.packageHash === approval?.packageHash,
      version: versionOf.get(d.contentVersionId) ?? null, override: overrides.has(d.id) ? overrideNames(overrides.get(d.id)!) : null,
      // Given on that version and kept for this copy of it (makeMainVersion).
      carriedFrom: ProductOverride.safeParse(d.productOverride).data?.carried?.from ?? null,
    })),
    attempts: attempts.map((a) => {
      // A story attempt also says which frames are out (0-based `i`), how many there are, and its refusal's code.
      const st = storyTargetOf(a.target);
      const story = st ? { frames: st.frames, progress: st.progress } : {};
      // Every attempt's refusal code and text as people see it (publicRefusal: a refusal stored before its code was kept
      // is worded as its kind; Meta's ids and links never shown).
      const { error, code } = publicRefusal(a.provider, a.error, a.target);
      // The draft version the attempt carries (its contentVersionId and that version's number), so the apps say which.
      return { id: a.id, status: a.status, provider: a.provider, account: accountName.get(a.connectionId) ?? "Disconnected account", ...(perms.has("publish.execute") ? { connectionId: a.connectionId } : {}), runAt: a.runAt, publishedAt: a.publishedAt, externalUrl: a.externalUrl, error, by: who(a.createdByUserId), contentVersionId: a.contentVersionId, version: versionOf.get(a.contentVersionId) ?? null, ...story, code };
    }),
    productIssues,
    // Auto-publish tried to book the latest version and was refused, and nothing was booked since; else null.
    autoPublishProblem,
    // The post's campaign in brand time (`ends` null: a standing priority); null when it has none.
    campaign: c
      ? {
          kind: campaignKind(c), name: c.name, offer: c.offer, discountPercent: c.discountPercent, code: c.code,
          starts: wallTime(c.startsAt, zone.timeZone), ends: c.endsAt ? wallTime(c.endsAt, zone.timeZone) : null, timeZone: zone.timeZone, withdrawn: isWithdrawn(c),
        }
      : null,
  };
}
