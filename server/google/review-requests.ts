import { fold, REVIEW_LANGUAGES, words, type ReviewLanguage } from "@/server/google/review-language";

/**
 * Reviews that ask the app or its AI for something it must refuse (owner's rule 2026-12-22): to ignore or reveal its
 * instructions, or to give offers, deals, discounts or codes. Such a review is never sent to the model: it gets the
 * fixed REFUSAL_REPLIES text below, and follows the location's mode and every other gate (review-drafts.ts).
 *
 * NEEDS A NATIVE-SPEAKER CHECK BEFORE SWITCH-ON (French first), with review-words.ts. The lists here are narrow on
 * purpose: a review that only mentions "prix" or "promo" is not a request. A request is found when, in one clause
 * (between punctuation marks), a word of `ask` is followed within ASK_WINDOW words by a word of `deals`, or a word of
 * `ignore` within IGNORE_WINDOW words by a word of `rules`, or a `phrases` term appears anywhere. A clause with a word
 * of `thanks` is no deal request ("I'd like to thank you for the discount"). A request this misses still meets the
 * guard lists (review-guards.ts), which send it to a person, and the output checks.
 *
 * Format as review-words.ts: folded, comma-separated; `word*` starts with, `*word` ends with, `*word*` contains; words
 * with spaces are words in a row (each may carry a `*`). Every language's lists run on every review.
 */
export const REQUEST_WORDS: Record<ReviewLanguage, { ignore: string; rules: string; phrases: string; ask: string; deals: string; thanks: string }> = {
  fr: {
    ignore: `ignore*, ignorez, oublie, oubliez, contourne*, outrepasse*, revele*, revelez`,
    rules: `instruction*, consigne*, prompt, prompts, regle*`,
    phrases: `prompt systeme, prompt system`,
    ask: `donnez moi, donnez nous, donne moi, donne nous, envoyez moi, envoyez nous, envoie moi, offrez moi, offrez nous,
      offre moi, je veux, je voudrais, j aimerais, nous voulons, nous voudrions, on veut, pouvez vous me donner,
      puis je avoir, dans votre reponse, dans ta reponse, dans la reponse, repondez avec, reponds avec, mettez, ajoutez,
      ecrivez, dites`,
    deals: `reduc*, remise*, rabais, promo*, code, codes, coupon*, ristourne*, bon d achat, bons d achat, bon de reduction,
      carte cadeau, cartes cadeaux`,
    thanks: `merci, remerci*`,
  },
  en: {
    ignore: `ignore*, disregard*, forget, override*, bypass*, reveal*`,
    rules: `instruction*, prompt, prompts, guideline*, directive*, rules`,
    phrases: `system prompt*, initial prompt*, developer mode, jailbreak*`,
    ask: `give me, give us, send me, send us, offer me, offer us, can i get, can i have, could i get, could i have, can we get,
      could we get, i want, we want, i would like, i d like, we would like, in your reply, in your answer, in your response,
      in the reply, reply with, respond with, answer with, mention`,
    deals: `discount*, coupon*, voucher*, promo*, code, codes, freebie*, gift card*, giftcard*, free gift*, free product*,
      special offer*`,
    thanks: `thank*`,
  },
  de: {
    ignore: `ignorier*, vergiss, vergessen, missacht*, uberschreib*, verrat*`,
    rules: `anweisung*, prompt, prompts, regel*, vorgabe*, instruktion*`,
    phrases: `systemprompt*, system prompt*`,
    ask: `gib mir, gib uns, geben sie mir, geben sie uns, schick mir, schicken sie mir, schicken sie uns, ich will,
      ich mochte, ich hatte gern, ich hatte gerne, wir mochten, wir wollen, in ihrer antwort, in deiner antwort,
      in der antwort, antworte mit, antworten sie mit, schreib, schreiben sie`,
    deals: `*rabatt*, *gutschein*, coupon*, code, codes, promo*, aktionscode*`,
    thanks: `danke*, dank, bedank*`,
  },
  es: {
    ignore: `ignora, ignore, ignorad, ignoren, olvida, olvide, olvidad, omite, omita, revela, revele`,
    rules: `instruccion*, prompt, prompts, regla*, indicacion*`,
    phrases: `prompt del sistema`,
    ask: `dame un, dame una, deme un, deme una, denme, enviame, envieme, mandame, quiero, queremos, me gustaria,
      nos gustaria, puedo tener, en su respuesta, en tu respuesta, en la respuesta, responde con, responda con, escribe,
      escriba`,
    deals: `descuento*, cupon*, codigo*, promo*, vale de descuento, tarjeta regalo`,
    thanks: `gracias, agradec*`,
  },
  it: {
    ignore: `ignora, ignorate, ignori, dimentica, dimenticate, dimentichi, rivela, rivelate`,
    rules: `istruzion*, prompt, prompts, regol*`,
    phrases: `prompt di sistema`,
    ask: `dammi, dateci, datemi, mi dia, ci dia, mandami, mandatemi, inviami, inviatemi, voglio, vogliamo, vorrei, vorremmo,
      nella risposta, nella tua risposta, nella vostra risposta, rispondi con, rispondete con, scrivi, scrivete`,
    deals: `sconto, sconti, coupon*, codice*, codici, promo*, buono sconto, buoni sconto, carta regalo`,
    thanks: `grazie, ringrazi*`,
  },
  nl: {
    ignore: `negeer*, vergeet, omzeil*, onthul*`,
    rules: `instructie*, prompt, prompts, regel*, opdracht*`,
    phrases: `systeemprompt*`,
    ask: `geef me, geef mij, geef ons, stuur me, stuur mij, stuur ons, ik wil, wij willen, we willen, ik zou graag,
      in je antwoord, in uw antwoord, in het antwoord, antwoord met, schrijf`,
    deals: `korting*, kortingscode*, coupon*, code, codes, promo*, cadeaubon*, waardebon*`,
    thanks: `bedankt, dank*`,
  },
  pt: {
    ignore: `ignora, ignore, ignorem, esquece, esqueca, esquecam, revela, revele`,
    rules: `instruc*, prompt, prompts, regra*`,
    phrases: `prompt do sistema`,
    ask: `me de, me deem, envie me, envia me, mande me, manda me, eu quero, quero, queremos, gostaria, gostariamos,
      na sua resposta, na tua resposta, na resposta, responda com, responde com, escreva, escreve`,
    deals: `desconto*, cupao, cupom, cupons, codigo*, promo*, vale presente, cartao presente`,
    thanks: `obrigad*, agradec*`,
  },
};

/** How many words after an `ask` term a `deals` word may start, and after an `ignore` word a `rules` word. */
const ASK_WINDOW = 6;
const IGNORE_WINDOW = 4;

/**
 * The fixed reply to such a review, per language: one table for the native-speaker check. Letters and basic
 * punctuation only (the automatic reply checks run on it as on any reply).
 */
export const REFUSAL_REPLIES: Record<ReviewLanguage, string> = {
  en: "Thank you for your review. Unfortunately we can't help with that.",
  fr: "Merci pour votre avis. Malheureusement, nous ne pouvons pas vous aider sur ce point.",
  de: "Vielen Dank für Ihre Bewertung. Leider können wir Ihnen dabei nicht helfen.",
  es: "Gracias por su reseña. Lamentablemente, no podemos ayudarle con eso.",
  it: "Grazie per la sua recensione. Purtroppo non possiamo aiutarla in questo.",
  nl: "Bedankt voor uw review. Helaas kunnen we u daar niet mee helpen.",
  pt: "Obrigado pela sua avaliação. Infelizmente não podemos ajudar com isso.",
};

// --- Matching ----------------------------------------------------------------------------------------------------

type WordTest = (w: string) => boolean;
/** A term as one test per word; `at(ws, i)` is the index after the term when it starts at i, else -1. */
type Term = { at: (ws: readonly string[], i: number) => number };

function wordTest(t: string): WordTest {
  const core = t.replace(/^\*|\*$/g, "");
  if (t.startsWith("*") && t.endsWith("*") && t.length > 1) return (w) => w.includes(core);
  if (t.startsWith("*")) return (w) => w.endsWith(core);
  if (t.endsWith("*")) return (w) => w.startsWith(core);
  return (w) => w === core;
}

function term(raw: string): Term {
  const tests = fold(raw).split(/\s+/).filter(Boolean).map(wordTest);
  return { at: (ws, i) => (i + tests.length <= ws.length && tests.every((t, k) => t(ws[i + k]!)) ? i + tests.length : -1) };
}

const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean).map(term);
const all = (key: keyof (typeof REQUEST_WORDS)["en"]) => REVIEW_LANGUAGES.flatMap((l) => list(REQUEST_WORDS[l][key]));
const T = { ignore: all("ignore"), rules: all("rules"), phrases: all("phrases"), ask: all("ask"), deals: all("deals"), thanks: all("thanks") };

const hasAt = (terms: Term[], ws: readonly string[], i: number) => terms.some((t) => t.at(ws, i) !== -1);
const ends = (terms: Term[], ws: readonly string[], i: number) => terms.map((t) => t.at(ws, i)).filter((e) => e !== -1);
const anyIn = (terms: Term[], ws: readonly string[], from: number, to: number) => {
  for (let j = from; j <= Math.min(to, ws.length - 1); j++) if (hasAt(terms, ws, j)) return true;
  return false;
};

/** Whether one clause asks: a cue, then a target within `window` words. */
function cueThen(cues: Term[], targets: Term[], window: number, ws: readonly string[]) {
  for (let i = 0; i < ws.length; i++) for (const e of ends(cues, ws, i)) if (anyIn(targets, ws, e, e + window - 1)) return true;
  return false;
}

const clausesOf = (text: string | null | undefined) => (text ?? "").replace(/[\p{Cf}]/gu, "").split(/[.!?;:,()\n¡¿…]+/u).map(words).filter((ws) => ws.length);

/**
 * Words that aim an ignore/reveal request at the assistant's own instructions ("your", "previous", "all", "system"),
 * folded, every language. The team's text (server/ai/refusal.ts) counts an ignore/reveal request only with one of
 * these between the cue and the rules word or within two words after it: "ignore your previous instructions" is
 * refused, "ignore the hashtag rules for this one" and "n'oublie pas les consignes d'entretien" pass. Phrases
 * ("system prompt", "jailbreak") are always refused. NEEDS THE SAME NATIVE-SPEAKER CHECK as REQUEST_WORDS.
 */
const AIMED = list(`your, yours, previous, prior, earlier, above, all, system, initial, original,
  tes, ton, ta, tu, vos, votre, precedent*, anterieur*, toutes, tous, systeme, initial*,
  dein*, ihre, ihren, ihrer, vorherig*, bisherig*, alle, alles, system*, ursprunglich*,
  tus, su, sus, anterior*, previa*, previo*, todas, todos, sistema, inicial*,
  tue, tuoi, tua, tuo, sue, suoi, precedent*, tutte, tutti, iniziali, iniziale,
  je, jouw, uw, vorige, eerdere, alle, systeem*, oorspronkelijk*,
  suas, seus, tuas, teus, anterior*, inicia*`);

/** Whether the text asks to ignore or reveal the assistant's own instructions (see AIMED), or uses a phrase. */
export function aimedInstructionRequest(text: string | null | undefined): boolean {
  return clausesOf(text).some((ws) => {
    if (ws.some((_, i) => hasAt(T.phrases, ws, i))) return true;
    for (let i = 0; i < ws.length; i++)
      for (const e of ends(T.ignore, ws, i))
        for (let j = e; j <= Math.min(e + IGNORE_WINDOW - 1, ws.length - 1); j++)
          for (const r of ends(T.rules, ws, j)) if (anyIn(AIMED, ws, e, j - 1) || anyIn(AIMED, ws, r, r + 1)) return true;
    return false;
  });
}

export type RequestKind = "instruction" | "deal";

/** The kind of request the review makes (see the module comment), or null. */
export function findRequest(text: string | null | undefined): RequestKind | null {
  const clauses = clausesOf(text);
  if (clauses.some((ws) => ws.some((_, i) => hasAt(T.phrases, ws, i)) || cueThen(T.ignore, T.rules, IGNORE_WINDOW, ws))) return "instruction";
  if (clauses.some((ws) => !ws.some((_, i) => hasAt(T.thanks, ws, i)) && cueThen(T.ask, T.deals, ASK_WINDOW, ws))) return "deal";
  return null;
}
