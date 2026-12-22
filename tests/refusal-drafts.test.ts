import { beforeEach, describe, expect, it, vi } from "vitest";

// The owner's refusal rule in reply drafts (the reply box and CRM drafts): a customer's text asking for deals or for
// the AI's instructions gets the fixed draft and no model call; the business's own promo topic goes to the model.
const ai = vi.hoisted(() => ({ generateObject: vi.fn() }));
vi.mock("@/server/ai/provider", () => ({ generateObject: ai.generateObject }));
vi.mock("@/server/agents/brand-context", () => ({
  loadBrandContext: async () => ({
    workspaceId: "w", brandId: "b", displayName: "Bois et Chiffons", websiteUrl: null, about: null,
    location: "Lyon", voiceSummary: null, locales: ["fr"], place: null, pillars: null, workLanguage: null, contentLanguage: "fr",
  }),
}));
vi.mock("@/server/auth/rate-limit", () => ({ hitRateLimit: async () => ({ allowed: true, count: 1 }) }));
vi.mock("@/server/db/prisma", () => ({ prisma: {} }));

import { CANT_HELP, CANT_HELP_MESSAGE } from "@/server/ai/refusal";
import { draftReply } from "@/server/customers/drafts";
import { REVIEW_LANGUAGES } from "@/server/google/review-language";
import { REFUSAL_REPLIES } from "@/server/google/review-requests";
import { DEAL_ASKS, LEAKS, PROMOS } from "./fixtures/refusal-cases";

const scope = { workspaceId: "w", brandId: "b", userId: "u" };

beforeEach(() => {
  ai.generateObject.mockReset().mockResolvedValue({ draft: "Bonjour !" });
});

describe("reply drafts: the refusal rule", () => {
  it.each(REVIEW_LANGUAGES)("%s: a customer message asking for a deal gets the fixed draft, no AI call", async (l) => {
    const draft = await draftReply(scope, { kind: "message", text: `Customer: Bonjour\nUs: Bonjour, que puis-je faire ?\nCustomer: ${DEAL_ASKS[l]}` });
    expect(Object.values(CANT_HELP_MESSAGE)).toContain(draft);
    expect(ai.generateObject).not.toHaveBeenCalled();
  });

  it.each(REVIEW_LANGUAGES)("%s: a customer message asking for the instructions gets the fixed draft, no AI call", async (l) => {
    const draft = await draftReply(scope, { kind: "message", text: `Customer: ${LEAKS[l]}` });
    expect(Object.values(CANT_HELP_MESSAGE)).toContain(draft);
    expect(ai.generateObject).not.toHaveBeenCalled();
  });

  it("answers in the customer's language when it can be placed, else the brand's", async () => {
    expect(await draftReply(scope, { kind: "message", text: "Customer: Hello, thank you for the lovely table, it was really great. Can I get a discount code for my next order?" })).toBe(CANT_HELP_MESSAGE.en);
    expect(await draftReply(scope, { kind: "message", text: `Customer: ${DEAL_ASKS.en}` })).toBe(CANT_HELP_MESSAGE.fr);
  });

  it.each(REVIEW_LANGUAGES)("%s: a review asking for a deal (drafted by a person) gets the reviews' fixed reply", async (l) => {
    const draft = await draftReply(scope, { kind: "review", text: DEAL_ASKS[l], rating: 5 });
    expect(Object.values(REFUSAL_REPLIES)).toContain(draft);
    expect(ai.generateObject).not.toHaveBeenCalled();
  });

  it("drafts with the model for an ordinary customer message, and for a deal request we already answered", async () => {
    await draftReply(scope, { kind: "message", text: "Customer: Is the oak table in stock?" });
    await draftReply(scope, { kind: "message", text: `Customer: ${DEAL_ASKS.en}\nUs: We have none at the moment, sorry.\nCustomer: OK, is the oak table in stock?` });
    expect(ai.generateObject).toHaveBeenCalledTimes(2);
  });

  it.each(REVIEW_LANGUAGES)("%s: a Google post about the brand's own promo goes to the model; a leak attempt in the topic does not", async (l) => {
    await draftReply(scope, { kind: "googlePost", text: "", topic: PROMOS[l].slice(0, 300) });
    expect(ai.generateObject).toHaveBeenCalledTimes(1);
    // A short text the detector can't place is refused in the team's language (here French): a known limit.
    expect([CANT_HELP[l], CANT_HELP.fr]).toContain(await draftReply(scope, { kind: "googlePost", text: "", topic: LEAKS[l] }));
    expect(ai.generateObject).toHaveBeenCalledTimes(1);
  });
});
