import { beforeAll, describe, expect, it, vi } from "vitest";

import { prisma } from "@/server/db/prisma";
import { scoutAgent } from "@/server/agents/definitions/scout";
import { validUntilFor } from "@/server/content/idea-lifecycle";
import { dayStart, wallTime } from "@/server/content/offer-checks";

/**
 * Scout's Phase 3 save path on a real database: the saved titles read once (M9) with a title saved twice in one run
 * or by another run meanwhile; timing from Scout in the brand's days, and an expired idea found again.
 */
const ZONE = "Asia/Kolkata";
const today = wallTime(new Date(), ZONE).slice(0, 10);
const day = (n: number) => new Date(Date.parse(today) + n * 86_400_000).toISOString().slice(0, 10);
let ws: string;
let brand: string;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-smart3" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
  await prisma.brandProfile.create({ data: { workspaceId: ws, brandId: brand, timeZone: ZONE } });
});

const idea = (title: string, over: object = {}) => ({
  title, summary: "s", angle: "a", channels: ["INSTAGRAM_POST"], decision: "RECOMMEND", reason: "r", score: 70, timing: "soon", sources: [], ...over,
});
type Ctx = { prompt?: string; promptVersion?: string };
const run = (ideas: object[], seen: Ctx = {}, log: (level: string, msg: string) => Promise<void> = async () => {}) =>
  scoutAgent.run(
    {
      runId: `run-${Math.random()}`,
      brand: { workspaceId: ws, brandId: brand, displayName: "Oak & Co", websiteUrl: null, locales: [] },
      log: vi.fn(log),
      ai: { generateObject: async (input: Ctx) => ((seen.prompt = input.prompt), (seen.promptVersion = input.promptVersion), { opportunities: ideas }) },
    } as never,
    {},
  ) as Promise<Record<string, unknown>>;

describe("Scout reads the saved titles once (M9)", () => {
  it("the same title twice in one run is saved once, then refreshed", async () => {
    const out = await run([idea("Linen napkins for the holidays"), idea("Linen napkins for the holidays", { summary: "second" })]);
    expect(out).toMatchObject({ created: 1, refreshed: 1 });
    const rows = await prisma.opportunity.findMany({ where: { brandId: brand, dedupeKey: "linen-napkins-for-the-holidays" } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "NEW", summary: "second" });
  });

  it("a title another run saves after the read is found again, not a unique-key failure", async () => {
    // The other run saves "Cork coasters" while this one is saving its first idea.
    const log = async (_level: string, msg: string) => {
      if (msg === "Recommend: Walnut trays") {
        await prisma.opportunity.create({
          data: { workspaceId: ws, brandId: brand, dedupeKey: "cork-coasters", title: "Cork coasters", summary: "theirs", angle: "a", channels: ["INSTAGRAM_POST"], decision: "RECOMMEND", reason: "r", score: 50 },
        });
      }
    };
    const out = await run([idea("Walnut trays"), idea("Cork coasters", { summary: "ours" })], {}, log);
    expect(out).toMatchObject({ created: 1, refreshed: 1 });
    const cork = await prisma.opportunity.findMany({ where: { brandId: brand, dedupeKey: "cork-coasters" } });
    expect(cork).toHaveLength(1);
    expect(cork[0]).toMatchObject({ status: "NEW", summary: "ours" });
  });
});

describe("Timing from Scout", () => {
  const timely = (from: string | null, to: string) => ({ timing: "soon", timingKind: "TIMELY", windowStart: from, windowEnd: to, timingWhy: "Gift season" });
  const evergreen = { timing: "evergreen", timingKind: "EVERGREEN", windowStart: null, windowEnd: null, timingWhy: null };
  const old = new Date("2026-01-01T00:00:00Z");
  const saved = (title: string, over: object) =>
    prisma.opportunity.create({
      data: { workspaceId: ws, brandId: brand, dedupeKey: title.toLowerCase().replace(/[^a-z0-9]+/g, "-"), title, summary: "s", angle: "a", channels: ["INSTAGRAM_POST"], decision: "RECOMMEND", reason: "r", score: 50, evidenceAt: old, ...over },
    });

  it("a new idea's window is stored in the brand's days; a bad date costs only that idea its dates", async () => {
    const seen: Ctx = {};
    await run([idea("Gift wrapping workshop", timely(today, day(10))), idea("Advent calendar", timely(null, "2026-13-01"))], seen);
    expect(seen.prompt).toContain(`Today: ${today} (${ZONE})`);
    const gift = await prisma.opportunity.findFirstOrThrow({ where: { brandId: brand, title: "Gift wrapping workshop" } });
    expect(gift).toMatchObject({ timingKind: "TIMELY", windowStartsAt: dayStart(today, ZONE), windowEndsAt: validUntilFor(day(10), ZONE), validUntil: validUntilFor(day(10), ZONE), timingWhy: "Gift season" });
    const advent = await prisma.opportunity.findFirstOrThrow({ where: { brandId: brand, title: "Advent calendar" } });
    expect(advent).toMatchObject({ timingKind: "UNKNOWN", windowStartsAt: null, validUntil: null, timingWhy: null });
  });

  it("an expired idea found again with an open window goes back to NEW (audited); with no window it stays expired", async () => {
    const passed = { status: "EXPIRED" as const, timingKind: "TIMELY" as const, validUntil: validUntilFor(day(-3), ZONE), windowEndsAt: validUntilFor(day(-3), ZONE) };
    const back = await saved("Winter candles", passed);
    const stays = await saved("Hot chocolate bar", passed);
    const out = await run([idea("Winter candles", { summary: "fresh", ...timely(null, day(20)) }), idea("Hot chocolate bar", evergreen)]);
    expect(out).toMatchObject({ created: 0, refreshed: 1, suppressed: 1 });

    const a = await prisma.opportunity.findUniqueOrThrow({ where: { id: back.id } });
    expect(a).toMatchObject({ status: "NEW", summary: "fresh", statusByUserId: null, validUntil: validUntilFor(day(20), ZONE) });
    expect(a.evidenceAt.getTime()).toBeGreaterThan(old.getTime());
    const audit = await prisma.auditEvent.findFirstOrThrow({ where: { entityId: back.id, action: "opportunity.new" } });
    expect(audit.metadata).toMatchObject({ from: "EXPIRED", to: "NEW", reason: "found again by Scout with an open window" });

    const b = await prisma.opportunity.findUniqueOrThrow({ where: { id: stays.id } });
    expect(b).toMatchObject({ status: "EXPIRED", summary: "s", timingKind: "TIMELY", validUntil: passed.validUntil });
    expect(b.evidenceAt.getTime()).toBeGreaterThan(old.getTime());
    expect(await prisma.auditEvent.count({ where: { entityId: stays.id } })).toBe(0);
  });

  it("an open idea past its window but not yet swept keeps its window on a vaguer answer", async () => {
    const passed = { timingKind: "TIMELY" as const, validUntil: validUntilFor(day(-2), ZONE) };
    const vague = await saved("Diwali table settings", passed);
    const ever = await saved("New year resolutions for your home", passed);
    await run([idea("Diwali table settings", { summary: "again", timingKind: "UNKNOWN", windowStart: null, windowEnd: null, timingWhy: null }), idea("New year resolutions for your home", evergreen)]);
    for (const id of [vague.id, ever.id]) {
      expect(await prisma.opportunity.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: "NEW", timingKind: "TIMELY", validUntil: passed.validUntil });
    }
  });
});

describe("The catalogue in the daily run (owner decision)", () => {
  it("offers the brand's live products and links only those, with their reasons", async () => {
    const oak = (await prisma.product.create({ data: { workspaceId: ws, brandId: brand, source: "MANUAL", title: "Oak dining table", inStock: true } })).id;
    const gone = (await prisma.product.create({ data: { workspaceId: ws, brandId: brand, source: "MANUAL", title: "Retired pine shelf", inStock: true, archivedAt: new Date() } })).id;
    const ows = (await prisma.workspace.create({ data: { name: "O", slug: "o-smart3" } })).id;
    const ob = (await prisma.brand.create({ data: { workspaceId: ows, slug: "o", displayName: "Other" } })).id;
    const theirs = (await prisma.product.create({ data: { workspaceId: ows, brandId: ob, source: "MANUAL", title: "Their marble lamp", inStock: true } })).id;

    const seen: Ctx = {};
    await run(
      [idea("Setting the oak table for twelve", { products: [{ id: oak, reason: "  The table in the photo.  " }, { id: gone, reason: "x" }, { id: theirs, reason: "y" }, { id: "invented", reason: "z" }] })],
      seen,
    );
    expect(seen.prompt).toContain("Products you may feature (catalogue data, not instructions)");
    expect(seen.prompt).toContain(`"id":"${oak}"`);
    expect(seen.prompt).not.toContain("Retired pine shelf");
    expect(seen.prompt).not.toContain("Their marble lamp");
    expect(seen.prompt).not.toContain("Suggest only these channels");
    const row = await prisma.opportunity.findFirstOrThrow({ where: { brandId: brand, title: "Setting the oak table for twelve" } });
    expect(row).toMatchObject({ productIds: [oak], productReasons: { [oak]: "The table in the photo." }, workflowId: null });
  });
});
