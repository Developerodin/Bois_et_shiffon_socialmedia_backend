import { describe, expect, it } from "vitest";
import { CONSENT_APPROVED, CONSENT_TEXT, CONSENT_VERSION, consentLanguage, consentValid } from "@/server/google/review-reply-settings";

/** The consent text for automatic review replies, as the owner approved it on 2026-12-22. */
describe("review-reply consent text", () => {
  it("is the approved wording, in English and French, under one new version", () => {
    expect(CONSENT_TEXT.en).toBe(
      "We agree that the app may post replies to our Google reviews without a person approving each one. The replies are written by AI, only for reviews with the star ratings chosen above, and only after the hold time, during which team members who can publish can stop them. We can turn this off at any time.",
    );
    expect(CONSENT_TEXT.fr).toBe(
      "Nous acceptons que l'application publie des réponses à nos avis Google sans qu'une personne valide chacune d'elles. Les réponses sont rédigées par une IA, uniquement pour les avis ayant le nombre d'étoiles choisi ci-dessus, et seulement après le délai d'attente, pendant lequel les membres de l'équipe autorisés à publier peuvent les arrêter. Nous pouvons désactiver cette option à tout moment.",
    );
    expect(CONSENT_APPROVED).toBe(true);
    expect(CONSENT_VERSION).toBe(2);
  });

  it("consent given to the draft text (version 1) is needed again", () => {
    expect(consentValid({ consentAt: new Date(), consentVersion: 1 })).toBe(false);
    expect(consentValid({ consentAt: new Date(), consentVersion: CONSENT_VERSION })).toBe(true);
  });

  it("French for a brand whose first language is French, else English", () => {
    expect(consentLanguage(["fr"])).toBe("fr");
    expect(consentLanguage(["fr-FR", "en"])).toBe("fr");
    expect(consentLanguage(["en", "fr"])).toBe("en");
    expect(consentLanguage(["de"])).toBe("en");
    expect(consentLanguage(["xx", "fr"])).toBe("fr");
    expect(consentLanguage([])).toBe("en");
    expect(consentLanguage(null)).toBe("en");
    expect(consentLanguage("fr")).toBe("en");
  });
});
