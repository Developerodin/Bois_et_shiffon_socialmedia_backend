import { describe, expect, it } from "vitest";
import { blockedRewrites, capReached, MAX_AUTO_REWRITES, personOnlyBlockers, type VersionStep } from "@/server/content/rewrite-cap";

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
