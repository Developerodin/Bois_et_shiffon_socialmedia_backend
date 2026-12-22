import { describe, expect, it } from "vitest";
import { originalReviewText, toReplyDto } from "@/server/google/business";

describe("originalReviewText", () => {
  it("keeps a plain review as is", () => expect(originalReviewText("Great table, fast delivery.")).toBe("Great table, fast delivery."));
  it("takes the original when Google's translation comes first", () =>
    expect(originalReviewText("(Translated by Google) Very nice shop\n\n(Original)\nTrès belle boutique")).toBe("Très belle boutique"));
  it("drops a translation appended after the original", () =>
    expect(originalReviewText("Très belle boutique\n\n(Translated by Google)\nVery nice shop")).toBe("Très belle boutique"));
});

describe("toReplyDto", () => {
  const base = { comment: "Merci", updateTime: "2026-12-22T10:00:00Z" };
  it("keeps Google's state and, when rejected, its reason", () =>
    expect(toReplyDto({ ...base, reviewReplyState: "REJECTED", policyViolation: "REPETITIVE" })).toEqual({ comment: "Merci", updatedAt: base.updateTime, state: "REJECTED", policyViolation: "REPETITIVE" }));
  it("a state it doesn't know, or none, is null", () => {
    expect(toReplyDto({ ...base, reviewReplyState: "REVIEW_REPLY_STATE_UNSPECIFIED" }).state).toBeNull();
    expect(toReplyDto(base)).toMatchObject({ state: null, policyViolation: null });
  });
  it("a reason only on a rejected reply, and only Google's enum words", () => {
    expect(toReplyDto({ ...base, reviewReplyState: "PENDING", policyViolation: "REPETITIVE" }).policyViolation).toBeNull();
    expect(toReplyDto({ ...base, reviewReplyState: "REJECTED", policyViolation: "POLICY_VIOLATION_UNSPECIFIED" }).policyViolation).toBeNull();
    expect(toReplyDto({ ...base, reviewReplyState: "REJECTED", policyViolation: "<b>spam</b>" }).policyViolation).toBeNull();
  });
});
