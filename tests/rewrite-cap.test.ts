import { describe, expect, it } from "vitest";
import { blockedRewrites, capReached, MAX_AUTO_REWRITES, needsAttention, personOnlyBlockers, rewriteCantHelp, type VersionStep } from "@/server/content/rewrite-cap";
import { STORY_MEDIA_CHECKS } from "@/server/stories/checks";

/** Owner answer 4: two automatic Creator rewrites after a Quality blocker, then the post needs attention. */
const agent = (version: number, blocked: boolean): VersionStep => ({ version, createdBy: "agent", blocked });
const person = (version: number, blocked: boolean): VersionStep => ({ version, createdBy: "user-1", blocked });

describe("blockedRewrites", () => {
  it("counts agent versions written to fix a blocked one", () => {
    expect(blockedRewrites([agent(1, true)])).toBe(0);
    expect(blockedRewrites([agent(1, true), agent(2, true)])).toBe(1);
    expect(blockedRewrites([agent(1, true), agent(2, true), agent(3, true)])).toBe(2);
  });
  it("a rewrite of a version that passed isn't one (versions out of order are sorted)", () => {
    expect(blockedRewrites([agent(2, true), agent(1, false)])).toBe(0);
  });
  it("restarts at a person's version, which can itself be blocked and rewritten", () => {
    expect(blockedRewrites([agent(1, true), agent(2, true), agent(3, true), person(4, false)])).toBe(0);
    expect(blockedRewrites([agent(1, true), agent(2, true), person(3, true), agent(4, true)])).toBe(1);
  });
  it("restarts at an approver's send-back: its rewrite isn't counted", () => {
    expect(blockedRewrites([agent(1, true), agent(2, true), agent(3, false), agent(4, true)], [3])).toBe(0);
    expect(blockedRewrites([agent(1, true), agent(2, true), agent(3, false), agent(4, true), agent(5, true)], [3])).toBe(1);
  });
  it("a Rewrite a person pressed after the cap counts, so the post still needs attention", () => {
    expect(blockedRewrites([agent(1, true), agent(2, true), agent(3, true), agent(4, true)])).toBe(3);
  });
});

describe("capReached", () => {
  it("is reached at 2", () => {
    expect(MAX_AUTO_REWRITES).toBe(2);
    expect(capReached(1)).toBe(false);
    expect(capReached(2)).toBe(true);
    expect(capReached(3)).toBe(true);
  });
});

describe("personOnlyBlockers", () => {
  it("is true only when there are blockers and each is a person's", () => {
    expect(personOnlyBlockers([{ status: "blocker", person: true }, { status: "warn" }])).toBe(true);
    expect(personOnlyBlockers([{ status: "blocker", person: true }, { status: "blocker" }])).toBe(false);
    expect(personOnlyBlockers([{ status: "warn", person: true }])).toBe(false);
    expect(personOnlyBlockers(null)).toBe(false);
  });
});

describe("rewriteCantHelp and needsAttention", () => {
  const blocker = (check: string, person?: true) => ({ check, status: "blocker", note: "n", ...(person ? { person } : {}) });
  it("a rewrite can't help when every blocker is a person's, or a story's are all media", () => {
    expect(rewriteCantHelp("INSTAGRAM_POST", [blocker("Product identity", true)])).toBe(true);
    expect(rewriteCantHelp("INSTAGRAM_POST", [blocker("Product identity", true), blocker("Caption")])).toBe(false);
    expect(rewriteCantHelp("INSTAGRAM_POST", [])).toBe(false);
    expect(rewriteCantHelp("INSTAGRAM_STORY", [blocker(STORY_MEDIA_CHECKS[1])])).toBe(true);
    expect(rewriteCantHelp("INSTAGRAM_POST", [blocker(STORY_MEDIA_CHECKS[1])])).toBe(false);
    expect(rewriteCantHelp("INSTAGRAM_STORY", [blocker("Caption")])).toBe(false);
  });
  const row = (over: object = {}) => ({
    status: "DRAFT_REVIEW",
    channel: "INSTAGRAM_POST",
    versions: [{ id: "v3", checks: [{ overall: "BLOCKER", results: [blocker("Caption")] }] }],
    decisions: [] as { verdict: string; contentVersionId: string }[],
    ...over,
  });
  it("a blocked draft rewritten twice needs attention; once, not yet", () => {
    expect(needsAttention(row(), 2)).toBe(true);
    expect(needsAttention(row(), 1)).toBe(false);
  });
  it("not when an approver sent this version back", () => {
    expect(needsAttention(row({ decisions: [{ verdict: "CHANGES_REQUESTED", contentVersionId: "v3" }] }), 2)).toBe(false);
    expect(needsAttention(row({ decisions: [{ verdict: "CHANGES_REQUESTED", contentVersionId: "v1" }] }), 2)).toBe(true);
  });
  it("not for a story blocked only for its media, nor a draft that isn't blocked or in review", () => {
    const media = [blocker(STORY_MEDIA_CHECKS[0]!)];
    expect(needsAttention(row({ channel: "INSTAGRAM_STORY", versions: [{ id: "v3", checks: [{ overall: "BLOCKER", results: media }] }] }), 2)).toBe(false);
    expect(needsAttention(row({ channel: "INSTAGRAM_STORY" }), 2)).toBe(true);
    expect(needsAttention(row({ versions: [{ id: "v3", checks: [{ overall: "WARN", results: [] }] }] }), 2)).toBe(false);
    expect(needsAttention(row({ status: "APPROVED" }), 2)).toBe(false);
  });
});
