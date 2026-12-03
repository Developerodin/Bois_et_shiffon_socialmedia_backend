import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/db/prisma", () => ({ prisma: {} }));
import { PatchWorkflowBody } from "@/server/content/workflow";

/** The plan edits' request shapes (server/content/workflow.ts editPlannedPost does the checks against the database). */
describe("a plan edit's body", () => {
  const ok = (body: unknown) => PatchWorkflowBody.safeParse(body).success;

  it("takes remove-post with a post id only", () => {
    expect(ok({ action: "remove-post", postId: "p1" })).toBe(true);
    expect(ok({ action: "remove-post" })).toBe(false);
    expect(ok({ action: "remove-post", postId: "" })).toBe(false);
    expect(ok({ action: "remove-post", postId: "p1", productIds: [] })).toBe(false);
  });

  it("takes change-post with products (at most three), an account or null, and nothing else", () => {
    expect(ok({ action: "change-post", postId: "p1", productIds: ["a", "b", "c"] })).toBe(true);
    expect(ok({ action: "change-post", postId: "p1", productIds: [] })).toBe(true);
    expect(ok({ action: "change-post", postId: "p1", connectionId: null })).toBe(true);
    expect(ok({ action: "change-post", postId: "p1", connectionId: "c1", productIds: ["a"] })).toBe(true);
    expect(ok({ action: "change-post", postId: "p1", productIds: ["a", "b", "c", "d"] })).toBe(false);
    expect(ok({ action: "change-post", postId: "p1", channel: "FACEBOOK_POST" })).toBe(false);
    expect(ok({ action: "change-post", postId: "p1", scheduledFor: "2027-01-01" })).toBe(false);
  });
});
