import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ brandAgentConfig: { findMany: vi.fn(async () => [] as unknown[]) }, agentRun: { findMany: vi.fn() }, agentEvent: { findMany: vi.fn<(q: unknown) => Promise<unknown[]>>(async () => []) }, $queryRaw: vi.fn() }));
vi.mock("@/server/db/prisma", () => ({ prisma: db }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: async () => ({ userId: "u1", workspaceId: "w1", brandId: "b1", perms: new Set(["agents.read"]) }) }));
vi.mock("@/server/jobs/runner", () => ({ kickIfDue: vi.fn(async () => {}) }));

import { AGENTS } from "@/server/agents/registry";
import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/agents/route";

const call = () => GET(new Request("http://x/agents"), { params: Promise.resolve({ workspaceId: "w1", brandId: "b1" }) });
type Agent = { key: string; lastRun: { id: string; status: string; startedAt: string | null; finishedAt: string | null; error: string | null } | null };

beforeEach(() => vi.clearAllMocks());

describe("GET /agents latest runs", () => {
  it("reads each agent's newest run in one scoped query, not every run", async () => {
    const t = new Date("2026-11-20T10:00:00Z");
    db.$queryRaw.mockResolvedValue([
      { id: "r1", agentKey: "creator", status: "FAILED", startedAt: t, finishedAt: t, error: "x".repeat(400) },
      { id: "r2", agentKey: "quality", status: "RUNNING", startedAt: t, finishedAt: null, error: null, workflowId: "wf1" },
    ]);
    const { agents } = (await (await call()).json()) as { agents: Agent[] };
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(db.agentRun.findMany).not.toHaveBeenCalled();
    const [strings, ...values] = db.$queryRaw.mock.calls[0]! as [TemplateStringsArray, ...unknown[]];
    const sql = strings.join("?");
    // One lookup per agent key (newest first, id as the tiebreak, LIMIT 1), not a sort of every run of the brand.
    expect(sql).toMatch(/CROSS JOIN LATERAL/);
    expect(sql).toMatch(/ORDER BY "createdAt" DESC, "id" DESC LIMIT 1/);
    expect(sql).not.toMatch(/DISTINCT ON/);
    expect(values).toEqual([AGENTS.filter((a) => !a.internal).map((a) => a.key), "w1", "b1"]);
    const creator = agents.find((a) => a.key === "creator")!;
    expect(creator.lastRun).toEqual({ id: "r1", status: "FAILED", startedAt: t.toISOString(), finishedAt: t.toISOString(), error: "x".repeat(300) });
    expect(agents.find((a) => a.key === "quality")!.lastRun).toEqual({ id: "r2", status: "RUNNING", startedAt: t.toISOString(), finishedAt: null, error: null, workflowId: "wf1" });
    expect(agents.every((a) => a.key === "creator" || a.key === "quality" ? true : a.lastRun === null)).toBe(true);
  });

  it("marks a failed run that had nothing to do (its last event the engine's INFO with the run's error) and says whether LinkedIn and X can be planned", async () => {
    const t = new Date("2026-11-20T10:00:00Z");
    db.$queryRaw.mockResolvedValue([
      { id: "r1", agentKey: "brief", status: "FAILED", startedAt: t, finishedAt: t, error: "No posts to brief" },
      { id: "r2", agentKey: "creator", status: "FAILED", startedAt: t, finishedAt: t, error: "boom" },
    ]);
    db.agentEvent.findMany.mockResolvedValue([{ runId: "r1", level: "INFO", message: "No posts to brief" }, { runId: "r2", level: "ERROR", message: "Failed: boom" }]);
    const body = (await (await call()).json()) as { agents: (Agent & { lastRun: { nothingToDo?: boolean } | null })[]; plannerHandChannels: boolean };
    expect(db.agentEvent.findMany.mock.calls[0]![0]).toMatchObject({ where: { runId: { in: ["r1", "r2"] } }, distinct: ["runId"], select: { message: true } });
    expect(body.agents.find((a) => a.key === "brief")!.lastRun!.nothingToDo).toBe(true);
    expect(body.agents.find((a) => a.key === "creator")!.lastRun!.nothingToDo).toBeUndefined();
    expect(body.plannerHandChannels).toBe(false);
  });

  it("doesn't read a crash whose last event is a progress INFO as nothing to do", async () => {
    const t = new Date("2026-11-20T10:00:00Z");
    const long = "y".repeat(500);
    db.$queryRaw.mockResolvedValue([
      { id: "r1", agentKey: "planner", status: "FAILED", startedAt: t, finishedAt: t, error: "connection reset" },
      { id: "r2", agentKey: "brief", status: "FAILED", startedAt: t, finishedAt: t, error: long },
      { id: "r3", agentKey: "creator", status: "FAILED", startedAt: t, finishedAt: t, error: null },
    ]);
    db.agentEvent.findMany.mockResolvedValue([
      { runId: "r1", level: "INFO", message: "Planning 2 idea(s)" }, // its failure event was never written
      { runId: "r2", level: "INFO", message: long.slice(0, 300) }, // the engine's event: the error cut to 300
      { runId: "r3", level: "INFO", message: "Writing 3 posts" },
    ]);
    const body = (await (await call()).json()) as { agents: (Agent & { lastRun: { nothingToDo?: boolean } | null })[] };
    expect(body.agents.find((a) => a.key === "planner")!.lastRun!.nothingToDo).toBeUndefined();
    expect(body.agents.find((a) => a.key === "brief")!.lastRun!.nothingToDo).toBe(true);
    expect(body.agents.find((a) => a.key === "creator")!.lastRun!.nothingToDo).toBeUndefined();
  });
});
