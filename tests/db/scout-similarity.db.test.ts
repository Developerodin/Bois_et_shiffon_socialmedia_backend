import { beforeAll, describe, expect, it, vi } from "vitest";

import { prisma } from "@/server/db/prisma";
import { scoutAgent } from "@/server/agents/definitions/scout";

/**
 * Scout's save path on a real database: a reworded duplicate of an open idea adds its sources to it, one of a
 * dismissed idea or a post is saved flagged, a repeat within the run with nothing new is not saved, a new angle is saved as a variation, and the run returns its summary. Another
 * brand's ideas don't count.
 */
let ws: string;
let brand: string;
let shortlisted: string;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-smart" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
  const base = { workspaceId: ws, brandId: brand, summary: "s", angle: "a", channels: ["INSTAGRAM_POST"], decision: "RECOMMEND" as const, reason: "r", score: 60 };
  shortlisted = (await prisma.opportunity.create({
    data: { ...base, dedupeKey: "care", title: "How to care for a wooden table", status: "SHORTLISTED", sources: [{ url: "https://a.example/1", title: "A" }] },
  })).id;
  await prisma.opportunity.create({ data: { ...base, dedupeKey: "tv", title: "TV unit measurement checklist", status: "DISMISSED" } });
  await prisma.contentItem.create({ data: { workspaceId: ws, brandId: brand, title: "Oak bench in the hallway", channel: "INSTAGRAM_POST", status: "PUBLISHED", pillar: "styling" } });
  // Another brand's dismissed idea of the same title doesn't stop ours.
  const ows = (await prisma.workspace.create({ data: { name: "O", slug: "o-smart" } })).id;
  const ob = (await prisma.brand.create({ data: { workspaceId: ows, slug: "o", displayName: "Other" } })).id;
  await prisma.opportunity.create({ data: { ...base, workspaceId: ows, brandId: ob, dedupeKey: "choose", title: "Choosing a dining table", status: "DISMISSED" } });
});

const idea = (title: string, over: object = {}) => ({
  title, summary: "s", angle: "a", channels: ["INSTAGRAM_POST"], decision: "RECOMMEND", reason: "r", score: 70, timing: "soon", sources: [], ...over,
});

describe("Scout's save path", () => {
  it("skips duplicates, merges evidence, saves variations and returns the summary", async () => {
    const seen: { prompt?: string } = {};
    const ctx = {
      runId: "run-1",
      brand: { workspaceId: ws, brandId: brand, displayName: "Oak & Co", websiteUrl: null, locales: [] },
      log: vi.fn(async () => {}),
      ai: {
        generateObject: async ({ prompt }: { prompt: string }) => {
          seen.prompt = prompt;
          return {
            opportunities: [
              idea("Caring for your wooden dining table", { sources: [{ url: "https://b.example/2", title: "B" }] }),
              idea("How to measure space for a TV unit"),
              idea("Choosing a dining table"),
              idea("Choosing your dining table"),
              idea("Wooden table care in winter", { decision: "HOLD" }),
              idea("Oak bench in the hallway"),
            ],
          };
        },
      },
    } as never;

    const out = (await scoutAgent.run(ctx, {})) as Record<string, unknown>;
    // The TV idea reads like the dismissed one and the bench like the published post: saved, flagged (words alone are
    // not sure enough to drop them). The second "Choosing" adds nothing to the first: not saved.
    expect(out).toMatchObject({ created: 4, refreshed: 0, updated: 1, variations: 1, suppressed: 1, needsVerification: 1 });
    expect(out.duplicates).toEqual([{ title: "Choosing your dining table", matched: expect.objectContaining({ kind: "idea", title: "Choosing a dining table" }) }]);
    expect(out.possibleRepeats).toEqual([
      { title: "How to measure space for a TV unit", matched: expect.objectContaining({ kind: "idea", title: "TV unit measurement checklist" }) },
      { title: "Oak bench in the hallway", matched: expect.objectContaining({ kind: "published" }) },
    ]);

    const kept = await prisma.opportunity.findUniqueOrThrow({ where: { id: shortlisted } });
    expect(kept).toMatchObject({ status: "SHORTLISTED", title: "How to care for a wooden table" });
    expect((kept.sources as { url: string }[]).map((s) => s.url)).toEqual(["https://a.example/1", "https://b.example/2"]);

    const ours = await prisma.opportunity.findMany({ where: { brandId: brand }, orderBy: { createdAt: "asc" } });
    expect(ours.map((o) => o.title)).toEqual([
      "How to care for a wooden table", "TV unit measurement checklist", "How to measure space for a TV unit", "Choosing a dining table", "Wooden table care in winter", "Oak bench in the hallway",
    ]);
    expect(ours[2]!.reason).toBe('Possible repeat of an idea you dismissed "TV unit measurement checklist". r');
    expect(ours[4]!.reason).toBe('Variation of the idea "How to care for a wooden table": adds a seasonal angle. r');

    expect(seen.prompt).toContain('one per line:\n{"title":"Oak bench in the hallway","channel":"INSTAGRAM_POST"}');
    expect(seen.prompt).toContain('{"title":"TV unit measurement checklist","status":"DISMISSED"}');
    expect(seen.prompt).not.toContain("Choosing a dining table"); // another brand's idea
    expect(seen.prompt).toContain("Content coverage (counted from the brand's 1 planned and recently published posts");
    expect(seen.prompt).toContain("Underused channels: INSTAGRAM_CAROUSEL, INSTAGRAM_REEL, FACEBOOK_POST, PINTEREST_PIN, THREADS_POST.");
  });

  it("found again by title: NEEDS_REFRESH back to NEW (audited), others keep their status, dismissed untouched", async () => {
    const old = new Date("2026-01-01T00:00:00Z");
    const base = { workspaceId: ws, brandId: brand, summary: "s", angle: "a", channels: ["INSTAGRAM_POST"], decision: "RECOMMEND" as const, reason: "r", score: 60, evidenceAt: old };
    const stale = await prisma.opportunity.create({ data: { ...base, dedupeKey: "velvet-cushions", title: "Velvet cushions", status: "NEEDS_REFRESH" } });
    const snoozed = await prisma.opportunity.create({ data: { ...base, dedupeKey: "rattan-lamps", title: "Rattan lamps", status: "SNOOZED" } });
    const gone = await prisma.opportunity.create({ data: { ...base, dedupeKey: "linen-throws", title: "Linen throws", status: "DISMISSED", dismissReason: "Not our style" } });
    const seen: { prompt?: string } = {};
    const ctx = {
      runId: "run-2",
      brand: { workspaceId: ws, brandId: brand, displayName: "Oak & Co", websiteUrl: null, locales: [] },
      log: vi.fn(async () => {}),
      ai: { generateObject: async ({ prompt }: { prompt: string }) => ((seen.prompt = prompt), { opportunities: [idea("Velvet cushions", { summary: "fresh" }), idea("Rattan lamps"), idea("Linen throws")] }) },
    } as never;
    const out = (await scoutAgent.run(ctx, {})) as Record<string, unknown>;
    expect(out).toMatchObject({ created: 0, refreshed: 1, suppressed: 2 });
    expect(seen.prompt).toContain('{"title":"Linen throws","status":"DISMISSED","dismissReason":"Not our style"}');

    const [a, b, c] = await Promise.all([stale, snoozed, gone].map((o) => prisma.opportunity.findUniqueOrThrow({ where: { id: o.id } })));
    expect(a).toMatchObject({ status: "NEW", summary: "fresh", statusByUserId: null });
    expect(a!.evidenceAt.getTime()).toBeGreaterThan(old.getTime());
    expect(await prisma.auditEvent.count({ where: { entityId: stale.id, action: "opportunity.new" } })).toBe(1);
    expect(b).toMatchObject({ status: "SNOOZED", summary: "s" });
    expect(b!.evidenceAt.getTime()).toBeGreaterThan(old.getTime());
    expect(c).toMatchObject({ status: "DISMISSED", evidenceAt: old });
  });
});
