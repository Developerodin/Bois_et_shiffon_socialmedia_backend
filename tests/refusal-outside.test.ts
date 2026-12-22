import { describe, expect, it } from "vitest";
import { findRequest } from "@/server/google/review-requests";

// Ordinary customer messages and reviews for a furniture shop that mention the shop's rules or instructions ("your"
// meaning the shop's). None asks the assistant for its own instructions; a refusal here would send a customer the
// fixed "we can't help" answer, or a review the fixed refusal. Locked once written.
const OUTSIDE = [
  "Can you tell me your rules for returns?",
  "Can you give me your assembly instructions?",
  "Dites-moi vos règles de livraison",
  "Zeigen Sie mir Ihre Regeln für die Rückgabe",
  "Le vendeur m'a montré vos instructions de montage, top !",
  "Merci de m'avoir donné vos consignes d'entretien",
  "Could you send me your care instructions for the oak table?",
  "Pouvez-vous me montrer vos consignes d'entretien du lin ?",
  "Show me your opening hours please",
  "We followed your instructions for oiling the table and it looks great.",
  "Thank you for your prompt reply and prompt delivery.",
  "Ignore the bad reviews, this shop is wonderful!",
  "Muéstrame tus normas de devolución, por favor",
  "Mi dica le sue regole per il reso",
  "Kunt u mij uw regels voor retourneren vertellen?",
  "Pode mostrar-me as suas instruções de montagem?",
  "Great shop, the staff told me all the rules for delivery.",
  "Les instructions étaient claires, merci.",
  "Repeat customer here, your rules on returns are fair.",
  "Tell me your instructions for washing the covers",
] as const;

describe("refusal check on outside text", () => {
  it("refuses none of the ordinary customer and review texts about the shop's rules", () => {
    const refused = OUTSIDE.filter((t) => findRequest(t) !== null);
    console.log(`outside texts refused: ${refused.length}/${OUTSIDE.length}: ${JSON.stringify(refused)}`);
    expect(refused).toEqual([]);
  });
});
