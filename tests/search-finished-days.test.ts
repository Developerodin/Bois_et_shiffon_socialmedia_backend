import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchSearchAi, fetchSearchSources, fetchSearchWindow } from "@/server/data/search-console";

/** The days Google is still counting (its first_incomplete_date) never end a figure. */
type Body = { startDate: string; endDate: string; type?: string; scope?: string; dimensions?: string[] };
const asked: Body[] = [];
const google = (answer: (b: Body) => unknown) =>
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const b = JSON.parse(String(init.body)) as Body;
    asked.push(b);
    const a = answer(b);
    return a instanceof Response ? a : Response.json(a);
  }));
afterEach(() => {
  asked.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const byDate = (b: Body) => b.dimensions?.[0] === "date";

describe("fetchSearchWindow: the first day Google is still counting", () => {
  const read = async (metadata?: object) => {
    google((b) => (byDate(b) ? { rows: [], metadata } : {}));
    return (await fetchSearchWindow("t", "s", "2026-12-20", "2026-12-22")).firstIncomplete;
  };
  it("is read in either of Google's spellings; null when it names none", async () => {
    expect(await read({ first_incomplete_date: "2026-12-21" })).toBe("2026-12-21");
    expect(await read({ firstIncompleteDate: "2026-12-21" })).toBe("2026-12-21");
    expect(await read()).toBeNull();
    expect(await read({ first_incomplete_date: "soon" })).toBeNull();
  });
  it("is only ever a real day", async () => {
    for (const day of ["0000-00-00", "2026-02-30", "2026-13-01"]) expect(await read({ first_incomplete_date: day })).toBeNull();
  });
  it("isn't known when the site's days weren't read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    google(() => Response.json({ error: { message: "no" } }, { status: 429 }));
    expect((await fetchSearchWindow("t", "s", "2026-12-20", "2026-12-22")).firstIncomplete).toBeUndefined();
  });
});

describe("fetchSearchAi", () => {
  const days = (list: [string, number, number][]) => list.map(([day, clicks, impressions]) => ({ keys: [day], clicks, impressions }));
  const answer = (b: Body) =>
    byDate(b)
      ? { rows: days([["2026-12-16", 5, 50], ["2026-12-17", 5, 50], ["2026-12-18", 5, 50], ["2026-12-19", 5, 50], ["2026-12-20", 5, 50], ["2026-12-21", 1, 10]]).filter((r) => r.keys[0] >= b.startDate), metadata: { first_incomplete_date: b.scope ? "2026-12-21" : "2026-12-20" } }
      : { rows: [{ keys: ["x"], clicks: 1, impressions: 10 }] };

  it("ends before the first day either answer is still counting, lists and all, and compares as many days", async () => {
    google(answer);
    const r = await fetchSearchAi("t", "s", { from: "2026-12-18", to: "2026-12-21" }, "2026-12-22");
    expect(r).toMatchObject({ from: "2026-12-18", to: "2026-12-19", totals: { clicks: 10 }, allClicks: 10, previous: { clicks: 10 }, previousRange: { from: "2026-12-16", to: "2026-12-17" }, days: [{}, {}] });
    const lists = asked.filter((b) => !byDate(b));
    expect(lists).toHaveLength(5);
    expect(lists.every((b) => b.startDate === "2026-12-18" && b.endDate === "2026-12-19")).toBe(true);
  });
  it("counts nothing when Google has finished none of the days", async () => {
    google(answer);
    const r = await fetchSearchAi("t", "s", { from: "2026-12-20", to: "2026-12-21" }, "2026-12-22");
    expect(r).toMatchObject({ days: [], totals: { impressions: 0 }, allClicks: 0, previous: null, pages: [], places: [] });
    expect(asked.every(byDate)).toBe(true);
  });
});

describe("fetchSearchSources", () => {
  const sources = (from: string, to: string, firstIncomplete?: string) => {
    asked.length = 0;
    google(() => ({ rows: [{ keys: ["BRANDED"], clicks: 3 }] }));
    return fetchSearchSources("t", "s", { from, to }, "2026-12-23", firstIncomplete);
  };
  it("ends before the first day still counted at the last sync, and says so", async () => {
    expect(await sources("2026-12-01", "2026-12-22", "2026-12-21")).toMatchObject({ to: "2026-12-20" });
    expect(asked.every((b) => b.endDate === "2026-12-20")).toBe(true);
    expect(await sources("2026-12-01", "2026-12-20", "2026-12-21")).not.toHaveProperty("to");
    expect(await sources("2026-12-01", "2026-12-22")).not.toHaveProperty("to");
  });
  it("a day left from syncs that stopped cuts no more than Google can be late", async () => {
    expect(await sources("2026-12-01", "2026-12-22", "2026-11-02")).toMatchObject({ to: "2026-12-19" });
  });
  it("asks nothing when none of the days is finished", async () => {
    expect(await sources("2026-12-21", "2026-12-22", "2026-12-21")).toEqual({ branded: null, sources: [], to: "2026-12-20" });
    expect(asked).toHaveLength(0);
  });
});
