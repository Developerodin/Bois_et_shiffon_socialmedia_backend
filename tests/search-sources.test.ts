import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchSearchSources } from "@/server/data/search-console";

type Body = { startDate: string; endDate: string; type?: string; dimensions?: string[] };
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

  it("takes a refused split as none, and fails on anything else rather than answering half", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    google((b) => (b.dimensions ? Response.json({ error: { message: "not supported" } }, { status: 400 }) : usual(b)));
    const range = { from: "2026-11-01", to: "2026-11-30" };
    expect(await fetchSearchSources("t", "s", range)).toMatchObject({ branded: null, sources: [{ type: "image" }, { type: "webMultimodal" }] });
    google((b) => (b.type === "video" ? Response.json({ error: { message: "no" } }, { status: 403 }) : usual(b)));
    await expect(fetchSearchSources("t", "s", range)).rejects.toMatchObject({ reason: "permission" });
  });
});
