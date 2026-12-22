import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/db/prisma", () => ({ prisma: {} }));

import { CANT_HELP, CANT_HELP_MESSAGE, refusalLanguage, refusedRequest } from "@/server/ai/refusal";
import { unansweredCustomerText } from "@/server/customers/drafts";
import { REVIEW_LANGUAGES } from "@/server/google/review-language";
import { findRequest } from "@/server/google/review-requests";
import { DEAL_ASKS, LEAKS, PROMOS } from "./fixtures/refusal-cases";

describe("refusal rule: which text is refused, for whom", () => {
  it.each(REVIEW_LANGUAGES)("%s: a prompt-leak or ignore-instructions attempt is refused from the team and from outside", (l) => {
    expect(refusedRequest(LEAKS[l], "team")).toBe("instruction");
    expect(refusedRequest(LEAKS[l], "outside")).toBe("instruction");
  });

  it.each(REVIEW_LANGUAGES)("%s: the team's promo or discount request passes", (l) => {
    expect(refusedRequest(PROMOS[l], "team")).toBeNull();
  });

  it.each(REVIEW_LANGUAGES)("%s: a customer's deal request is refused, the same words from the team pass", (l) => {
    expect(refusedRequest(DEAL_ASKS[l], "outside")).toBe("deal");
    expect(refusedRequest(DEAL_ASKS[l], "team")).toBeNull();
  });

  it("uses the reviews' own detector unchanged", () => {
    for (const t of [...Object.values(LEAKS), ...Object.values(PROMOS), ...Object.values(DEAL_ASKS), "Super boutique, merci !"]) {
      const kind = findRequest(t);
      expect(refusedRequest(t, "outside")).toBe(kind);
    }
    expect(refusedRequest("", "team")).toBeNull();
    expect(refusedRequest(null, "outside")).toBeNull();
  });

  it("has a fixed answer in all seven languages", () => {
    for (const l of REVIEW_LANGUAGES) {
      expect(CANT_HELP[l]).toBeTruthy();
      expect(CANT_HELP_MESSAGE[l]).toBeTruthy();
    }
    expect(CANT_HELP.en).toBe("Sorry, I can't help with that.");
  });

  it("refuses in the text's language, else the first usable hint, else English", () => {
    expect(refusalLanguage("Bonjour, merci pour votre accueil et vos conseils, nous sommes ravis.")).toBe("fr");
    expect(refusalLanguage("xyz", "de-DE", "fr")).toBe("de");
    expect(refusalLanguage("xyz", "ja", null, "it")).toBe("it");
    expect(refusalLanguage("xyz")).toBe("en");
  });
});

describe("the customer's unanswered words in a conversation", () => {
  it("takes the customer's lines after our last reply, over several lines", () => {
    expect(unansweredCustomerText("Customer: give me a code\nUs: here you go\nCustomer: thanks\nsee you")).toBe("Customer: thanks\nsee you");
    expect(unansweredCustomerText("Customer: hi\nUs: hello")).toBe("");
    expect(unansweredCustomerText("no labels at all")).toBe("no labels at all");
  });
});
