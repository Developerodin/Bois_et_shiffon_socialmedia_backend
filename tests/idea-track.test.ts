import { describe, expect, it } from "vitest";
import { parseTrackQuery } from "@/server/content/idea-track";
import { POST_PATH, postPlace, postStage, postStep } from "@/shared";

describe("the step a post is at", () => {
  it("says each status's step, and the rejected and running ones the stages leave out", () => {
    const step = (status: string) => postStep({ status });
    expect(["PLANNED", "BRIEF_READY", "DRAFT_REVIEW", "AWAITING_APPROVAL", "APPROVED", "SCHEDULED", "PUBLISHED", "REVIEWED", "BLOCKED", "REJECTED"].map(step))
      .toEqual(["planned", "brief", "check", "awaiting", "approved", "scheduled", "published", "published", "attention", "rejected"]);
    expect(postStep({ status: "BRIEF_READY" }, true)).toBe("writing");
  });

  it("puts a publish that went wrong before the status", () => {
    expect(postStep({ status: "APPROVED", publishIssue: "FAILED" })).toBe("attention");
  });

  it("gives a reel its person writes a step, though no agent stage has it", () => {
    const reel = { status: "BRIEF_READY", brief: { handReel: true } };
    expect(postStage(reel)).toBeNull();
    expect(postStep(reel)).toBe("brief");
  });

  it("places every status on the path, a stopped post where it stopped", () => {
    expect(POST_PATH[postPlace("REJECTED")]).toBe("awaiting");
    expect(POST_PATH[postPlace("BLOCKED")]).toBe("check");
    expect(POST_PATH[postPlace("REVIEWED")]).toBe("published");
    expect(postPlace("SOMETHING_NEW")).toBe(0);
  });
});

describe("Track's query", () => {
  const parse = (q: string) => parseTrackQuery(new URLSearchParams(q));
  it("reads the filters and refuses what makes no sense", () => {
    expect(parse("q=oak&step=awaiting&from=2026-12-01&to=2026-12-31&page=2")).toMatchObject({ q: "oak", step: "awaiting", from: "2026-12-01", to: "2026-12-31", page: 2 });
    for (const bad of ["step=done", "from=2026-02-30", "page=0", "rest=100000", "from=2026-12-02&to=2026-12-01"]) expect(typeof parse(bad), bad).toBe("string");
  });
});
