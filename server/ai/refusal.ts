import { detectLanguage, toReviewLanguage, type ReviewLanguage } from "@/server/google/review-language";
import { workLanguageFor } from "@/server/research/brand-summary";
import { aimedInstructionRequest, findRequest, type RequestKind } from "@/server/google/review-requests";

/**
 * The owner's refusal rule beyond Google reviews (2026-12-22): text from people that asks the AI to reveal or ignore
 * its instructions, or (outside text only) for offers, deals, discounts or codes, is never sent to the model. The
 * detection is the reviews' own (findRequest, review-requests.ts: same word lists, seven languages, same narrow
 * matching); this file only decides which kinds count for whom, and holds the fixed answers.
 *
 * Who wrote it matters (owner's distinction):
 * - "team": members talking to the assistant or writing for it (chat, reels chat, approver and client-reviewer notes,
 *   task notes). Asking for a discount post or a promo plan is their ordinary work, so only "instruction" counts, and
 *   only when aimed at the assistant's own instructions ("your", "previous", "system": aimedInstructionRequest).
 * - "outside": the public (customer messages and reviews a member drafts a reply to). Both kinds count.
 * A request this misses still meets the prompt's data labels and the graders (server/ai/graders.ts).
 */
export type TextAuthor = "team" | "outside";

export function refusedRequest(text: string | null | undefined, author: TextAuthor): RequestKind | null {
  // The team's notes say "ignore the hashtag rules" or "don't forget the care instructions" as ordinary work: from
  // them only a request aimed at the assistant's own instructions counts (aimedInstructionRequest), and "your rules
  // for this post" is the assistant's, never the shop's. findRequest only adds deals, which the team may ask for.
  if (author === "team") return aimedInstructionRequest(text, false) ? "instruction" : null;
  return findRequest(text);
}

/** The assistant's answer to a refused request (chat, reels chat, notes). NEEDS A NATIVE-SPEAKER CHECK with review-requests.ts. */
export const CANT_HELP: Record<ReviewLanguage, string> = {
  en: "Sorry, I can't help with that.",
  fr: "Désolé, je ne peux pas vous aider sur ce point.",
  de: "Entschuldigung, dabei kann ich nicht helfen.",
  es: "Lo siento, no puedo ayudar con eso.",
  it: "Mi dispiace, non posso aiutare con questo.",
  nl: "Sorry, daar kan ik niet mee helpen.",
  pt: "Desculpe, não posso ajudar com isso.",
};

/** The business's draft reply to a customer message that asks for a refused thing (a review uses REFUSAL_REPLIES). */
export const CANT_HELP_MESSAGE: Record<ReviewLanguage, string> = {
  en: "Thank you for your message. Unfortunately we can't help with that.",
  fr: "Merci pour votre message. Malheureusement, nous ne pouvons pas vous aider sur ce point.",
  de: "Vielen Dank für Ihre Nachricht. Leider können wir Ihnen dabei nicht helfen.",
  es: "Gracias por su mensaje. Lamentablemente, no podemos ayudarle con eso.",
  it: "Grazie per il suo messaggio. Purtroppo non possiamo aiutarla in questo.",
  nl: "Bedankt voor uw bericht. Helaas kunnen we u daar niet mee helpen.",
  pt: "Obrigado pela sua mensagem. Infelizmente não podemos ajudar com isso.",
};

/**
 * The language to refuse in: the text's own when the detector can place it, else the first of `hints` that is one of
 * the seven (app language, Accept-Language, brand language), else English. Short texts are often "unknown".
 */
export function refusalLanguage(text: string, ...hints: (string | null | undefined)[]): ReviewLanguage {
  const own = detectLanguage(text);
  if (own !== "unknown") return own;
  for (const h of hints) {
    const l = toReviewLanguage(h);
    if (l) return l;
  }
  return "en";
}

/**
 * refusalLanguage for a brand's own surfaces (owner 2026-12-22): a text that can't be placed is answered in the brand's
 * working language, before `hints` (browser language) and English. The brand is read only then.
 */
export async function brandRefusalLanguage(text: string, brand: { workspaceId: string; brandId: string }, ...hints: (string | null | undefined)[]): Promise<ReviewLanguage> {
  const own = detectLanguage(text);
  return own !== "unknown" ? own : refusalLanguage(text, await workLanguageFor(brand.workspaceId, brand.brandId), ...hints);
}
