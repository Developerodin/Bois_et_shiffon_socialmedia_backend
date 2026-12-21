import { beforeEach, expect, it, vi } from "vitest";
import type { AgentContext } from "@/server/agents/types";

const db = vi.hoisted(() => ({
  auditReport: { findMany: vi.fn() },
  contentItem: { groupBy: vi.fn(async () => []), count: vi.fn(async () => 0) },
  opportunity: { groupBy: vi.fn(async () => []) },
  qualityCheck: { findMany: vi.fn(async () => []) },
  learningNote: { create: vi.fn(async () => ({ id: "n1" })) },
}));
vi.mock("@/server/db/prisma", () => ({ prisma: db }));
vi.mock("@/server/data/sources", async (original) => ({ ...(await original<object>()), brandTimeZone: async () => "UTC" }));

import { analystAgent } from "@/server/agents/definitions/analyst";

const report = (kind: string, score: number, metrics: object) => ({ kind, score, createdAt: new Date("2026-12-21T10:00:00Z"), metrics });
const prompt = async () => {
  const generateObject = vi.fn(async (_: { prompt: string }) => ({ title: "t", body: "b", tests: [] }));
  await analystAgent.run({ brand: { workspaceId: "w1", brandId: "b1", displayName: "B" }, ai: { generateObject }, log: async () => {}, runId: "run1" } as unknown as AgentContext, {});
  return JSON.parse(generateObject.mock.calls[0]![0].prompt.split("Evidence (JSON):\n")[1]!).siteReports.map((r: { kind: string; score: number }) => [r.kind, r.score]);
};

beforeEach(() => db.auditReport.findMany.mockReset());

it("reads only scores worked out the way each audit's latest was, and none from a report robots.txt blocked", async () => {
  db.auditReport.findMany.mockResolvedValue([report("SEO", 90, { scoringVersion: 2 }), report("GEO", 40, {}), report("SEO", 75, { scoringVersion: 2, robotsBlocked: true }), report("SEO", 60, {}), report("GEO", 30, {})]);
  expect(await prompt()).toEqual([["SEO", 90], ["GEO", 40], ["GEO", 30]]);
});
