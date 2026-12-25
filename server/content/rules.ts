import type { ContentChannel } from "@prisma/client";
import { CAPTION_LIMITS, CHANNEL_SPEC, countedHashtags, hashtagCount, isReelChannel, postedLength, premiumNote, youtubeProblem, type YouTubeSettings } from "@/shared";
import { POST_LINK, refusedLinks, type LinkAllowance } from "@/server/content/post-links";
import { postText } from "@/server/content/post-text";
import { REFUSE } from "@/server/services/publish-readiness";

/**
 * Deterministic content checks (no AI): same draft in → same result out.
 * Caption shape and hashtag rules adapted from instagram-agent-skill ig-caption / ig-human (MIT, see NOTICE.md);
 * the French phrase list is ours.
 */
export type DraftBody = {
  hook: string;
  caption: string;
  hashtags: string[];
  slides?: string[];
  script?: string[];
  pinTitle?: string;
  altText?: string;
  videoKey?: string; // a studio reel's rendered video, or a YouTube post's video
  youtube?: Partial<YouTubeSettings>; // a YouTube post's title, privacy, made for kids, Short and tags
  aiDisclosure?: boolean;
  language?: string;
  pinLink?: string; // a Pin's destination, the person's (the Creator keeps it)
  needsConfirmation?: string[]; // the Creator's claims to confirm (since prompt 13); a person's edit drops it
};
/** An AI draft's hashtag list with each tag once, and none its caption already has: postText puts the list under the caption, so they'd be posted twice. */
export const newHashtags = (caption: string, hashtags: string[]) => hashtags.filter((_, i) => hashtagCount(caption, hashtags.slice(0, i + 1)) > hashtagCount(caption, hashtags.slice(0, i)));
export type CheckStatus = "pass" | "warn" | "blocker";
/** `fix`: what to change (Quality's AI and product rows; older checks have none). */
/** `person`: only a person can clear it (rewrite-cap.ts), as product-checks.ts marks its own. */
export type CheckResult = { check: string; status: CheckStatus; note: string; fix?: string; person?: true };

export const LIMITS = CAPTION_LIMITS;
/** The length check's name and its sentence's owner, per channel (the rest: "Caption length", "the limit is"). */
const LENGTH_CHECK: Partial<Record<ContentChannel, string>> = { THREADS_POST: "Threads length", LINKEDIN_POST: "LinkedIn length", X_POST: "X length", PINTEREST_PIN: "Pin description" };
const LENGTH_OWNER: Partial<Record<ContentChannel, string>> = { THREADS_POST: "Threads allows", LINKEDIN_POST: "LinkedIn allows", PINTEREST_PIN: "Pinterest takes" };

/** Phrases that read as AI-written marketing filler, in French and English. Lower-case. */
export const SLOP = [
  // French
  "dans un monde où", "plongez dans", "n'hésitez pas à", "sans plus attendre", "à couper le souffle", "un véritable voyage",
  "sublimer votre intérieur", "élégance intemporelle", "alliance parfaite", "véritable havre de paix", "laissez-vous séduire",
  "découvrez dès maintenant", "incontournable", "révolutionner", "il est important de noter",
  // English (subset of ig-human slop.json)
  "delve", "in today's fast-paced world", "elevate your", "game-changer", "unlock the", "seamless", "look no further",
];

// POST_LINK lives with the other link rules (server/content/post-links.ts); kept importable from here.
export { POST_LINK };

const CTA = /\b(commentez|commente|enregistrez|enregistre|partagez|découvrez|découvre|écrivez|écris|dm|cliquez|lien en bio|shop|comment|save|share|tap|link in bio|réservez|visitez)\b/gi;

/**
 * `links`: what this post may link (server/content/post-links.ts; Quality passes the post's allowance): the "Link in
 * the post" warning then names only links outside it, so the Creator isn't told to take allowed links out. Without it,
 * every link is named (the Creator's own validate reads blockers only).
 */
/**
 * `post.studio`: given by Quality (the post's own flag). A non-Studio reel with no video is a blocker only a person can
 * clear (they choose the video), so it isn't asked of the Creator's own draft check, which passes no post.
 */
export function checkDraft(channel: ContentChannel, body: DraftBody, links?: LinkAllowance, post?: { studio: boolean }): CheckResult[] {
  const out: CheckResult[] = [];
  const add = (check: string, status: CheckStatus, note: string, person?: true) => out.push({ check, status, note, ...(person ? { person } : {}) });
  const caption = body.caption.trim();
  const firstLine = caption.split("\n")[0] ?? "";
  const text = `${body.hook}\n${caption}\n${(body.slides ?? []).join("\n")}\n${(body.script ?? []).join("\n")}`.toLowerCase();

  const spec = CHANNEL_SPEC[channel];
  if (!caption) add("Caption", "blocker", "The caption is empty.");
  // The posted text (postText: caption, AI line, hashtags), counted as scheduling counts it, against the channel's own
  // limit in CHANNEL_SPEC. YouTube's is checked in bytes by youtubeProblem below. Facebook's levels are advice only, as
  // is X's 280.
  else if (spec.text.max !== null && channel !== "YOUTUBE_VIDEO") {
    const posted = postedLength(channel, postText(body));
    if (posted > spec.text.max) add(LENGTH_CHECK[channel] ?? "Caption length", "blocker", `${posted} characters with the hashtags; ${LENGTH_OWNER[channel] ?? "the limit is"} ${spec.text.max}.`);
    const premium = premiumNote(channel, posted);
    if (premium) add(LENGTH_CHECK[channel] ?? "Caption length", "warn", `${posted} characters with the hashtags. ${premium}`);
  } else if (spec.text.soft) {
    const posted = postText(body).length;
    if (spec.text.soft.strong && posted > spec.text.soft.strong) add("Length", "warn", `${posted} characters with the hashtags: very long for this channel. Readers see the start only; consider cutting it under ${spec.text.soft.strong.toLocaleString("en")}.`);
    else if (posted > spec.text.soft.advisory) add("Length", "warn", `${posted} characters with the hashtags: long for this channel, though it posts. Shorter posts are read more.`);
  }

  if (channel.startsWith("INSTAGRAM") && caption) {
    if (/^[#@]|^\p{Extended_Pictographic}/u.test(firstLine)) add("First line", "warn", "Starts with a hashtag, mention or emoji; lead with words.");
    if (firstLine.length > LIMITS.previewChars) add("First line", "warn", `${firstLine.length} characters; only the first ${LIMITS.previewChars} show before "more".`);
  }
  // The channel's hashtag limit (CHANNEL_SPEC): a blocker past it on Instagram, advice elsewhere.
  const tags = countedHashtags(channel, body);
  if (tags > spec.hashtags.max) {
    const { max, over } = spec.hashtags;
    add("Hashtags", over, over === "blocker"
      ? `${tags} hashtags${tags > body.hashtags.length ? " with the caption's" : ""}; Instagram takes ${max} at most.`
      : `${tags} hashtags; keep to ${max} at most: they are labels, not reach.`);
  }

  const asks = new Set((caption.match(CTA) ?? []).map((m) => m.toLowerCase())).size;
  if (asks === 0) add("Call to action", "warn", "No clear ask (comment, save, share, visit…).");
  else if (asks > 2) add("Call to action", "warn", `${asks} different asks; keep one.`);

  const slop = SLOP.filter((p) => text.includes(p));
  if (slop.length) add("Sounds AI-written", slop.length > 2 ? "blocker" : "warn", `Rewrite: ${slop.map((s) => `"${s}"`).join(", ")}.`);

  if (channel === "PINTEREST_PIN") {
    // Pinterest's own caps (CHANNEL_SPEC): the publisher never cuts a title or alt text short, so longer ones block.
    const { pinTitle: titleMax = LIMITS.pinTitleMax, altText: altMax } = spec.fields;
    if (!body.pinTitle?.trim()) add("Pin title", "blocker", "Pins need a title.");
    else if (body.pinTitle.trim().length > titleMax) add("Pin title", "blocker", `${body.pinTitle.trim().length} characters; Pinterest takes ${titleMax}.`);
    if (altMax && (body.altText?.trim().length ?? 0) > altMax) add("Alt text", "blocker", `${body.altText!.trim().length} characters; Pinterest takes ${altMax}.`);
  }
  // Slides and a non-Studio reel's script are creative notes, never posted (CHANNEL_SPEC notPosted; owner's decision
  // 2026-12-03): advice only. A Studio reel's script is its voice-over, so it still blocks there.
  if (channel === "INSTAGRAM_CAROUSEL" && (body.slides?.length ?? 0) < 3) add("Carousel", "warn", "Creative notes: plan at least 3 slides (not posted).");
  // A non-Studio reel that has its video needs no script: nobody has to film it.
  if (isReelChannel(channel) && (body.script?.length ?? 0) < 2 && (post?.studio || !body.videoKey)) add("Reel script", post?.studio ? "blocker" : "warn", post?.studio ? "A Reel needs a beat-by-beat script." : "Creative notes: a beat-by-beat script helps whoever films it (not posted).");
  // No AI looks at the video itself, so this stays open for the person sending it (the brief: unresolved checks stay visible).
  if (isReelChannel(channel) && body.videoKey) add("Visual check", "warn", "Not checked by AI: watch the video and confirm the product looks right.");
  // `person`: a rewrite can't add a video (rewrite-cap.ts personOnlyBlockers), so this alone starts no Creator run.
  if (isReelChannel(channel) && post && !post.studio && !body.videoKey) add("Video", "blocker", "The reel has no video. Choose one in Approval and publishing.", true);
  const youtube = channel === "YOUTUBE_VIDEO";
  if (youtube) {
    const y = body.youtube ?? {};
    // The description as YouTube gets it: the caption, the AI line and the hashtags (post-text.ts).
    const problem = youtubeProblem({ title: y.title ?? "", description: postText(body), privacy: y.privacy ?? "", madeForKids: y.madeForKids, tags: y.tags ?? [] });
    if (problem) add("YouTube", "blocker", problem);
    if (!body.videoKey) add("Video", "blocker", "The post has no video.");
    else add("Visual check", "warn", "Not checked by AI: watch the video and confirm the product looks right.");
  }
  // Only where alt text is sent with the pictures (CHANNEL_SPEC), and the post has or needs one.
  const pictures = (body as { photoKeys?: unknown[] }).photoKeys?.length ?? 0;
  if (!body.altText?.trim() && spec.altText !== "none" && (spec.media.min > 0 || pictures > 0)) add("Alt text", "warn", "Describe the image for screen readers and search.");
  // Scheduling refuses a carousel under its minimum (publishRequirements' minImages, the same CHANNEL_SPEC number). A
  // warning only a person can clear (`person`: a rewrite can't add pictures), so it starts no Creator run.
  if (channel === "INSTAGRAM_CAROUSEL" && pictures < spec.media.min) add("Pictures", "warn", `${REFUSE.minImages(spec.media.min)}; it has ${pictures}. Add them in the drawer before scheduling.`, true);
  // A warning, not a blocker: a person may add a link on purpose; the approver sees which link it is.
  const written = [body.hook, body.caption, ...(body.hashtags ?? []), ...(body.slides ?? []), ...(body.script ?? []), body.pinTitle ?? "", body.altText ?? ""].join("\n");
  const named = links ? refusedLinks(written, links) : [...new Set(`${text}\n${body.pinTitle ?? ""}\n${body.altText ?? ""}`.match(POST_LINK) ?? [])];
  // A YouTube description's links are clickable and expected there.
  if (named.length && !youtube) add("Link in the post", "warn", `Check you meant to include ${named.slice(0, 3).join(", ")}: posts normally carry no links${links ? " other than the brand's site and its products' pages" : ""}.`);

  return out;
}

export const overallOf = (results: CheckResult[]): "PASS" | "WARN" | "BLOCKER" =>
  results.some((r) => r.status === "blocker") ? "BLOCKER" : results.some((r) => r.status === "warn") ? "WARN" : "PASS";
