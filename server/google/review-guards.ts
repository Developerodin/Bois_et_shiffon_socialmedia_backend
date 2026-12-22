import { detectLanguage, fold, REVIEW_LANGUAGES, toReviewLanguage, words, type DetectedLanguage, type ReviewLanguage } from "@/server/google/review-language";
import { DATE_WORDS, GUARD_CATEGORIES, GUARD_WORDS, NUMBER_WORDS, type GuardCategory } from "@/server/google/review-words";

/**
 * The code checks that decide whether a Google review may get an automatic reply (Google Business plan §8.2, S1/N3).
 * Pure: no database, no model. A hit can only send a review or a reply to a person, never the other way.
 *
 * - checkReviewText: run on the review (and the reviewer's name) before any AI call. Decides the review's language by
 *   code and flags what a person must answer: offers, contact details, instructions, sensitive subjects, codes.
 * - checkAutoReply: run on a drafted reply before it may post without a person. No digits, only letters and basic
 *   punctuation, no all-caps token outside the brand name, no guard word, short, not copied from the review, in the
 *   review's language, the model's language the same, no number spelled out in any language, not a repeat of a
 *   recent automatic reply.
 * - Every guard list of every language (review-words.ts) runs on every text, whatever language it is in.
 *
 * NEEDS A NATIVE-SPEAKER CHECK BEFORE SWITCH-ON (French first): the word lists in review-words.ts and
 * review-language.ts.
 *
 * Not decided here (the draft job does it with the database): rating, mode, consent, rating-only allowed, Google's
 * reply state, the 4,096-byte check for drafts a person sends.
 */

export const MAX_AUTO_REPLY_CHARS = 300;
export const MAX_REPLY_BYTES = 4096;

export type ReviewFlag =
  | GuardCategory
  | "language" // not one of the seven, not a brand language, or the detector can't place it
  | "staff" // names a member of staff
  | "link"
  | "email"
  | "handle"
  | "phone"
  | "money" // a currency sign or %
  | "code" // letters and digits in one token: X50, B&C10, SUMMER-20
  | "script"; // letters from another script (homoglyphs: Cyrillic "о" in "cоde")

export type ReplyFlag =
  | GuardCategory
  | "empty"
  | "too-long"
  | "digit"
  | "symbol"
  | "caps"
  | "link"
  | "script" // a letter that isn't a–z once folded (look-alikes: ᴄᴏᴅᴇ, ɡ)
  | "code" // a lone letter that is no word: "X fünfzig"
  | "copy" // 4+ words in a row copied from the review
  | "language" // the review's language is not a brand language, or the reply reads as another language
  | "model-language" // the model's reported language is not the code's
  | "number" // a number spelled out in any of the seven languages ("zéro six douze"), or "numéro"
  | "date" // a day, month or time word in any of the seven languages ("samedi", "tomorrow", "Uhr")
  | "repeat";

export type GuardHit = { category: GuardCategory; language: ReviewLanguage; term: string };

// --- Matching ----------------------------------------------------------------------------------------------------

type Matcher = {
  category: GuardCategory | "number" | "date";
  language: ReviewLanguage;
  term: string;
  words?: string[];
  test?: (w: string) => boolean;
  /** For neighbours joined ("co de"): the term must start where the first word starts, else "déco de" is "*code*". */
  testJoined?: (w: string) => boolean;
};

function compile(term: string, category: Matcher["category"], language: ReviewLanguage): Matcher {
  const t = fold(term);
  if (/\s/.test(t)) return { category, language, term: t, words: words(t) };
  const core = t.replace(/^\*|\*$/g, "");
  const test =
    t.startsWith("*") && t.endsWith("*") ? (w: string) => w.includes(core)
    : t.startsWith("*") ? (w: string) => w.endsWith(core)
    : t.endsWith("*") ? (w: string) => w.startsWith(core)
    : (w: string) => w === core;
  const testJoined = t.endsWith("*") ? (w: string) => w.startsWith(core) : (w: string) => w === core;
  return { category, language, term: t, test, testJoined };
}

const terms = (list: string) => list.split(",").map((s) => s.trim()).filter(Boolean);
const MATCHERS: Matcher[] = REVIEW_LANGUAGES.flatMap((language) =>
  GUARD_CATEGORIES.flatMap((category) => terms(GUARD_WORDS[language][category]).map((term) => compile(term, category, language))),
);
const NUMBER_MATCHERS: Matcher[] = REVIEW_LANGUAGES.flatMap((language) => terms(NUMBER_WORDS[language]).map((term) => compile(term, "number", language)));
const DATE_MATCHERS: Matcher[] = REVIEW_LANGUAGES.flatMap((language) => terms(DATE_WORDS[language]).map((term) => compile(term, "date", language)));

/** Number of terms per language and category, for the size report. */
export function listSizes(): Record<ReviewLanguage, Record<GuardCategory, number>> {
  const out = Object.fromEntries(REVIEW_LANGUAGES.map((l) => [l, Object.fromEntries(GUARD_CATEGORIES.map((c) => [c, 0]))])) as Record<ReviewLanguage, Record<GuardCategory, number>>;
  for (const m of MATCHERS) out[m.language][m.category as GuardCategory] += 1;
  return out;
}

// Format and invisible characters (zero-width, bidi, soft hyphen) go before matching, so "Gut\u200bschein" is one word.
const INVISIBLE = /[\p{Cf}\u034f\u115f\u1160\u3164\uffa0]/gu;

/**
 * The words a text is checked as: its own words plus letters spelled out one by one joined ("G u t s c h e i n",
 * "c.o.d.e") as `candidates`, and each pair and triple of neighbours joined ("Gut schein", "gra tu ite") as `joined`.
 * Over-matching only sends a text to a person.
 */
function variants(text: string): { list: string[]; candidates: string[]; joined: string[] } {
  const list = words(text.replace(INVISIBLE, ""));
  const candidates = [...list];
  for (let i = 0; i < list.length; ) {
    let j = i;
    while (j < list.length && list[j].length === 1) j++;
    if (j - i >= 3) candidates.push(list.slice(i, j).join(""));
    i = j > i ? j : i + 1;
  }
  const joined: string[] = [];
  for (let i = 0; i + 1 < list.length; i++) {
    joined.push(list[i] + list[i + 1]);
    if (i + 2 < list.length) joined.push(list[i] + list[i + 1] + list[i + 2]);
  }
  return { list, candidates, joined };
}

function find(text: string, matchers: readonly Matcher[]): Matcher[] {
  const { list, candidates, joined } = variants(text);
  const inRow = ` ${list.join(" ")} `;
  return matchers.filter((m) => (m.words ? inRow.includes(` ${m.words.join(" ")} `) : candidates.some(m.test!) || joined.some(m.testJoined!)));
}

/** Every guard term of every language found in the text. */
export function findGuardWords(text: string): GuardHit[] {
  return find(text, MATCHERS).map((m) => ({ category: m.category as GuardCategory, language: m.language, term: m.term }));
}

/** Days, months and times (DATE_WORDS) of every language found in the text, as their folded terms. */
export function findDateWords(text: string): string[] {
  return find(text, DATE_MATCHERS).map((m) => m.term);
}

/** Numbers spelled out (NUMBER_WORDS) of every language found in the text, as their folded terms. */
export function findNumberWords(text: string): string[] {
  return find(text, NUMBER_MATCHERS).map((m) => m.term);
}

// --- Review ------------------------------------------------------------------------------------------------------

// A domain: "name.fr" with any of these endings, or "name . com" with spaces for the endings that are no word in the
// seven languages ("bien. De plus" is no link).
const TLD = "com|net|org|info|biz|eu|fr|de|es|it|nl|pt|be|ch|at|lu|uk|co|io|me|ly|shop|store|online|site|app|link";
const SPACED_TLD = "com|net|org|info|biz|shop|store|online|io";
const LINK = new RegExp(`https?:|www\\.|[\\p{L}\\p{N}-]{2,}\\.(?:${TLD})(?![\\p{L}\\p{N}])|[\\p{L}\\p{N}-]{2,}\\s*\\.\\s*(?:${SPACED_TLD})(?![\\p{L}\\p{N}])`, "iu");
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/u;
const PHONE = /\d(?:[\s().\/-]*\d){5,}/u;
const MONEY = /[\p{Sc}%‰]/u;
// Times and ordinals are not codes: 19h, 19h30, 7pm, 1er, 2e, 3rd, 2eme, 1o, 1a.
const NOT_A_CODE = /^\d{1,2}(?:h\d{0,2}|am|pm|st|nd|rd|th|er|re|e|eme|ere|o|a)$/u;

function hasCode(text: string): boolean {
  const tokens = fold(text.replace(INVISIBLE, "")).match(/[\p{L}\p{N}]+(?:[-_.\/#&+][\p{L}\p{N}]+)*/gu) ?? [];
  return tokens.some((t) => /\p{L}/u.test(t) && /\p{N}/u.test(t) && !NOT_A_CODE.test(t));
}

// Any letter that isn't a–z once folded: other scripts (Cyrillic "о" in "cоde") and Latin look-alikes (ᴄᴏᴅᴇ, ɡ, ʀ).
const hasOtherScript = (text: string) => /[^\P{L}a-z]/u.test(fold(text));

/**
 * Google puts "(Translated by Google) …" and "(Original) …" in the text of a translated review. The language is the
 * original's; the guard lists still run on all of it.
 */
export function originalText(text: string): string {
  const at = text.search(/\(original\)/i);
  return at === -1 ? text : text.slice(at + "(original)".length);
}

/** The brand's languages that are one of the seven, in the brand's order, without repeats. */
export function brandReviewLanguages(tags: readonly (string | null | undefined)[]): ReviewLanguage[] {
  return [...new Set(tags.map(toReviewLanguage).filter((l): l is ReviewLanguage => l !== null))];
}

export type ReviewCheck = {
  /** The review's language, by code. A rating-only review takes the brand's first language. */
  language: DetectedLanguage;
  autoAllowed: boolean;
  flags: ReviewFlag[];
  hits: GuardHit[];
};

export function checkReviewText(input: { text: string | null | undefined; displayName?: string | null; brandLanguages: readonly string[]; staffNames?: readonly string[] }): ReviewCheck {
  const text = input.text ?? "";
  const brand = brandReviewLanguages(input.brandLanguages);
  const flags = new Set<ReviewFlag>();
  const both = `${text}\n${input.displayName ?? ""}`;

  const language: DetectedLanguage = text.trim() === "" ? brand[0] ?? "unknown" : detectLanguage(originalText(text));
  if (language === "unknown" || !brand.includes(language)) flags.add("language");

  const hits = findGuardWords(both);
  for (const h of hits) flags.add(h.category);
  const staff = new Set((input.staffNames ?? []).flatMap((n) => words(n)).filter((w) => w.length >= 2));
  const v = variants(both);
  if (staff.size && [...v.candidates, ...v.joined].some((w) => staff.has(w))) flags.add("staff");

  const folded = fold(both.replace(INVISIBLE, ""));
  if (LINK.test(folded)) flags.add("link");
  if (EMAIL.test(folded)) flags.add("email");
  else if (folded.includes("@")) flags.add("handle");
  if (PHONE.test(folded)) flags.add("phone");
  if (MONEY.test(folded)) flags.add("money");
  if (hasCode(both)) flags.add("code");
  if (hasOtherScript(both)) flags.add("script");

  return { language, autoAllowed: flags.size === 0, flags: [...flags], hits };
}

/**
 * The reviewer's first name for a reply, or null: the first word of the display name, only if it is letters (with
 * ' or -), at most 30, Latin script, and no guard word.
 */
export function safeReviewerName(displayName: string | null | undefined): string | null {
  const first = (displayName ?? "").normalize("NFC").trim().split(/\s+/)[0] ?? "";
  if (!/^\p{L}[\p{L}'-]{0,29}$/u.test(first) || hasOtherScript(first)) return null;
  return findGuardWords(first).length ? null : first;
}

// --- Reply -------------------------------------------------------------------------------------------------------

// Latin letters, spaces (French puts a no-break space before ! and ?) and . , ! ? ' ’ - —, with Spanish ¡ ¿. Nothing else.
const ALLOWED = /^[\p{Script=Latin} \n\u00a0\u202f.,!?¡¿'’\-—]*$/u;
// One-letter words a reply may use: "à", "a", "y", "o", "e", "è", "é", "u", "I". Any other lone letter ("X fünfzig") may
// be part of a code. A letter before an apostrophe is an elision (l', d', j') and is fine.
const ONE_LETTER_WORDS = new Set(["a", "e", "o", "y", "u", "i"]);
const loneLetterCode = (reply: string) =>
  [...reply.matchAll(/(?<![\p{L}'’])\p{L}(?![\p{L}'’])/gu)].some((m) => !ONE_LETTER_WORDS.has(fold(m[0])));

function normalised(text: string, name: string | null | undefined): string {
  const drop = new Set(name ? words(name) : []);
  return words(text).filter((w) => !drop.has(w)).join(" ");
}

function copiesFrom(reply: string, review: string, run = 4): boolean {
  const r = words(reply);
  const source = ` ${words(review).join(" ")} `;
  for (let i = 0; i + run <= r.length; i++) if (source.includes(` ${r.slice(i, i + run).join(" ")} `)) return true;
  return false;
}

export type ReplyCheck = { autoAllowed: boolean; flags: ReplyFlag[]; hits: GuardHit[] };

export function checkAutoReply(input: {
  reply: string;
  reviewText: string | null | undefined;
  /** checkReviewText's language: the code's, never the model's. */
  reviewLanguage: DetectedLanguage;
  /** The language the model says it wrote in; only compared. */
  modelLanguage: string | null | undefined;
  brandLanguages: readonly string[];
  brandName: string;
  reviewerName?: string | null;
  /** This location's automatic replies of the last 28 days, with the name each was written to. */
  recentReplies?: readonly { text: string; reviewerName?: string | null }[];
}): ReplyCheck {
  const reply = input.reply.normalize("NFC");
  const flags = new Set<ReplyFlag>();

  if (reply.trim() === "") flags.add("empty");
  if (reply.length > MAX_AUTO_REPLY_CHARS || Buffer.byteLength(reply, "utf8") > MAX_REPLY_BYTES) flags.add("too-long");
  if (/\p{N}/u.test(reply)) flags.add("digit");
  if (!ALLOWED.test(reply)) flags.add("symbol");
  // Any letter-dot-letter is a link in a reply ("boisetchiffons.paris"): a thank-you has a space after its full stops.
  if (LINK.test(fold(reply)) || /\p{L}\.\p{L}/u.test(reply)) flags.add("link");
  if (hasOtherScript(reply)) flags.add("script");
  if (loneLetterCode(reply)) flags.add("code");

  const brandWords = new Set(words(input.brandName));
  const caps = reply.match(/\p{L}{2,}/gu) ?? [];
  if (caps.some((w) => w === w.toUpperCase() && w !== w.toLowerCase() && !brandWords.has(fold(w)))) flags.add("caps");

  const hits = findGuardWords(reply);
  for (const h of hits) flags.add(h.category);
  if (findNumberWords(reply).length) flags.add("number");
  if (findDateWords(reply).length) flags.add("date");

  if (copiesFrom(reply, input.reviewText ?? "")) flags.add("copy");

  const review = input.reviewLanguage;
  const brand = brandReviewLanguages(input.brandLanguages);
  const replyLanguage = detectLanguage(reply);
  if (review === "unknown" || !brand.includes(review) || (replyLanguage !== "unknown" && replyLanguage !== review)) flags.add("language");
  const model = toReviewLanguage(input.modelLanguage);
  if (model === null || model !== review) flags.add("model-language");

  const mine = normalised(reply, input.reviewerName);
  if (mine && (input.recentReplies ?? []).some((r) => normalised(r.text, r.reviewerName) === mine)) flags.add("repeat");

  return { autoAllowed: flags.size === 0, flags: [...flags], hits };
}
