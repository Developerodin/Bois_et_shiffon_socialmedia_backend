import type { ContentChannel } from "@prisma/client";
import { CAPTION_LIMITS, CHANNEL_TEXT_MAX, youtubeProblem, type YouTubeSettings } from "@/shared";
import { POST_LINK, refusedLinks, type LinkAllowance } from "@/server/content/post-links";
import { postText } from "@/server/content/post-text";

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
export type CheckStatus = "pass" | "warn" | "blocker";
/** `fix`: what to change (Quality's AI and product rows; older checks have none). */
/** `person`: only a person can clear it (rewrite-cap.ts), as product-checks.ts marks its own. */
export type CheckResult = { check: string; status: CheckStatus; note: string; fix?: string; person?: true };

export const LIMITS = CAPTION_LIMITS;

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

  if (!caption) add("Caption", "blocker", "The caption is empty.");
  // LinkedIn, X and YouTube have their own limits (checked below); 2,200 is Instagram's, and the default for the rest.
  else if (channel !== "LINKEDIN_POST" && channel !== "X_POST" && channel !== "YOUTUBE_VIDEO" && caption.length > LIMITS.captionMax) add("Caption length", "blocker", `${caption.length} characters; the limit is ${LIMITS.captionMax}.`);

  if (channel.startsWith("INSTAGRAM") && caption) {
    if (/^[#@]|^\p{Extended_Pictographic}/u.test(firstLine)) add("First line", "warn", "Starts with a hashtag, mention or emoji; lead with words.");
    if (firstLine.length > LIMITS.previewChars) add("First line", "warn", `${firstLine.length} characters; only the first ${LIMITS.previewChars} show before "more".`);
  }
  if (body.hashtags.length > LIMITS.hashtagsMax) {
    const instagram = channel.startsWith("INSTAGRAM");
    add("Hashtags", instagram ? "blocker" : "warn", instagram
      ? `${body.hashtags.length} hashtags; Instagram allows ${LIMITS.hashtagsMax} since Dec 2025, and they are labels, not reach.`
      : `${body.hashtags.length} hashtags; keep to ${LIMITS.hashtagsMax} at most: they are labels, not reach.`);
  }

  const asks = new Set((caption.match(CTA) ?? []).map((m) => m.toLowerCase())).size;
  if (asks === 0) add("Call to action", "warn", "No clear ask (comment, save, share, visit…).");
  else if (asks > 2) add("Call to action", "warn", `${asks} different asks; keep one.`);

  const slop = SLOP.filter((p) => text.includes(p));
  if (slop.length) add("Sounds AI-written", slop.length > 2 ? "blocker" : "warn", `Rewrite: ${slop.map((s) => `"${s}"`).join(", ")}.`);

  if (channel === "PINTEREST_PIN") {
    if (!body.pinTitle?.trim()) add("Pin title", "blocker", "Pins need a title.");
    else if (body.pinTitle.length > LIMITS.pinTitleMax) add("Pin title", "warn", `${body.pinTitle.length} characters; keep it under ${LIMITS.pinTitleMax}.`);
    // Pinterest itself takes 800; 500 keeps the description readable in the feed (the web editor's cap). Not checked at publish.
    if (caption.length > LIMITS.pinDescriptionMax) add("Pin description", "blocker", `${caption.length} characters; keep it to ${LIMITS.pinDescriptionMax}.`);
  }
  if (channel === "THREADS_POST" && caption.length > CHANNEL_TEXT_MAX.THREADS_POST) add("Threads length", "blocker", `${caption.length} characters; Threads allows ${CHANNEL_TEXT_MAX.THREADS_POST}.`);
  // LinkedIn and X count the whole post, hashtags included (as posted: caption, blank line, hashtags).
  const posted = caption.length + (body.hashtags.length ? 2 + body.hashtags.join(" ").length : 0);
  if (channel === "LINKEDIN_POST" && posted > CHANNEL_TEXT_MAX.LINKEDIN_POST) add("LinkedIn length", "blocker", `${posted} characters with the hashtags; LinkedIn allows ${CHANNEL_TEXT_MAX.LINKEDIN_POST}.`);
  if (channel === "X_POST" && posted > CHANNEL_TEXT_MAX.X_POST) add("X length", "blocker", `${posted} characters with the hashtags; X allows ${CHANNEL_TEXT_MAX.X_POST}.`);
  if (channel === "INSTAGRAM_CAROUSEL" && (body.slides?.length ?? 0) < 3) add("Carousel", "blocker", "A carousel needs at least 3 slides.");
  if (channel === "INSTAGRAM_REEL" && (body.script?.length ?? 0) < 2) add("Reel script", "blocker", "A Reel needs a beat-by-beat script.");
  // No AI looks at the video itself, so this stays open for the person sending it (the brief: unresolved checks stay visible).
  if (channel === "INSTAGRAM_REEL" && body.videoKey) add("Visual check", "warn", "Not checked by AI: watch the video and confirm the product looks right.");
  // `person`: a rewrite can't add a video (rewrite-cap.ts personOnlyBlockers), so this alone starts no Creator run.
  if (channel === "INSTAGRAM_REEL" && post && !post.studio && !body.videoKey) add("Video", "blocker", "The reel has no video. Choose one in Approval and publishing.", true);
  const youtube = channel === "YOUTUBE_VIDEO";
  if (youtube) {
    const y = body.youtube ?? {};
    // The description as YouTube gets it: the caption, the AI line and the hashtags (post-text.ts).
    const problem = youtubeProblem({ title: y.title ?? "", description: postText(body), privacy: y.privacy ?? "", madeForKids: y.madeForKids, tags: y.tags ?? [] });
    if (problem) add("YouTube", "blocker", problem);
    if (!body.videoKey) add("Video", "blocker", "The post has no video.");
    else add("Visual check", "warn", "Not checked by AI: watch the video and confirm the product looks right.");
  }
  if (!body.altText?.trim() && channel !== "THREADS_POST" && !youtube) add("Alt text", "warn", "Describe the image for screen readers and search.");
  // A warning, not a blocker: a person may add a link on purpose; the approver sees which link it is.
  const written = [body.hook, body.caption, ...(body.hashtags ?? []), ...(body.slides ?? []), ...(body.script ?? []), body.pinTitle ?? "", body.altText ?? ""].join("\n");
  const named = links ? refusedLinks(written, links) : [...new Set(`${text}\n${body.pinTitle ?? ""}\n${body.altText ?? ""}`.match(POST_LINK) ?? [])];
  // A YouTube description's links are clickable and expected there.
  if (named.length && !youtube) add("Link in the post", "warn", `Check you meant to include ${named.slice(0, 3).join(", ")}: posts normally carry no links${links ? " other than the brand's site and its products' pages" : ""}.`);

  return out;
}

export const overallOf = (results: CheckResult[]): "PASS" | "WARN" | "BLOCKER" =>
  results.some((r) => r.status === "blocker") ? "BLOCKER" : results.some((r) => r.status === "warn") ? "WARN" : "PASS";
