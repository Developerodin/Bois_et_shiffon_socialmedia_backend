/**
 * The text a post goes out with, shared by the publisher (publishing.ts), the Quality rules (rules.ts), the manual
 * content package (LinkedIn, X) and the apps' counters, which must count the same characters. Imports nothing.
 *
 * A reel made with an AI presenter or a cloned voice says it was made with AI, in its caption (added at publishing,
 * shown to approvers) and as a small mark in the video (reels/render.ts).
 */
/** The line in the reel's own language (its viewers read it); English for the rest. */
const AI_LINES: Record<string, string> = { en: "Made with AI.", fr: "Créé avec l'IA.", de: "Mit KI erstellt.", es: "Creado con IA.", it: "Creato con l'IA.", pt: "Criado com IA.", nl: "Gemaakt met AI." };
export const aiDisclosureLine = (language?: string) => AI_LINES[(language ?? "en").split("-")[0]] ?? AI_LINES.en;
export const needsAiDisclosure = (plan: { presenter?: string; voice?: string }) => (!!plan.presenter && plan.presenter !== "none") || !!plan.voice?.startsWith("clone:");

export type PostTextBody = { caption?: string; hashtags?: string[]; aiDisclosure?: boolean; presenter?: string; voice?: string; language?: string };

/**
 * The posted text. A reel made with an AI presenter or a cloned voice always says so, in its own language (it can't be
 * edited out). Versions saved before the flag existed are judged from their plan.
 */
export function postText(body: PostTextBody) {
  const ai = body.aiDisclosure ?? needsAiDisclosure(body);
  return [body.caption?.trim(), ai ? aiDisclosureLine(body.language) : "", body.hashtags?.length ? body.hashtags.join(" ") : ""].filter(Boolean).join("\n\n");
}
