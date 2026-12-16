import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchMetaCampaigns, fetchMetaTargeting } from "@/server/data/meta-ads";
import { GRAPH } from "@/server/integrations/providers";

const TOKEN = "EAAB-secret";
const FIXTURE = JSON.parse(readFileSync("tests/fixtures/meta-ads/adsets-targeting.json", "utf8")) as { data: Record<string, unknown>[] };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const stub = (answer: (url: URL, init?: RequestInit) => Response | Promise<Response>) => {
  const f = vi.fn(async (url: string, init?: RequestInit) => answer(new URL(url), init));
  vi.stubGlobal("fetch", f);
  return f;
};
const later = () => Date.now() + 25_000;
/** One ad set of campaign "c1" with these targeting fields. */
const adset = (targeting: Record<string, unknown>, o: Record<string, unknown> = {}) => ({ id: "1", name: "Set", campaign_id: "c1", effective_status: "ACTIVE", targeting: { geo_locations: { countries: ["FR"] }, ...targeting }, ...o });
const read = async (rows: unknown[]) => {
  stub(() => json(200, { data: rows }));
  return fetchMetaTargeting(TOKEN, "act_123", later());
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("fetchMetaTargeting, the request", () => {
  it("GETs the ad sets with the token in the header, the expansion, no archived or deleted ad sets and 100 a page", async () => {
    const f = stub(() => json(200, FIXTURE));
    await fetchMetaTargeting(TOKEN, "act_123", later());
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0];
    expect(url.startsWith(`${GRAPH}/act_123/adsets?`)).toBe(true);
    expect(url).not.toContain(TOKEN);
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.body).toBeUndefined();
    expect((init!.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    const u = new URL(url);
    expect(u.pathname).toMatch(/^\/v\d+\.\d\/act_\d+\/adsets$/);
    expect(u.searchParams.get("fields")).toBe("id,name,campaign_id,effective_status,targeting{geo_locations,excluded_geo_locations,age_min,age_max,age_range,genders,targeting_automation}");
    const statuses = JSON.parse(u.searchParams.get("effective_status")!) as string[];
    expect(statuses).toContain("ACTIVE");
    expect(statuses).toContain("PAUSED");
    expect(statuses).not.toContain("ARCHIVED");
    expect(statuses).not.toContain("DELETED");
    expect(u.searchParams.get("limit")).toBe("100");
  });

  it("walks two pages by the after cursor", async () => {
    const f = stub((u) => json(200, u.searchParams.get("after")
      ? { data: [adset({}, { id: "2", name: "B", campaign_id: "c2" })] }
      : { data: [adset({})], paging: { cursors: { after: "CUR" }, next: "https://graph.facebook.com/next?access_token=x" } }));
    const r = await fetchMetaTargeting(TOKEN, "act_123", later());
    expect(f).toHaveBeenCalledTimes(2);
    expect(new URL(f.mock.calls[1][0]).searchParams.get("after")).toBe("CUR");
    expect(Object.keys(r).sort()).toEqual(["c1", "c2"]);
  });

  it("a slow first page stops at the deadline with no retry: no page read, so it is a failure, not too large", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = stub((_u, init) => new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted")))));
    const started = Date.now();
    await expect(fetchMetaTargeting(TOKEN, "act_123", started + 200)).rejects.toMatchObject({ reason: "failed" });
    expect(f).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("a deadline already passed asks for nothing and is a failure", async () => {
    const f = stub(() => json(200, { data: [adset({})], paging: { cursors: { after: "CUR" }, next: "x" } }));
    await expect(fetchMetaTargeting(TOKEN, "act_123", Date.now() - 1)).rejects.toMatchObject({ reason: "failed" });
    expect(f).toHaveBeenCalledTimes(0);
  });

  it("the deadline after a full page is too large (capped): the account has more pages than fit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = stub((u, init) => (u.searchParams.get("after")
      ? new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))))
      : json(200, { data: [adset({})], paging: { cursors: { after: "CUR" }, next: "x" } })));
    await expect(fetchMetaTargeting(TOKEN, "act_123", Date.now() + 300)).rejects.toMatchObject({ reason: "capped" });
    expect(f).toHaveBeenCalledTimes(2);
  });

  it.each([[400, 190, "reconnect", "meta-access-ended"], [403, 10, "permission", "meta-permission"], [400, 17, "rate_limited", undefined], [400, 341, "failed", "provider-busy"]])("%i code %i is %s, without Meta's text", async (status, code, reason, problem) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    stub(() => json(status, { error: { code, message: `private ${TOKEN}` } }));
    await expect(fetchMetaTargeting(TOKEN, "act_123", later())).rejects.toMatchObject({ reason, problem });
    expect(JSON.stringify(log.mock.calls)).not.toContain("private");
  });

  it("'reduce the amount of data' is too large (capped), without halving", async () => {
    const f = stub(() => json(500, { error: { code: 1, message: "Please reduce the amount of data you're asking for, then retry your request" } }));
    await expect(fetchMetaTargeting(TOKEN, "act_123", later())).rejects.toMatchObject({ reason: "capped" });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("other graphPages callers still send limit=500 and retry a server error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let n = 0;
    const f = stub(() => (n++ === 0 ? json(500, {}) : json(200, { data: [] })));
    await fetchMetaCampaigns(TOKEN, "123", "EUR");
    expect(f).toHaveBeenCalledTimes(2);
    expect(new URL(f.mock.calls[1][0]).searchParams.get("limit")).toBe("500");
  });
});

describe("fetchMetaTargeting, the groups", () => {
  it("reads the fixture: identical ad sets merged, paused only if all are, Advantage+ as suggestions, radius names kept and addresses dropped", async () => {
    const r = await read(FIXTURE.data);
    expect(r["120200000000000001"]).toEqual({
      more: 0,
      groups: [
        {
          names: ["Advantage+ broad"], paused: false,
          places: { list: [{ kind: "country", code: "FR" }], more: 0, other: 0 }, excluded: { list: [], more: 0, other: 0 },
          locationMeaning: null, ages: [[18, null]], agesExcluded: [], genders: ["women"],
          suggested: { ages: true, genders: true }, suggestedAges: [[25, 44]], signals: null, otherAdGroups: false, moreNames: 0,
        },
        {
          names: ["Spring BE women", "Spring FR women"], paused: false,
          places: { list: [{ kind: "country", code: "FR" }, { kind: "country", code: "BE" }], more: 0, other: 0 }, excluded: { list: [], more: 0, other: 0 },
          locationMeaning: null, ages: [[25, 44]], agesExcluded: [], genders: ["women"],
          suggested: null, suggestedAges: null, signals: null, otherAdGroups: false, moreNames: 0,
        },
      ],
    });
    const [lyon] = r["120200000000000002"].groups;
    expect(lyon.places).toEqual({
      list: [{ kind: "named", name: "Paris", country: "FR", radius: { value: 40, unit: "km" } }, { kind: "radius", name: "Lyon", radius: 10, unit: "km" }, { kind: "radius", name: null, radius: 5, unit: "mi" }],
      more: 0, other: 0,
    });
    expect(lyon.excluded).toEqual({ list: [{ kind: "named", name: "Corsica", country: "FR" }], more: 0, other: 0 });
    expect(lyon).toMatchObject({ ages: [[18, null]], genders: null, suggested: null });
    expect(JSON.stringify(r)).not.toContain("rue Priv");
    expect(JSON.stringify(r)).not.toContain("chemin Secret");
  });

  it("PAUSED and unknown statuses are paused; CAMPAIGN_PAUSED, IN_PROCESS and WITH_ISSUES run; merged is paused only if all are", async () => {
    const t = (n: string, s: string, age = 20) => adset({ age_min: age }, { id: n, name: n, effective_status: s });
    const r = await read([t("a", "PAUSED", 20), t("b", "PENDING_REVIEW", 21), t("c", "CAMPAIGN_PAUSED", 22), t("d", "IN_PROCESS", 23), t("e", "WITH_ISSUES", 24), t("f", "PAUSED", 30), t("g", "ADSET_PAUSED", 30)]);
    const by = Object.fromEntries(r.c1.groups.map((g) => [g.names.join(","), g.paused]));
    expect(by).toEqual({ a: true, b: true, c: false, d: false, e: false, "f,g": true });
    const mixed = await read([t("a", "PAUSED"), t("b", "ACTIVE")]);
    expect(mixed.c1.groups).toHaveLength(1);
    expect(mixed.c1.groups[0]).toMatchObject({ names: ["a", "b"], paused: false });
  });

  it.each([
    ["advantage_audience 1", { targeting_automation: { advantage_audience: 1 }, age_min: 21, age_max: 65, age_range: [25, 54], genders: [1] }, { ages: true, genders: true }, [[21, null]], [[25, 54]]],
    ["individual_setting.gender only", { targeting_automation: { advantage_audience: 0, individual_setting: { gender: 1 } }, age_min: 25, age_max: 44, genders: [2] }, { ages: false, genders: true }, [[25, 44]], null],
    ["individual_setting.age only", { targeting_automation: { individual_setting: { age: 1 } }, age_min: 18, age_max: 65, age_range: [30, 65] }, { ages: true, genders: false }, [[18, null]], [[30, null]]],
    ["automation missing, age_max 65 and age_range present", { age_min: 18, age_max: 65, age_range: [25, 44] }, { ages: true, genders: true }, [[18, null]], [[25, 44]]],
  ])("Advantage+: %s", async (_name, targeting, suggested, ages, suggestedAges) => {
    const [g] = (await read([adset(targeting)])).c1.groups;
    expect(g).toMatchObject({ suggested, ages, suggestedAges });
  });

  it("automation missing and no age_range: the ages are limits", async () => {
    const [g] = (await read([adset({ age_min: 18, age_max: 65 })])).c1.groups;
    expect(g).toMatchObject({ suggested: null, suggestedAges: null, ages: [[18, null]] });
    const [h] = (await read([adset({})])).c1.groups;
    expect(h).toMatchObject({ suggested: null, ages: null, genders: null });
  });

  it("genders: 1 men, 2 women, both or none all", async () => {
    const r = await read([adset({ genders: [1] }, { id: "1", name: "m" }), adset({ genders: [1, 2] }, { id: "2", name: "b", campaign_id: "c2" }), adset({ genders: [2] }, { id: "3", name: "w", campaign_id: "c3" })]);
    expect([r.c1.groups[0].genders, r.c2.groups[0].genders, r.c3.groups[0].genders]).toEqual([["men"], null, ["women"]]);
  });

  it("every documented place key is a place; worldwide; an unknown key counts as other", async () => {
    const named = ["regions", "cities", "zips", "geo_markets", "electoral_districts", "places", "neighborhoods", "subcities", "metro_areas", "large_geo_areas", "medium_geo_areas", "small_geo_areas"];
    const geo = Object.fromEntries(named.map((k) => [k, [{ key: "1", name: k, country: "FR" }]]));
    const [g] = (await read([adset({ geo_locations: { ...geo, location_types: ["home"], future_key: [{ key: "9" }, { key: "10" }] } })])).c1.groups;
    expect(g.places.list).toHaveLength(10);
    expect(g.places.more).toBe(2);
    expect(g.places.other).toBe(2);
    expect(g.places.list.every((p) => p.kind === "named")).toBe(true);
    const [w] = (await read([adset({ geo_locations: { country_groups: ["worldwide"] } })])).c1.groups;
    expect(w.places).toEqual({ list: [{ kind: "worldwide" }], more: 0, other: 0 });
  });

  it("an ad set with only an unknown place key isn't 'Everywhere'", async () => {
    const [g] = (await read([adset({ geo_locations: { new_kind: [{ key: "1" }], location_types: ["home"] } })])).c1.groups;
    expect(g.places).toEqual({ list: [], more: 0, other: 1 });
  });

  it("names are cleaned to 80 characters; empty names stay empty for the web to label; empty place names count as other", async () => {
    const long = `${"x".repeat(90)}`;
    const r = await read([
      adset({ geo_locations: { cities: [{ key: "1", name: "  " }, { key: "2", name: "Lyon‮" }] } }, { name: long }),
      adset({ age_min: 30 }, { id: "2", name: "​" }),
    ]);
    const [a, b] = r.c1.groups;
    expect(b.names).toEqual(["x".repeat(80)]);
    expect(b.places).toEqual({ list: [{ kind: "named", name: "Lyon", country: null }], more: 0, other: 1 });
    expect(a.names).toEqual([""]);
  });

  it("12 different ad sets give 10 groups and 2 more, in the same order every time", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => adset({ age_min: 18 + i }, { id: String(i), name: `Set ${String.fromCharCode(76 - i)}`, effective_status: i % 3 ? "ACTIVE" : "PAUSED" }));
    const one = await read(rows);
    const two = await read([...rows].reverse());
    expect(one.c1.groups).toHaveLength(10);
    expect(one.c1.more).toBe(2);
    expect(two).toEqual(one);
    const paused = one.c1.groups.map((g) => g.paused);
    expect(paused.indexOf(true)).toBeGreaterThan(paused.lastIndexOf(false));
  });

  it("'more' counts the ad sets in the groups past 10, not the groups", async () => {
    const rows = Array.from({ length: 11 }, (_, i) => adset({ age_min: 18 + i }, { id: String(i), name: `Set ${String.fromCharCode(65 + i)}` }));
    rows.push(adset({ age_min: 28 }, { id: "x", name: "Set Z" }), adset({ age_min: 28 }, { id: "y", name: "Set Y" }));
    const r = await read(rows);
    expect(r.c1.groups).toHaveLength(10);
    expect(r.c1.more).toBe(3); // the 11th group holds Set K, Set Y and Set Z
  });

  it("more than 3 identical ad sets join as three names and a count", async () => {
    const r = await read(["d", "a", "c", "b", "e"].map((n) => adset({}, { id: n, name: n })));
    expect(r.c1.groups[0]).toMatchObject({ names: ["a", "b", "c"], moreNames: 2 });
  });

  it("a city or place with a radius keeps it: Paris +40 km", async () => {
    const [g] = (await read([adset({ geo_locations: { cities: [{ key: "1", name: "Paris", country: "FR", radius: 40, distance_unit: "kilometer" }], places: [{ key: "2", name: "Shop", radius: 2, distance_unit: "mile", latitude: 1, longitude: 2 }] } })])).c1.groups;
    expect(g.places.list).toEqual([
      { kind: "named", name: "Paris", country: "FR", radius: { value: 40, unit: "km" } },
      { kind: "named", name: "Shop", country: null, radius: { value: 2, unit: "mi" } },
    ]);
  });

  it("reads the live account's shape (probe 2026-12-14): automation always there, per-dimension settings, no genders key", async () => {
    const live = JSON.parse(readFileSync("tests/fixtures/meta-ads/adsets-targeting-live-shape.json", "utf8")) as { data: unknown[] };
    const r = await read(live.data);
    const groups = Object.values(r).flatMap((c) => c.groups);
    expect(groups.every((g) => g.genders === null)).toBe(true);
    expect(r.c1.groups[0]).toMatchObject({ suggested: { ages: true, genders: true }, ages: [[18, null]], suggestedAges: [[25, 54]], places: { list: [{ kind: "country", code: "FR" }], more: 0, other: 0 } });
    expect(r.c2.groups[0]).toMatchObject({ suggested: null, ages: [[25, 44]], places: { list: [{ kind: "named", name: "Lyon", country: "FR", radius: { value: 25, unit: "km" } }] } });
    // individual_setting.geo is read as nothing: Meta's docs say locations are never widened by Advantage+ audience.
    expect(r.c3.groups[0].places.list).toEqual([{ kind: "country", code: "BE" }]);
  });
});
