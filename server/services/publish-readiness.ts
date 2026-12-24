import { X_NEEDS_PREMIUM } from "@/shared";

/**
 * Whether a post could be published now, and if not, every reason, worded as scheduling words its refusals. The
 * release read (releaseState) returns it so the drawer shows the server's reasons instead of working them out again;
 * schedulePublication throws the same messages (REFUSE), so the two can't drift apart in wording.
 *
 * Pure over facts the callers already load (no queries here). It is advice, not a gate: scheduling and posting still
 * check everything themselves, so a readiness answer that is stale (the drawer re-reads it after every action and on a
 * status or version change, not continuously) can never publish anything.
 */

/**
 * Scheduling's refusals that readiness reports too: one wording for both. Two blockers have no scheduling twin, because
 * scheduling never meets their case: "connect" (no active account at all; scheduling refuses a chosen account that
 * isn't connected, "Choose a connected account for this channel") and "noBoard" (every Pinterest account answered with
 * no boards; scheduling refuses a missing board choice, REFUSE.chooseBoard).
 */
export const REFUSE = {
  published: "Already published",
  scheduled: "Already scheduled. Cancel it first to change the time or account.",
  approval: "Only an approved version can be published",
  manual: "This format can't be published automatically yet. Export it and post it in the app.",
  connectPage: "LinkedIn posts are posted by hand while no company Page is connected. Connect a Page in Connections to publish them from here.",
  connectX: "X posts are posted by hand while no account is connected. Connect X in Connections to publish them from here.",
  needsPremium: X_NEEDS_PREMIUM,
  needsImage: "This channel needs an image",
  minImages: (n: number) => `A carousel needs at least ${n} images`,
  maxImages: (n: number) => (n === 0 ? "Reels take a video, not images" : `This channel takes at most ${n} image${n === 1 ? "" : "s"}`),
  jpegOnly: "Instagram only accepts JPEG photos. Upload a .jpg instead.",
  reelNoVideo: "This reel has no video yet",
  reelVideoUnknown: "This reel's video isn't a checked upload of this brand. Add the video again as a new draft.",
  youtubeNoVideo: "This post has no video",
  youtubeNoSettings: "This post has no YouTube settings. Edit it first.",
  chooseBoard: "Choose a board",
  accountGone: (word: string) => `The ${word} this post was planned for needs reconnecting or was disconnected. Choose the ${word} to post from.`,
  choosePage: "Several LinkedIn Pages are connected. Choose the Page when you schedule or publish this post.",
  chooseX: "Several X accounts are connected. Choose the account when you schedule or publish this post.",
  // One of several accounts' copies: never "choose another account", which has its own copy (the website's copyNote).
  copyDraftOnly: "This post is draft only: nothing publishes it on its own.",
  copyBroken: (account: string | null) => `This post is for ${account ?? "an account"}, which needs reconnecting: it won't go out on its own.`,
  xLimit: "What is left of this month's X allowance isn't enough for this post. Post it by hand, or schedule it for next month.",
  noBoards: "This Pinterest account has no boards. Make one on Pinterest first.",
  textOver: (limit: number) => `The text is over this channel's ${limit}-character limit`,
  pinTitleOver: (limit: number) => `The pin title is over Pinterest's ${limit}-character limit. Edit the post first.`,
  captionEmpty: "The caption is empty. Edit the post first.",
  hashtagsOver: (limit: number) => `Instagram takes ${limit} hashtags at most. Edit the post first.`,
  altTextOver: (limit: number) => `The alt text is over Pinterest's ${limit}-character limit. Edit the post first.`,
  framesNotReady: "Every frame needs its finished picture or clip before the story can go out. Nothing was posted.",
} as const;

export type ReadinessAction = "addPicture" | "removePicture" | "connect" | "chooseVideo" | "shorten" | "approve" | null;
export type ReadinessCode =
  | "published" | "scheduled" | "approval" | "manual" | "off" | "product" | "connect" | "story" | "youtube"
  | "addPicture" | "tooManyPictures" | "jpegOnly" | "noVideo" | "videoUnknown" | "videoUnfit" | "textOver" | "hashtagsOver" | "pinTitleOver" | "altTextOver" | "noBoard" | "needsPremium" | "account" | "xLimit";
export type Blocker = { code: ReadinessCode; message: string; action: ReadinessAction };
export type Readiness = { ready: boolean; blockers: Blocker[] };

export type ReadinessFacts = {
  status: string;
  /** The platform's name ("Instagram"), null for a format posted by hand (no publishing API). */
  provider: string | null;
  providerName: string | null;
  hasDraft: boolean;
  approvalValid: boolean;
  requirements: { minImages: number; maxImages: number; needsVideo: boolean; frames?: [number, number] };
  studio: boolean;
  youtube: boolean;
  story: boolean;
  /**
   * The pictures scheduling would post (approvedMedia: the draft's photoKeys on a channel that takes pictures, none on
   * a reel, whose picture is its cover), keys of this brand, in order.
   */
  media: readonly string[];
  /** The file types the channel takes (CHANNEL_SPEC media.types). */
  mediaTypes: readonly ("jpg" | "png")[];
  /** The draft names a video, and (non-Studio reels) it is a verified upload of this brand. */
  hasVideo: boolean;
  videoVerified: boolean;
  /** Why the channel doesn't take that upload as it is (a Facebook Reel's length or shape), or null. */
  videoUnfit?: string | null;
  /** Product and offer issues that refuse the post (productGate), already judged for when it would go out. */
  refusingIssues: readonly { message: string }[];
  activeAccounts: number;
  /** The channel is switched off by itself here, whatever its account (offByItself): why, or null. */
  off?: string | null;
  /** The channel has an account; with none active, it needs reconnecting. */
  needsReconnect?: boolean;
  /** By hand only because the brand has no LinkedIn Page, and one can be connected now. */
  canConnectPage?: boolean;
  /** By hand only because the brand has no X account, and one can be connected now. */
  canConnectX?: boolean;
  /** Over 280 on a connected X account without X Premium. */
  needsPremium?: boolean;
  /** Why it has no account though one works: the planned one doesn't, or none of several LinkedIn Pages or X accounts is chosen. */
  chooseAccount?: string | null;
  /** The post costs more than is left of the client's X allowance for the month it would go out in. */
  overXLimit?: boolean;
  /** A story whose frames all have their rendered file. */
  framesReady: boolean;
  /** The posted text's length and the channel's limit (none: no limit). */
  textLength: number;
  textLimit?: number;
  /** The draft's hashtags, over a limit the platform itself sets (none: no limit, or not over it). */
  hashtagsOver?: number | null;
  /** A Pin's posted title and alt text lengths against CHANNEL_SPEC `fields` (other channels: no limits). */
  fields: { pinTitle?: number; altText?: number };
  pinTitleLength: number;
  altTextLength: number;
  /** A YouTube post's settings problem (youtubeProblem), or null. */
  youtubeProblem: string | null;
};

export function publishReadiness(f: ReadinessFacts): Readiness {
  const blockers: Blocker[] = [];
  const add = (code: ReadinessCode, message: string, action: ReadinessAction = null) => blockers.push({ code, message, action });
  if (f.status === "PUBLISHED") add("published", REFUSE.published);
  else if (f.status === "SCHEDULED") add("scheduled", REFUSE.scheduled);
  else if (!f.hasDraft || !f.approvalValid || f.status !== "APPROVED") add("approval", REFUSE.approval, "approve");
  for (const i of f.refusingIssues) add("product", i.message);
  if (!f.provider) {
    add("manual", f.canConnectPage ? REFUSE.connectPage : f.canConnectX ? REFUSE.connectX : REFUSE.manual);
    return { ready: false, blockers };
  }
  if (f.off) add("off", f.off);
  else if (f.activeAccounts === 0) add("connect", f.needsReconnect ? `Reconnect the ${f.providerName ?? "channel's"} account to publish this post.` : `Connect an account for ${f.providerName ?? "this channel"} to publish this post.`, "connect");
  else if (f.chooseAccount) add("account", f.chooseAccount);
  if (f.overXLimit) add("xLimit", REFUSE.xLimit);
  if (f.story) {
    if (!f.framesReady) add("story", REFUSE.framesNotReady);
  } else if (f.youtube) {
    if (!f.hasVideo) add("youtube", REFUSE.youtubeNoVideo);
    else if (f.youtubeProblem) add("youtube", f.youtubeProblem);
  } else {
    const { minImages: min, maxImages: max } = f.requirements;
    const count = f.media.length;
    if (count < min) add("addPicture", min === 1 ? REFUSE.needsImage : REFUSE.minImages(min), "addPicture");
    if (count > max) add("tooManyPictures", REFUSE.maxImages(max), max === 0 ? null : "removePicture");
    if (f.media.some((k) => !f.mediaTypes.includes(/\.jpe?g$/i.test(k) ? "jpg" : "png"))) add("jpegOnly", REFUSE.jpegOnly, "removePicture");
    if (f.requirements.needsVideo && !f.hasVideo) add("noVideo", REFUSE.reelNoVideo, f.studio ? null : "chooseVideo");
    else if (f.requirements.needsVideo && !f.studio && !f.videoVerified) add("videoUnknown", REFUSE.reelVideoUnknown, "chooseVideo");
    else if (f.requirements.needsVideo && f.videoUnfit) add("videoUnfit", f.videoUnfit, "chooseVideo");
    if (f.textLimit && f.textLength > f.textLimit) add("textOver", REFUSE.textOver(f.textLimit), "shorten");
    else if (f.needsPremium) add("needsPremium", REFUSE.needsPremium, "shorten");
    if (f.hashtagsOver) add("hashtagsOver", REFUSE.hashtagsOver(f.hashtagsOver), "shorten");
    if (f.fields.pinTitle && f.pinTitleLength > f.fields.pinTitle) add("pinTitleOver", REFUSE.pinTitleOver(f.fields.pinTitle), "shorten");
    if (f.fields.altText && f.altTextLength > f.fields.altText) add("altTextOver", REFUSE.altTextOver(f.fields.altText), "shorten");
  }
  return { ready: blockers.length === 0, blockers };
}

/**
 * A Pin's board: chosen in the publish form, so readiness doesn't ask for one; but when every connected account's
 * boards were read and none has any, nothing can be chosen and the Pin can't go out. A board list that couldn't be read
 * (null) says nothing either way. The route adds this after reading the boards (releaseState doesn't call Pinterest).
 */
export function withBoards(r: Readiness, boards: Record<string, readonly unknown[] | null>): Readiness {
  const lists = Object.values(boards);
  if (!lists.length || lists.some((l) => l === null || l.length > 0)) return r;
  return { ready: false, blockers: [...r.blockers, { code: "noBoard", message: REFUSE.noBoards, action: null }] };
}
