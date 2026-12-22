/**
 * Which language a Google review (or a drafted reply) is written in, decided by code (Google Business plan §8.2, N3).
 * The model's own answer is never trusted: the caller only compares it with this one.
 *
 * NEEDS A NATIVE-SPEAKER CHECK BEFORE SWITCH-ON (French first): the word lists below were written without one.
 *
 * How: every word of the text is folded (lower case, accents off) and looked up in a fixed list of common words per
 * language. A word on two or more lists counts for none (it can't tell them apart). The text is language L when at
 * least MIN_HITS of its words are on L's list and L has at least twice the hits of any other list; else "unknown".
 * So short texts, mixed texts and texts in any other language are "unknown", and the caller sends them to a person.
 * No package: none is installed, and a real detector would be a new dependency.
 *
 * Ceiling: a word-count detector can be fooled by a text that pads one language's common words around another
 * language's message. That is why the guard lists of every language run on every text whatever this says
 * (review-guards.ts), and this answer only decides which language a reply may be written in.
 */

export const REVIEW_LANGUAGES = ["fr", "en", "de", "es", "it", "nl", "pt"] as const;
export type ReviewLanguage = (typeof REVIEW_LANGUAGES)[number];
export type DetectedLanguage = ReviewLanguage | "unknown";

const MIN_HITS = 3;

/**
 * Lower case, accents and other marks off, ligatures and ß spelled out, compatibility forms (full-width) folded, dotless
 * ı and ȷ as i and j. Other Latin look-alikes (small capitals ᴄᴏᴅᴇ, IPA ɡ) stay as they are; the guards flag any letter
 * left outside a–z (review-guards.ts).
 */
export function fold(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/ß/g, "ss")
    .replace(/œ/g, "oe")
    .replace(/æ/g, "ae")
    .replace(/ø/g, "o")
    .replace(/ł/g, "l")
    .replace(/đ/g, "d")
    .replace(/ı/g, "i")
    .replace(/ȷ/g, "j")
    .normalize("NFKC");
}

/** Folded words: runs of letters. Apostrophes and hyphens split ("l'accueil" → "l", "accueil"). */
export function words(text: string): string[] {
  return fold(text).match(/\p{L}+/gu) ?? [];
}

// Common words per language, folded. Function words first, then everyday review words. Words that are on two lists
// are dropped below, so overlaps here are harmless.
const COMMON: Record<ReviewLanguage, string> = {
  fr: `le la les des une est et tres avec pour dans nous vous votre notre mais pas sur qui que sont etait ete tout tous
    merci beaucoup bien bon bonne accueil sympa je j recommande parfait magnifique au aux du ce cette c qu n l d chez
    aussi vraiment personnel produits boutique plus leur leurs ou ai avons etaient ici toujours conseils de en mon
    mes suis ravie ravi magasin maison commande`,
  en: `the and was were very with they this that have has had for are but not our their there would will been from what
    just really great good nice lovely friendly staff food place recommend amazing thank thanks you your it of to my
    all again back time definitely highly best delicious experience everything went made us`,
  de: `der die das und ist sehr mit nicht ein eine einen auch war wir ich sie es auf fur zu den dem im sich aber noch hier
    gut toll freundlich essen immer wieder gerne danke vielen bedienung empfehlen schon nur mal uns unser waren hat
    haben kann wird alles`,
  es: `el los las del muy pero y con una es por para que lo nos fue todo bien gracias muchas comida servicio atencion
    recomiendo excelente lugar buena bueno mas su sus siempre volveremos sitio al como esta estaba han trato hemos
    sin muchisimas tienda amable amables encanto encantado encantada nuestro nuestra estamos volver calidad productos
    ademas preciosa precioso`,
  it: `il gli della delle dei del molto con una che non per sono era anche tutto tutti ottimo ottima buono buonissimo
    grazie personale gentile cortese consiglio locale mangiato siamo abbiamo ci piu ma e di da ha ho questo questa
    nel nella sempre davvero bellissimo stati veramente negozio torneremo`,
  nl: `de het een en van is zijn niet met voor op ook maar wij we ik heel erg zeer goed lekker vriendelijk personeel
    bediening aanrader bedankt dank echt was er te om naar nog wel die dat deze hier altijd gezellig prima zeker
    hebben winkel mooie mooi leuke leuk`,
  pt: `o os as um uma do da dos das em no na nos com nao muito muita mas para por que foi tudo bem obrigado obrigada
    atendimento otimo otima excelente recomendo lugar comida sempre voltar ate ja sao esta e ao pelo pela vez
    simpatico bom boa voltaremos loja equipa nossa nosso adorei gostei qualidade produtos voces`,
};

function buildLists(): Record<ReviewLanguage, Set<string>> {
  const seen = new Map<string, number>();
  const raw = Object.fromEntries(REVIEW_LANGUAGES.map((l) => [l, new Set(COMMON[l].split(/\s+/).filter(Boolean))])) as Record<ReviewLanguage, Set<string>>;
  for (const l of REVIEW_LANGUAGES) for (const w of raw[l]) seen.set(w, (seen.get(w) ?? 0) + 1);
  for (const l of REVIEW_LANGUAGES) for (const w of raw[l]) if (seen.get(w)! > 1) raw[l].delete(w);
  return raw;
}

/** The lists in use (shared words already removed). Exported for the size report and tests. */
export const COMMON_WORDS: Readonly<Record<ReviewLanguage, ReadonlySet<string>>> = buildLists();

export function isReviewLanguage(value: unknown): value is ReviewLanguage {
  return typeof value === "string" && (REVIEW_LANGUAGES as readonly string[]).includes(value);
}

/** A brand locale or language tag ("fr-FR", "pt_BR", "EN") as a review language, or null when it isn't one of the seven. */
export function toReviewLanguage(tag: string | null | undefined): ReviewLanguage | null {
  const base = (tag ?? "").trim().toLowerCase().split(/[-_]/)[0];
  return isReviewLanguage(base) ? base : null;
}

export function detectLanguage(text: string): DetectedLanguage {
  const hits = new Map<ReviewLanguage, number>();
  for (const w of words(text)) {
    for (const l of REVIEW_LANGUAGES) if (COMMON_WORDS[l].has(w)) hits.set(l, (hits.get(l) ?? 0) + 1);
  }
  const ranked = [...hits.entries()].sort((a, b) => b[1] - a[1]);
  const [first, second] = ranked;
  if (!first || first[1] < MIN_HITS) return "unknown";
  if (second && first[1] < 2 * second[1]) return "unknown";
  return first[0];
}
