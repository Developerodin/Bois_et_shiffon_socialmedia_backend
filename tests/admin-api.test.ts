import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  admin: vi.fn(),
  listPeople: vi.fn(),
  listWorkspaces: vi.fn(),
  workspaceDetail: vi.fn(),
  personDetail: vi.fn(),
  platformLogs: vi.fn(),
  spendBreakdown: vi.fn(),
  spendTotals: vi.fn(),
  recordWorkspaceView: vi.fn(),
  recordPersonView: vi.fn(),
  pickerOptions: vi.fn(),
}));
vi.mock("@/server/auth/platform-admin", () => ({ platformAdmin: m.admin }));
vi.mock("@/server/db/prisma", () => ({ prisma: {} }));
vi.mock("@/server/usage/fx", () => ({ usdInrRate: async () => ({ rate: 84.5, from: "test" }) }));
vi.mock("@/server/services/platform-admin", async () => ({
  ...(await vi.importActual<object>("@/server/services/platform-admin")),
  listPeople: m.listPeople,
  listWorkspaces: m.listWorkspaces,
  workspaceDetail: m.workspaceDetail,
  personDetail: m.personDetail,
  platformLogs: m.platformLogs,
  spendBreakdown: m.spendBreakdown,
  spendTotals: m.spendTotals,
  recordWorkspaceView: m.recordWorkspaceView,
  recordPersonView: m.recordPersonView,
  pickerOptions: m.pickerOptions,
}));

import { GET as getLogs } from "@/app/api/v1/admin/logs/route";
import { GET as getPeople } from "@/app/api/v1/admin/people/route";
import { GET as getSpend } from "@/app/api/v1/admin/spend/route";
import { GET as getWorkspaces } from "@/app/api/v1/admin/workspaces/route";
import { GET as getWorkspace } from "@/app/api/v1/admin/workspaces/[workspaceId]/route";
import { POST as visitWorkspace } from "@/app/api/v1/admin/workspaces/[workspaceId]/visit/route";
import { POST as visitPerson } from "@/app/api/v1/admin/people/[userId]/visit/route";

const req = (path: string, init?: RequestInit) => new Request(`http://x/api/v1/admin/${path}`, init);
const ws = (workspaceId: string) => ({ params: Promise.resolve({ workspaceId }) });
const denied = () => new Response(null, { status: 403 });

beforeEach(() => {
  vi.clearAllMocks();
  m.recordWorkspaceView.mockResolvedValue(undefined);
  m.admin.mockResolvedValue("admin1");
  m.pickerOptions.mockResolvedValue({ workspaces: [{ id: "w1", name: "One" }] });
  m.listPeople.mockResolvedValue({ total: 120, hasMore: true, rows: [] });
  m.listWorkspaces.mockResolvedValue({ total: 3, customers30: 1.5, hasMore: false, rows: [] });
  m.spendBreakdown.mockResolvedValue({ aiUsd: 1, apiUsd: 0, calls: 2, apiCalls: 0, input: 0, cached: 0, output: 0, days: [], byWorkspace: [], byBrand: [], byModel: [], byTier: [], byTask: [], byApi: [] });
  m.spendTotals.mockResolvedValue({ usd: 2, calls: 0, apiCalls: 0 });
  m.workspaceDetail.mockResolvedValue({ workspace: { id: "w1", createdAt: new Date("2026-01-01T00:00:00Z") }, members: [], brands: [], roles: [], invitations: [] });
});

describe("platform admin API", () => {
  it.each([
    ["people", () => getPeople(req("people"))],
    ["spend", () => getSpend(req("spend"))],
    ["workspaces/[id]", () => getWorkspace(req("workspaces/w1"), ws("w1"))],
    ["workspaces/[id]/visit", () => visitWorkspace(req("workspaces/w1/visit", { method: "POST" }))],
  ])("answers 404 to a signed-in non-admin on %s, and runs nothing", async (_name, call) => {
    m.admin.mockResolvedValue(denied());
    expect((await call()).status).toBe(404);
    expect(m.listPeople).not.toHaveBeenCalled();
    expect(m.spendBreakdown).not.toHaveBeenCalled();
    expect(m.workspaceDetail).not.toHaveBeenCalled();
    expect(m.recordWorkspaceView).not.toHaveBeenCalled();
  });

  it("keeps the 401 for no session", async () => {
    m.admin.mockResolvedValue(new Response(null, { status: 401 }));
    expect((await getPeople(req("people"))).status).toBe(401);
  });

  it("lists people with the page, the page count and the next page", async () => {
    const res = await getPeople(req("people?q=ann&page=2"));
    expect(res.status).toBe(200);
    expect(m.listPeople).toHaveBeenCalledWith({ q: "ann", page: 2 });
    expect(await res.json()).toMatchObject({ page: 2, pages: 3, next: "3", total: 120, rows: [], workspaces: [{ id: "w1", name: "One" }] });
  });

  it("reports no next page on the last one", async () => {
    const body = await (await getWorkspaces(req("workspaces?sort=spend"))).json();
    expect(m.listWorkspaces).toHaveBeenCalledWith({ q: undefined, sort: "spend", page: 1 });
    expect(body).toMatchObject({ page: 1, pages: 1, next: null, usdInr: 84.5, customers30: 1.5 });
  });

  it("falls back to the default sort for an unknown one", async () => {
    await getWorkspaces(req("workspaces?sort=%27%3B--"));
    expect(m.listWorkspaces).toHaveBeenCalledWith(expect.objectContaining({ sort: "newest" }));
  });

  it("answers spend with the exchange rate, for one workspace when asked", async () => {
    const body = await (await getSpend(req("spend?from=2026-11-08&to=2026-11-14&workspaceId=w1&tests=1"))).json();
    const range = { from: "2026-11-08", to: "2026-11-14" };
    expect(m.spendBreakdown).toHaveBeenCalledWith({ range, workspaceId: "w1", includeTests: false });
    expect(m.spendTotals).toHaveBeenCalledWith({ range: { from: "2026-11-01", to: "2026-11-07" }, workspaceId: "w1", includeTests: false });
    expect(body).toMatchObject({ aiUsd: 1, usdInr: 84.5, range, change: { usd: { value: 1, previous: 2, changePct: -50 }, calls: { changePct: "new" } } });
  });

  it("compares all time with nothing, and refuses dates it can't take without reading anything", async () => {
    expect(await (await getSpend(req("spend?days=all"))).json()).toMatchObject({ range: null, change: null });
    expect(m.spendTotals).not.toHaveBeenCalled();
    m.spendBreakdown.mockClear();
    expect((await getSpend(req("spend?from=2026-11-14&to=2026-11-08&workspaceId=w1"))).status).toBe(422);
    expect(m.spendBreakdown).not.toHaveBeenCalled();
    expect(m.recordWorkspaceView).not.toHaveBeenCalled();
  });

  it("sends dates as ISO strings", async () => {
    const body = await (await getWorkspace(req("workspaces/w1"), ws("w1"))).json();
    expect(body.workspace.createdAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("reading a workspace records the view, as the admin", async () => {
    expect((await getWorkspace(req("workspaces/w1"), ws("w1"))).status).toBe(200);
    expect(m.recordWorkspaceView.mock.calls).toEqual([["w1", "admin1"]]);
  });

  it("fails the read when the view can't be recorded", async () => {
    m.recordWorkspaceView.mockRejectedValue(new Error("database down"));
    await expect(getWorkspace(req("workspaces/w1"), ws("w1"))).rejects.toThrow("database down");
  });

  it("is 404 for a workspace that does not exist", async () => {
    m.workspaceDetail.mockResolvedValue(null);
    expect((await getWorkspace(req("workspaces/nope"), ws("nope"))).status).toBe(404);
  });

  it("the old visit calls still answer, and record nothing", async () => {
    expect((await visitWorkspace(req("workspaces/w1/visit", { method: "POST" }))).status).toBe(200);
    expect((await visitPerson(req("people/u1/visit", { method: "POST" }))).status).toBe(200);
    expect(m.recordWorkspaceView).not.toHaveBeenCalled();
    expect(m.recordPersonView).not.toHaveBeenCalled();
  });

  it("reads a log over all time for days=all (the overviews' latest rows), and the last 30 days by default", async () => {
    m.platformLogs.mockResolvedValue({ total: 0, rows: [], next: null });
    await getLogs(req("logs?workspaceId=w1&days=all"));
    await getLogs(req("logs?workspaceId=w1"));
    expect(m.platformLogs.mock.calls.map(([o]) => o.days)).toEqual([null, 30]);
  });
});
