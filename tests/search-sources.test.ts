import { afterEach, describe, expect, it, vi } from "vitest";
import { alpha2 } from "@/server/data/iso-country";
import { fetchSearchAi, fetchSearchAiDays, fetchSearchSources } from "@/server/data/search-console";

type Body = { startDate: string; endDate: string; type?: string; scope?: string; dimensions?: string[]; rowLimit?: number };
const asked: Body[] = [];
const google = (answer: (b: Body) => Response) =>
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const b = JSON.parse(String(init.body)) as Body;
    asked.push(b);
    return answer(b);
  }));
const CLICKS: Record<string, number> = { image: 2210, webMultimodal: 361 };
const usual = (b: Body) =>
  Response.json(b.dimensions ? { rows: [{ keys: ["NON_BRANDED"], clicks: 75 }, { keys: ["BRANDED"], clicks: 25 }] } : CLICKS[b.type!] ? { rows: [{ clicks: CLICKS[b.type!] }] } : {});
afterEach(() => {
  asked.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("fetchSearchSources", () => {
  it("splits branded clicks and lists the sources with clicks, most first", async () => {
    google(usual);
    expect(await fetchSearchSources("t", "sc-domain:x.fr", { from: "2026-11-01", to: "2026-11-30" })).toEqual({
      branded: { branded: 25, nonBranded: 75, from: "2026-11-01" },
      sources: [{ type: "image", clicks: 2210 }, { type: "webMultimodal", clicks: 361 }],
    });
    expect(asked).toHaveLength(7);
  });

  it("asks for the branded split only from the day Google has it", async () => {
    google(usual);
    expect((await fetchSearchSources("t", "s", { from: "2026-01-01", to: "2026-03-01" })).branded?.from).toBe("2026-02-21");
    asked.length = 0;
    expect((await fetchSearchSources("t", "s", { from: "2026-01-01", to: "2026-01-31" })).branded).toBeNull();
    expect(asked.some((b) => b.dimensions)).toBe(false);
  });

  it("says from which day the sources are counted when Google keeps nothing older", async () => {
    google(usual);
    expect((await fetchSearchSources("t", "s", { from: "2025-03-27", to: "2026-12-20" }, "2026-12-21")).from).toBe("2025-08-21");
    expect(await fetchSearchSources("t", "s", { from: "2025-08-21", to: "2026-12-20" }, "2026-12-21")).not.toHaveProperty("from");
    expect(await fetchSearchSources("t", "s", { from: "2025-03-27", to: "2025-04-30" }, "2026-12-21")).not.toHaveProperty("from");
  });

  it("takes a refused split as none, and fails on anything else rather than answering half", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    google((b) => (b.dimensions ? Response.json({ error: { message: "not supported" } }, { status: 400 }) : usual(b)));
    const range = { from: "2026-11-01", to: "2026-11-30" };
    expect(await fetchSearchSources("t", "s", range)).toMatchObject({ branded: null, sources: [{ type: "image" }, { type: "webMultimodal" }] });
    google((b) => (b.type === "video" ? Response.json({ error: { message: "no" } }, { status: 403 }) : usual(b)));
    await expect(fetchSearchSources("t", "s", range)).rejects.toMatchObject({ reason: "permission" });
  });
});

describe("fetchSearchAi", () => {
  const ai = (b: Body) => {
    const rows = (list: [string, number, number][]) => Response.json({ rows: list.map(([key, clicks, impressions]) => ({ keys: [key], clicks, impressions })) });
    if (!b.scope) return rows([["2026-12-01", 60, 3000], ["2026-12-03", 40, 2000]]);
    if (b.dimensions?.[0] === "date") return rows([["2026-11-28", 1, 100], ["2026-12-01", 4, 200], ["2026-12-02", 6, 300]]);
    if (b.dimensions?.[0] === "page") return rows([["https://x.fr/a", 5, 50], ["https://x.fr/b", 0, 400]]);
    if (b.dimensions?.[0] === "country") return rows([["fra", 9, 450], ["zzz", 1, 50]]);
    if (b.dimensions?.[0] === "device") return rows([["MOBILE", 10, 500]]);
    return Response.json({});
  };
  it("sums the days, compares with the days before, and lists what was shown most", async () => {
    google(ai);
    expect(await fetchSearchAi("t", "s", { from: "2026-12-01", to: "2026-12-03" })).toEqual({
      from: "2026-12-01", to: "2026-12-03", allClicks: 100,
      totals: { clicks: 10, impressions: 500, ctr: 0.02 },
      previous: { clicks: 1, impressions: 100, ctr: 0.01 }, previousRange: { from: "2026-11-28", to: "2026-11-30" },
      days: [{ day: "2026-12-01", clicks: 4, impressions: 200, ctr: 0.02 }, { day: "2026-12-02", clicks: 6, impressions: 300, ctr: 0.02 }, { day: "2026-12-03", clicks: 0, impressions: 0, ctr: null }],
      pages: [{ name: "https://x.fr/b", clicks: 0, impressions: 400, ctr: 0 }, { name: "https://x.fr/a", clicks: 5, impressions: 50, ctr: 0.1 }],
      countries: [{ name: "FR", clicks: 9, impressions: 450, ctr: 0.02 }, { name: "ZZZ", clicks: 1, impressions: 50, ctr: 0.02 }],
      devices: [{ name: "MOBILE", clicks: 10, impressions: 500, ctr: 0.02 }],
      places: [{ name: "web", clicks: 10, impressions: 500, ctr: 0.02 }],
    });
    expect(asked.find((b) => b.dimensions?.[0] === "date")?.startDate).toBe("2026-11-28");
    expect(asked.filter((b) => !b.scope)).toHaveLength(1);
  });
  it("ends on the last day Google has reported for web search, and compares as many days", async () => {
    const late = (b: Body) => (b.scope ? ai(b) : Response.json({ rows: [{ keys: ["2026-12-02"], clicks: 100, impressions: 5000 }] }));
    google(late);
    const week = { from: "2026-12-01", to: "2026-12-03" };
    // The 3rd is still to come; the day compared away is 28 Nov.
    expect(await fetchSearchAi("t", "s", week, "2026-12-04")).toMatchObject({ to: "2026-12-02", totals: { clicks: 10 }, previous: { clicks: 0 }, previousRange: { from: "2026-11-29", to: "2026-11-30" }, days: [{}, {}] });
    // Weeks later the same missing row is a real 0.
    expect((await fetchSearchAi("t", "s", week, "2026-12-20"))!.days).toHaveLength(3);
    // No day of the range reported yet: no fall to 0 to show.
    expect(await fetchSearchAi("t", "s", { from: "2026-12-03", to: "2026-12-03" }, "2026-12-04")).toMatchObject({ to: "2026-12-03", previous: null });
  });
  it("starts on the first day Google counts AI results, without a comparison it can't make", async () => {
    google(ai);
    expect(await fetchSearchAi("t", "s", { from: "2026-05-01", to: "2026-05-20" })).toMatchObject({ from: "2026-05-18", previous: null });
    expect(asked.every((b) => b.startDate === "2026-05-18")).toBe(true);
    expect(await fetchSearchAi("t", "s", { from: "2026-04-01", to: "2026-05-17" })).toBeNull();
  });
  it("leaves out the days Google no longer keeps instead of showing them as 0", async () => {
    google(ai);
    const r = await fetchSearchAi("t", "s", { from: "2026-05-18", to: "2027-12-20" }, "2027-12-21");
    expect(r).toMatchObject({ from: "2026-08-21", previous: null });
    expect(r!.days[0].day).toBe("2026-08-21");
    // The days before aren't all kept either, so there is nothing whole to compare with.
    expect((await fetchSearchAi("t", "s", { from: "2026-12-21", to: "2027-12-20" }, "2027-12-21"))!.previous).toBeNull();
  });
  it("a refused main query is an error, never 'no AI results'; a place Google doesn't offer counts as none", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const no = () => Response.json({ error: { message: "no" } }, { status: 400 });
    const range = { from: "2026-12-01", to: "2026-12-03" };
    google((b) => (b.type ? no() : ai(b)));
    expect(await fetchSearchAi("t", "s", range)).toMatchObject({ totals: { clicks: 10 }, places: [{ name: "web" }] });
    for (const main of ["date", "page"]) {
      google((b) => (b.scope && b.dimensions?.[0] === main ? no() : ai(b)));
      await expect(fetchSearchAi("t", "s", range)).rejects.toMatchObject({ reason: "failed" });
    }
  });
  it("names countries by their two letters", () => {
    expect(["fra", "deu", "gbr", "che", "usa"].map(alpha2)).toEqual(["FR", "DE", "GB", "CH", "US"]);
  });
});

describe("fetchSearchAiDays", () => {
  const rows = (list: [string[], number, number][]) => Response.json({ rows: list.map(([keys, clicks, impressions]) => ({ keys, clicks, impressions })) });
  const range = { from: "2026-12-01", to: "2026-12-02" };
  const answer = (b: Body) => {
    if (b.type === "webMultimodal") return rows([[["2026-12-02"], 1, 9]]);
    if (b.type) return Response.json({});
    if (b.dimensions!.length === 1) return rows([[["2026-12-01"], 4, 200]]);
    return rows([[["2026-12-01", b.dimensions![1]], 4, 250], [["2026-12-01", "x"], 0, 10]]);
  };
  it("puts every number on its day, with zeros for a day Google has no row for, in six calls that ask for all rows", async () => {
    google(answer);
    expect(await fetchSearchAiDays("t", "s", range)).toEqual({ cut: false, days: [
      { day: "2026-12-01", data: { total: { web: [4, 200], webMultimodal: [0, 0], discover: [0, 0] }, devices: [["device", 4, 250], ["x", 0, 10]], countries: [["country", 4, 250], ["x", 0, 10]], pages: [["page", 4, 250], ["x", 0, 10]] } },
      { day: "2026-12-02", data: { total: { web: [0, 0], webMultimodal: [1, 9], discover: [0, 0] }, devices: [], countries: [], pages: [] } },
    ] });
    expect(asked).toHaveLength(6);
    expect(asked.every((b) => b.rowLimit === 25_000 && b.scope === "generativeAi" && b.dimensions?.[0] === "date")).toBe(true);
  });
  it("says when a list is as long as Google sends, countries too", async () => {
    google((b) => (b.dimensions![1] === "country" ? rows(Array.from({ length: 25_000 }, (_, i) => [["2026-12-01", `c${i}`], 0, 1])) : answer(b)));
    expect((await fetchSearchAiDays("t", "s", range)).cut).toBe(true);
  });
  it("leaves out a place Google refuses, never a 0; any other refusal fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const no = (status: number) => Response.json({ error: { message: "no" } }, { status });
    google((b) => (b.type === "webMultimodal" ? no(400) : answer(b)));
    expect((await fetchSearchAiDays("t", "s", range)).days[1].data.total).toEqual({ web: [0, 0], discover: [0, 0] });
    google((b) => (b.type ? no(500) : answer(b)));
    await expect(fetchSearchAiDays("t", "s", range)).rejects.toMatchObject({ reason: "failed", refused: false });
    google((b) => (b.type || b.dimensions![1] ? answer(b) : no(400)));
    await expect(fetchSearchAiDays("t", "s", range)).rejects.toMatchObject({ refused: true });
  });
});
