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
  needsImage: "This channel needs an image",
  minImages: (n: number) => `A carousel needs at least ${n} images`,
  maxImages: (n: number) => (n === 0 ? "Reels take a video, not images" : `This channel takes at most ${n} image${n === 1 ? "" : "s"}`),
  jpegOnly: "Instagram only accepts JPEG photos. Upload a .jpg instead.",
  reelNoVideo: "This reel has no video yet",
  reelVideoUnknown: "This reel's video isn't a checked upload of this brand. Add the video again as a new draft.",
  youtubeNoVideo: "This post has no video",
  youtubeNoSettings: "This post has no YouTube settings. Edit it first.",
  chooseBoard: "Choose a board",
  noBoards: "This Pinterest account has no boards. Make one on Pinterest first.",
  textOver: (limit: number) => `The text is over this channel's ${limit}-character limit`,
  framesNotReady: "Every frame needs its finished picture or clip before the story can go out. Nothing was posted.",
} as const;

export type ReadinessAction = "addPicture" | "removePicture" | "connect" | "chooseVideo" | "shorten" | "approve" | null;
export type ReadinessCode =
  | "published" | "scheduled" | "approval" | "manual" | "product" | "connect" | "story" | "youtube"
  | "addPicture" | "tooManyPictures" | "jpegOnly" | "noVideo" | "videoUnknown" | "textOver" | "noBoard";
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
  /** The latest draft's own pictures (keys of this brand), in order. */
  photoKeys: readonly string[];
  /** The draft names a video, and (non-Studio reels) it is a verified upload of this brand. */
  hasVideo: boolean;
  videoVerified: boolean;
  /** Product and offer issues that refuse the post (productGate), already judged for when it would go out. */
  refusingIssues: readonly { message: string }[];
  activeAccounts: number;
  /** A story whose frames all have their rendered file. */
  framesReady: boolean;
  /** The posted text's length and the channel's limit (none: no limit). */
  textLength: number;
  textLimit?: number;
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
    add("manual", REFUSE.manual);
    return { ready: false, blockers };
  }
  if (f.activeAccounts === 0) add("connect", `Connect an account for ${f.providerName ?? "this channel"} to publish this post.`, "connect");
  if (f.story) {
    if (!f.framesReady) add("story", REFUSE.framesNotReady);
  } else if (f.youtube) {
    if (!f.hasVideo) add("youtube", REFUSE.youtubeNoVideo);
    else if (f.youtubeProblem) add("youtube", f.youtubeProblem);
  } else {
    const { minImages: min, maxImages: max } = f.requirements;
    const count = f.photoKeys.length;
    if (count < min) add("addPicture", min === 1 ? REFUSE.needsImage : REFUSE.minImages(min), "addPicture");
    if (count > max) add("tooManyPictures", REFUSE.maxImages(max), max === 0 ? null : "removePicture");
    if (f.provider === "INSTAGRAM" && f.photoKeys.some((k) => !/\.jpe?g$/i.test(k))) add("jpegOnly", REFUSE.jpegOnly, "removePicture");
    if (f.requirements.needsVideo && !f.hasVideo) add("noVideo", REFUSE.reelNoVideo, f.studio ? null : "chooseVideo");
    else if (f.requirements.needsVideo && !f.studio && !f.videoVerified) add("videoUnknown", REFUSE.reelVideoUnknown, "chooseVideo");
    if (f.textLimit && f.textLength > f.textLimit) add("textOver", REFUSE.textOver(f.textLimit), "shorten");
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
