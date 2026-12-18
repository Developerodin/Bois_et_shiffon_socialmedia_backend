import type { ContentChannel, ContentStatus, PublicationStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { buildTimeline, type TimelineRows } from "@/server/content/timeline";

const at = (min: number) => new Date(Date.UTC(2026, 11, 18, 9, min));
const timeline = (channel: ContentChannel, status: ContentStatus, byHand: boolean, more: { attempt?: PublicationStatus; handPosted?: boolean } = {}) => {
  const rows: TimelineRows = {
    item: { id: "i", status, channel, workflowId: null, createdAt: at(0) }, byHand, idea: null, versions: [{ createdAt: at(1) }], checks: [], events: [], runs: [],
    decisions: [{ createdAt: at(2), verdict: "APPROVED" }],
    attempts: more.attempt ? [{ createdAt: at(3), status: more.attempt, publishedAt: more.attempt === "PUBLISHED" ? at(4) : null }] : [],
    postedRows: more.handPosted ? [{ createdAt: at(5), action: "content.publish.manual" }] : [],
  };
  return buildTimeline(rows, false).stages.filter((s) => ["manual", "scheduled", "published"].includes(s.key)).map((s) => [s.key, s.at?.slice(14, 16) ?? s.reached]);
};

describe("by hand or scheduled, on a post's timeline", () => {
  it("LinkedIn, not booked yet: as the brand posts it now", () => {
    expect(timeline("LINKEDIN_POST", "APPROVED", true)).toEqual([["manual", "02"], ["published", false]]);
    expect(timeline("LINKEDIN_POST", "APPROVED", false)).toEqual([["scheduled", false], ["published", false]]);
  });

  it("LinkedIn, booked or posted: the way it went, whatever is connected now", () => {
    for (const byHand of [true, false]) {
      expect(timeline("LINKEDIN_POST", "PUBLISHED", byHand, { attempt: "PUBLISHED" })).toEqual([["scheduled", "03"], ["published", "04"]]);
      expect(timeline("LINKEDIN_POST", "SCHEDULED", byHand, { attempt: "SCHEDULED" })).toEqual([["scheduled", "03"], ["published", false]]);
      expect(timeline("LINKEDIN_POST", "PUBLISHED", byHand, { handPosted: true })).toEqual([["manual", "02"], ["published", "05"]]);
    }
  });

  it("LinkedIn, its booking cancelled or failed: as the brand posts it now", () => {
    for (const attempt of ["CANCELLED", "FAILED"] as const) {
      expect(timeline("LINKEDIN_POST", "APPROVED", true, { attempt })).toEqual([["manual", "02"], ["published", false]]);
      expect(timeline("LINKEDIN_POST", "APPROVED", false, { attempt })).toEqual([["scheduled", false], ["published", false]]);
    }
  });

  it("the others don't change: X always by hand, Instagram never, also when a person posted it", () => {
    expect(timeline("X_POST", "PUBLISHED", true, { handPosted: true })).toEqual([["manual", "02"], ["published", "05"]]);
    expect(timeline("INSTAGRAM_POST", "PUBLISHED", false, { handPosted: true })).toEqual([["scheduled", false], ["published", "05"]]);
  });
});
