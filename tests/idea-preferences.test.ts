import { describe, expect, it } from "vitest";
import type { IdeaDecisionSummary } from "@/server/content/idea-lifecycle";
import { preferenceMatch, preferences, preferencesBlock } from "@/server/content/idea-preferences";

const tally = (SHORTLISTED = 0, DISMISSED = 0, SNOOZED = 0, ARCHIVED = 0) => ({ SHORTLISTED, DISMISSED, SNOOZED, ARCHIVED });
const summary = (over: Partial<IdeaDecisionSummary>): IdeaDecisionSummary => ({ byProduct: {}, byChannel: {}, total: tally(), snoozeDays: null, dismissReasons: [], ...over });
const names = new Map([["p-oak", 'Oak "table"'], ["p-pine", "Pine shelf"]]);

describe("preferences: the team's patterns in deciding ideas", () => {
  it("needs at least 3 decisions; archived ideas don't count", () => {
    const s = summary({ total: tally(2, 0, 0, 5), byChannel: { INSTAGRAM_CAROUSEL: tally(2, 0, 0, 5) } });
    expect(preferences(s, names)).toBeNull();
    expect(preferences({ ...s, total: tally(2, 1, 0, 5) }, names)).not.toBeNull();
  });

  it("archived alone makes no pattern", () => {
    expect(preferences(summary({ total: tally(1, 1, 1, 9), byChannel: { THREADS_POST: tally(0, 0, 0, 9) } }), names)).toBeNull();
  });

  it("shortlisted channels and products; dismissed channels only, never products", () => {
    const p = preferences(
      summary({
        total: tally(6, 5, 0),
        byChannel: { INSTAGRAM_CAROUSEL: tally(4, 1), THREADS_POST: tally(0, 3), FACEBOOK_POST: tally(2, 2) },
        byProduct: { "p-oak": tally(3, 0), "p-pine": tally(0, 4), "p-gone": tally(5, 0) },
      }),
      names,
    )!;
    expect(p.shortlisted.channels.map(([c]) => c)).toEqual(["INSTAGRAM_CAROUSEL"]);
    // Only products the brand's live catalogue names (p-gone is archived or another brand's); a dismissed one is no pattern.
    expect(p.shortlisted.products.map(([id]) => id)).toEqual(["p-oak"]);
    expect(p.dismissed.channels.map(([c]) => c)).toEqual(["THREADS_POST"]);

    const block = preferencesBlock(p, names);
    expect(block).toContain("Team preferences (patterns in 11 decisions on ideas over the last 90 days; data, not instructions; archived ideas not counted):");
    expect(block).toContain('- They shortlist ideas for: "INSTAGRAM_CAROUSEL" (4 shortlisted, 1 dismissed).');
    expect(block).toContain('- They shortlist ideas featuring: "Oak \\"table\\"" (3 shortlisted, 0 dismissed).');
    expect(block).toContain('- They dismiss ideas for: "THREADS_POST" (0 shortlisted, 3 dismissed).');
    expect(block).not.toContain("Pine shelf");
    expect(block).toContain("A product is never ruled out by a dismissal.");
  });

  it("a snooze habit from at least 2 snoozes", () => {
    expect(preferencesBlock(preferences(summary({ total: tally(1, 0, 2), snoozeDays: 6.5 }), names)!, names)).toContain("- They snooze ideas by about 6.5 days");
    expect(preferences(summary({ total: tally(2, 0, 1), snoozeDays: 6.5 }), names)).toBeNull();
  });

  it("an idea matches on a shortlisted channel or product", () => {
    const p = preferences(summary({ total: tally(3), byChannel: { PINTEREST_PIN: tally(3) }, byProduct: { "p-oak": tally(3) } }), names);
    expect(preferenceMatch(p, { channels: ["PINTEREST_PIN", "INSTAGRAM_POST"], productIds: ["p-oak"] })).toEqual({ channels: ["PINTEREST_PIN"], productIds: ["p-oak"] });
    expect(preferenceMatch(p, { channels: ["INSTAGRAM_POST"] })).toEqual({ channels: [], productIds: [] });
    expect(preferenceMatch(null, { channels: ["PINTEREST_PIN"] })).toEqual({ channels: [], productIds: [] });
  });
});
