import { beforeAll, describe, expect, it, vi } from "vitest";

import { prisma } from "@/server/db/prisma";
import { scoutAgent } from "@/server/agents/definitions/scout";

/**
 * Scout's Phase 3 save path on a real database: the saved titles read once (M9) with a title saved twice in one run
 * or by another run meanwhile.
 */
let ws: string;
let brand: string;

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-smart3" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "Oak & Co" } })).id;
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
