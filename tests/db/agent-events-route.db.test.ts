import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/server/api/brand-route", () => ({
  authorizeBrandRoute: vi.fn(async () => ({ userId: "u1", workspaceId: ws, brandId: "ae-a", perms: new Set(["agents.read"]), clientReviewer: false })),
}));

import { prisma } from "@/server/db/prisma";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/agent-events/route";

/** The agent-events route's per-run cursor: ?runId= with ?after= returns only newer events; without, the newest 200. */
let ws: string;
let runId: string;
let foreignRunId: string;
let ids: number[];
const params = Promise.resolve({ workspaceId: "w", brandId: "b" });
const get = async (query: string) => GET(new Request(`http://x/api/agent-events?${query}`), { params });
const events = async (query: string) => ((await (await get(query)).json()) as { events: { id: string }[] }).events.map((e) => Number(e.id));

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-agent-events-route" } })).id;
  for (const id of ["ae-a", "ae-b"]) await prisma.brand.create({ data: { id, workspaceId: ws, slug: id, displayName: id } });
  runId = (await prisma.agentRun.create({ data: { workspaceId: ws, brandId: "ae-a", agentKey: "planner", trigger: "manual", status: "RUNNING", input: {} } })).id;
  foreignRunId = (await prisma.agentRun.create({ data: { workspaceId: ws, brandId: "ae-b", agentKey: "planner", trigger: "manual", status: "RUNNING", input: {} } })).id;
  const at = new Date("2026-12-08T10:00:00Z"); // one createdAt for all: the order must come from the id
  await prisma.agentEvent.createMany({
    data: Array.from({ length: 250 }, (_, i) => ({ workspaceId: ws, brandId: "ae-a", runId, agentKey: "planner", message: `e${i}`, createdAt: at })),
  });
  await prisma.agentEvent.create({ data: { workspaceId: ws, brandId: "ae-b", runId: foreignRunId, agentKey: "planner", message: "foreign" } });
  ids = (await prisma.agentEvent.findMany({ where: { runId }, orderBy: { id: "asc" }, select: { id: true } })).map((e) => e.id);
});

describe("agent-events route, one run", () => {
  it("without after returns the newest 200 of a 250-event run, oldest first", async () => {
    expect(await events(`runId=${runId}`)).toEqual(ids.slice(50));
  });

  it("with after returns only the newer events, oldest first", async () => {
    expect(await events(`runId=${runId}&after=${ids[244]}`)).toEqual(ids.slice(245));
    expect(await events(`runId=${runId}&after=${ids[249]}`)).toEqual([]);
  });

  it("with after=0 returns at most 200, the oldest first", async () => {
    expect(await events(`runId=${runId}&after=0`)).toEqual(ids.slice(0, 200));
  });

  it.each(["-1", "abc", "3000000000", "1.5"])("refuses after=%s with 400", async (after) => {
    expect((await get(`runId=${runId}&after=${after}`)).status).toBe(400);
  });

  it("a foreign run returns no events", async () => {
    expect(await events(`runId=${foreignRunId}`)).toEqual([]);
    expect(await events(`runId=${foreignRunId}&after=0`)).toEqual([]);
  });
});
