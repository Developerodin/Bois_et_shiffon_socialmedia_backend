// Shapes from Google's v26 docs (tests/fixtures/google-ads, built from the docs, not recorded). Task 9's live probe checks them.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import campaignCriteria from "./fixtures/google-ads/campaign-criteria.json";
import adGroupCriteria from "./fixtures/google-ads/ad-group-criteria.json";
import geoTargets from "./fixtures/google-ads/geo-targets.json";
import assetGroupSignals from "./fixtures/google-ads/asset-group-signals.json";
import audiences from "./fixtures/google-ads/audiences.json";
import { assertReadUrl, fetchGoogleTargeting, GoogleTargetingRefused, RETRY_WAITS_MS, type GeoName, type GoogleAccess } from "@/server/data/google-ads";

type Call = { url: string; query: string };
let calls: Call[];
const stream = (results: unknown[]) => [{ results, fieldMask: "", requestId: "t" }];
type Answers = Partial<Record<"campaign_criterion" | "ad_group_criterion" | "geo_target_constant" | "asset_group_signal" | "audience", unknown>>;
const FIXTURES: Answers = { campaign_criterion: campaignCriteria, ad_group_criterion: adGroupCriteria, geo_target_constant: geoTargets, asset_group_signal: assetGroupSignals, audience: audiences };

/** Answers each searchStream by its FROM; records every call. */
function stub(answers: Answers = FIXTURES) {
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const query = JSON.parse(String(init.body)).query as string;
    calls.push({ url, query });
    const from = /FROM (\w+)/.exec(query)?.[1] as keyof Answers;
    const body = answers[from] ?? stream([]);
    return new Response(JSON.stringify(body), { status: 200 });
  }));
}
const access = (): GoogleAccess => ({ current: vi.fn(async () => "ya29.t"), renew: vi.fn(async () => "ya29.r") });
const TARGET = { customerId: "1234567890", loginCustomerId: null };
type Hooks = { pmax: boolean; names: (ids: string[]) => Promise<Map<string, GeoName>>; remember: (names: Map<string, GeoName>) => Promise<void>; charge: (calls: number) => Promise<boolean> };
const hooks = (o: Partial<Hooks> = {}): Hooks & { charged: number[]; order: string[] } => {
  const charged: number[] = [];
  const order: string[] = [];
  return {
    pmax: false,
    names: async () => new Map(),
    remember: async () => {},
    charge: async (n) => {
      charged.push(n);
      order.push(`charge ${n} after ${calls.length} calls`);
      return true;
    },
    ...o,
    charged,
    order,
  };
};
const read = (h = hooks(), signal?: AbortSignal) => fetchGoogleTargeting(access(), TARGET, h, signal);
const from = (table: string) => calls.filter((c) => new RegExp(`FROM ${table}\\b`).test(c.query));

/** A campaign_criterion row of campaign 900. */
const cc = (criterion: Record<string, unknown>, meaning: string | null = "PRESENCE") => ({ campaign: { id: "900", advertisingChannelType: "SEARCH", ...(meaning === null ? {} : { geoTargetTypeSetting: { positiveGeoTargetType: meaning } }) }, campaignCriterion: { negative: false, ...criterion } });
/** An ad_group_criterion row of campaign 900. */
const ag = (id: string, criterion: Record<string, unknown>, status = "ENABLED") => ({ campaign: { id: "900" }, adGroup: { id, name: `Group ${id}`, status }, adGroupCriterion: { negative: false, ...criterion } });
const age = (type: string, negative = false) => ({ type: "AGE_RANGE", negative, ageRange: { type } });
const gender = (type: string, negative = false) => ({ type: "GENDER", negative, gender: { type } });
const loc = (id: string, negative = false) => ({ type: "LOCATION", negative, location: { geoTargetConstant: `geoTargetConstants/${id}` } });
const ALL_BUT_YOUNG = [[25, 34], [35, 44], [45, 54], [55, 64], [65, null]];

let logs: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  RETRY_WAITS_MS.splice(0, 2, 0, 0);
  logs = [vi.spyOn(console, "error").mockImplementation(() => {}), vi.spyOn(console, "warn").mockImplementation(() => {})];
});
afterEach(() => {
  vi.unstubAllGlobals();
  for (const l of logs) l.mockRestore();
});

describe("fetchGoogleTargeting, criteria and names", () => {
  it("every call is a read URL; both criteria queries ask for ENABLED criteria only", async () => {
    stub();
    await read();
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(() => assertReadUrl(c.url)).not.toThrow();
    expect(from("campaign_criterion")[0].query).toContain("campaign_criterion.status = 'ENABLED'");
    expect(from("ad_group_criterion")[0].query).toContain("ad_group_criterion.status = 'ENABLED'");
    expect(from("campaign_criterion")[0].query).toContain("'LOCATION_GROUP'");
  });

  it("C-H1: of 3 ad groups only the one with its own limit is named; the rest are 'Other ad groups' with the campaign's", async () => {
    stub();
    const r = await read();
    expect(r["111"]).toEqual({
      more: 0,
      groups: [
        {
          names: [], moreNames: 0, paused: false, otherAdGroups: true, locationMeaning: "in",
          places: { list: [{ kind: "country", code: "FR" }, { kind: "country", code: "BE" }], more: 0, other: 0 },
          excluded: { list: [{ kind: "named", name: "Paris", country: "FR" }], more: 0, other: 0 },
          ages: null, agesExcluded: [], genders: null, suggested: null, suggestedAges: null, signals: null,
        },
        {
          names: ["Trail shoes"], moreNames: 0, paused: false, otherAdGroups: false, locationMeaning: "in",
          places: { list: [{ kind: "country", code: "FR" }, { kind: "country", code: "BE" }], more: 0, other: 0 },
          excluded: { list: [{ kind: "named", name: "Paris", country: "FR" }], more: 0, other: 0 },
          ages: ALL_BUT_YOUNG, agesExcluded: [[18, 24]], genders: null, suggested: null, suggestedAges: null, signals: null,
        },
      ],
    });
  });

  it("positives minus negatives in one ad group; the campaign's negatives reach every ad group", async () => {
    stub({
      campaign_criterion: stream([cc(gender("MALE", true))]),
      ad_group_criterion: stream([
        ag("1", age("AGE_RANGE_25_34")), ag("1", age("AGE_RANGE_35_44")), ag("1", age("AGE_RANGE_35_44", true)),
        ag("2", age("AGE_RANGE_65_UP", true)),
        ag("3", gender("FEMALE")), ag("3", gender("MALE")),
      ]),
    });
    const { groups } = (await read())["900"];
    expect(groups.map((g) => [g.names, g.ages, g.agesExcluded, g.genders, g.otherAdGroups])).toEqual([
      [[], null, [], ["women"], true],
      [["Group 1"], [[25, 34]], [], ["women"], false],
      [["Group 2"], [[18, 24], [25, 34], [35, 44], [45, 54], [55, 64]], [[65, null]], ["women"], false],
    ]);
  });

  it.each([["PRESENCE", "in"], ["PRESENCE_OR_INTEREST", "in_or_interested"], ["SEARCH_INTEREST", "searching"], ["UNSPECIFIED", null], ["UNKNOWN", null], [null, null]])("location meaning %s is %s", async (meaning, want) => {
    stub({ campaign_criterion: stream([cc(loc("2250"), meaning)]) });
    const r = await read(hooks({ names: async () => new Map([["2250", { name: "France", country: "FR", type: "Country" }]]) }));
    expect(r["900"].groups[0].locationMeaning).toBe(want);
  });

  it("LOCATION_GROUP counts as another place, so a campaign with only that isn't 'Everywhere'; proximity is a radius", async () => {
    stub({ campaign_criterion: stream([cc({ type: "LOCATION_GROUP" }), cc({ type: "PROXIMITY", proximity: { radius: 10, radiusUnits: "KILOMETERS", address: { cityName: "Lyon" } } }), cc({ type: "PROXIMITY", proximity: { radius: 3, radiusUnits: "MILES" } })]) });
    const [g] = (await read())["900"].groups;
    expect(g.places).toEqual({ list: [{ kind: "radius", name: "Lyon", radius: 10, unit: "km" }, { kind: "radius", name: null, radius: 3, unit: "mi" }], more: 0, other: 1 });
    stub({ campaign_criterion: stream([cc({ type: "LOCATION_GROUP" })]) });
    expect((await read())["900"].groups[0].places).toEqual({ list: [], more: 0, other: 1 });
  });

  it("round 1 is charged 2 before any call; refused, nothing is sent", async () => {
    stub();
    const h = hooks();
    await read(h);
    expect(h.order[0]).toBe("charge 2 after 0 calls");
    stub();
    await expect(read(hooks({ charge: async () => false }))).rejects.toBeInstanceOf(GoogleTargetingRefused);
    expect(calls).toHaveLength(0);
  });

  it("names already cached: no name query and no second charge; new names are handed back to be cached", async () => {
    stub();
    const cached = new Map<string, GeoName>([["2250", { name: "France", country: "FR", type: "Country" }], ["2056", { name: "Belgium", country: "BE", type: "Country" }], ["1006094", { name: "Paris", country: "FR", type: "City" }]]);
    const h = hooks({ names: async (ids) => new Map([...cached].filter(([id]) => ids.includes(id))) });
    await read(h);
    expect(from("geo_target_constant")).toHaveLength(0);
    expect(h.charged).toEqual([2]);
    stub();
    const remember = vi.fn(async () => {});
    const h2 = hooks({ remember });
    await read(h2);
    expect(h2.charged).toEqual([2, 1]);
    expect(from("geo_target_constant")[0].query).toMatch(/geo_target_constant\.id IN \((2250|2056|1006094)(, (2250|2056|1006094)){2}\)/);
    expect(remember).toHaveBeenCalledWith(cached);
  });

  it("501 missing names: one name query for the first 500, and the last is a place Google didn't name", async () => {
    const ids = Array.from({ length: 501 }, (_, i) => String(1000 + i));
    stub({
      campaign_criterion: stream(ids.map((id) => cc(loc(id)))),
      geo_target_constant: stream(ids.slice(0, 500).map((id) => ({ geoTargetConstant: { id, name: `City ${id}`, countryCode: "FR", targetType: "City" } }))),
    });
    const h = hooks();
    const [g] = (await read(h))["900"].groups;
    expect(from("geo_target_constant")).toHaveLength(1);
    expect(from("geo_target_constant")[0].query.match(/\d{4}/g)).toHaveLength(500);
    expect(h.charged).toEqual([2, 1]);
    expect(g.places).toMatchObject({ more: 490, other: 1 });
    expect(g.places.list).toHaveLength(10);
  });

  it("a refused round 2 leaves the places unnamed, not a failure", async () => {
    stub();
    const h = hooks({ charge: async (n) => n === 2 });
    const r = await read(h);
    expect(from("geo_target_constant")).toHaveLength(0);
    expect(r["111"].groups[0].places).toEqual({ list: [], more: 0, other: 2 });
    expect(r["111"].groups[0].excluded).toEqual({ list: [], more: 0, other: 1 });
  });

  it("a name cache that fails leaves the names to the name query", async () => {
    stub();
    const r = await read(hooks({ names: async () => Promise.reject(new Error("db down")) }));
    expect(r["111"].groups[0].places.list).toHaveLength(2);
  });

  it("an aborted signal is the deadline stop, with no retry after it", async () => {
    calls = [];
    const ctl = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push({ url, query: "" });
      ctl.abort();
      throw new Error("aborted");
    }));
    await expect(read(hooks(), ctl.signal)).rejects.toMatchObject({ reason: "failed", code: "deadline" });
    expect(calls.length).toBeLessThanOrEqual(2); // round 1 sends its queries together; none is retried
  });

  it.each([
    ["an unknown age range", stream([cc(age("AGE_RANGE_70_UP"))])],
    ["an unknown gender", stream([cc(gender("OTHER"))])],
    ["an unknown criterion type", stream([cc({ type: "KEYWORD" })])],
  ])("%s fails the read (never wrong text)", async (_n, rows) => {
    stub({ campaign_criterion: rows });
    await expect(read()).rejects.toMatchObject({ reason: "failed" });
  });

  it("AGE_RANGE_UNDETERMINED and an undetermined gender change nothing", async () => {
    stub({ campaign_criterion: stream([cc(age("AGE_RANGE_UNDETERMINED", true)), cc(gender("UNDETERMINED", true))]) });
    expect((await read())["900"].groups[0]).toMatchObject({ ages: null, agesExcluded: [], genders: null });
  });

  it("no PMax: the signals query isn't sent", async () => {
    stub();
    await read();
    expect(from("asset_group_signal")).toHaveLength(0);
    expect(from("audience")).toHaveLength(0);
  });
});

describe("fetchGoogleTargeting, Performance Max signals", () => {
  /** An asset_group_signal row of campaign 333's asset group `id`. */
  const sig = (id: string, signal: Record<string, unknown>, status = "ENABLED") => ({ campaign: { id: "333" }, assetGroup: { id, name: `Assets ${id}`, status }, assetGroupSignal: signal });
  const theme = (text: string, approvalStatus?: string) => ({ ...(approvalStatus ? { approvalStatus } : {}), searchTheme: { text } });
  const aud = (n: number, customer = "1234567890") => ({ audience: { audience: `customers/${customer}/audiences/${n}` } });

  it("round 1 is charged 3 and sends the criteria and the signals together; the fixture reads as hints beside the campaign group", async () => {
    stub();
    const h = hooks({ pmax: true });
    const r = await read(h);
    expect(h.order[0]).toBe("charge 3 after 0 calls");
    expect(calls.slice(0, 3).map((c) => /FROM (\w+)/.exec(c.query)![1]).sort()).toEqual(["ad_group_criterion", "asset_group_signal", "campaign_criterion"]);
    expect(h.charged).toEqual([3, 2]);
    expect(r["333"].groups).toEqual([
      {
        names: [], moreNames: 0, paused: false, otherAdGroups: false, locationMeaning: "in_or_interested",
        places: { list: [{ kind: "country", code: "FR" }], more: 0, other: 1 }, excluded: { list: [], more: 0, other: 0 },
        ages: ALL_BUT_YOUNG, agesExcluded: [[18, 24]], genders: null, suggested: null, suggestedAges: null, signals: null,
      },
      {
        names: ["Winter boots"], moreNames: 0, paused: false, otherAdGroups: false, locationMeaning: null,
        places: { list: [], more: 0, other: 0 }, excluded: { list: [], more: 0, other: 0 },
        ages: null, agesExcluded: [], genders: null, suggested: null, suggestedAges: null,
        signals: { ages: [[25, 34], [35, 44]], genders: ["women"], audienceNames: ["Past buyers"], segments: 3, searchThemes: ["running socks", "trail shoes"], moreThemes: 0 },
      },
      {
        names: ["Gift ideas"], moreNames: 0, paused: true, otherAdGroups: false, locationMeaning: null,
        places: { list: [], more: 0, other: 0 }, excluded: { list: [], more: 0, other: 0 },
        ages: null, agesExcluded: [], genders: null, suggested: null, suggestedAges: null,
        signals: { ages: [[65, null]], genders: null, audienceNames: [], segments: 0, searchThemes: [], moreThemes: 0 },
      },
    ]);
  });

  it("DISAPPROVED themes are dropped; LIMITED, UNDER_REVIEW and absent are kept; past 10 themes the rest are counted", async () => {
    const themes = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"].map((t) => sig("1", theme(t)));
    stub({ asset_group_signal: stream([sig("2", theme("bad", "DISAPPROVED")), sig("2", theme("lim", "LIMITED")), sig("2", theme("rev", "UNDER_REVIEW")), sig("2", theme("unk", "UNKNOWN")), sig("2", theme("bare")), ...themes]) });
    const groups = (await read(hooks({ pmax: true })))["333"].groups;
    const by = Object.fromEntries(groups.filter((g) => g.signals).map((g) => [g.names[0], g.signals!]));
    expect(by["Assets 2"].searchThemes).toEqual(["bare", "lim", "rev", "unk"]);
    expect(by["Assets 1"]).toMatchObject({ searchThemes: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"], moreThemes: 1 });
    expect(from("audience")).toHaveLength(0); // no audiences: no query 5
  });

  it("an audience of another customer is dropped before any query; a REMOVED one is skipped; one with no name adds none", async () => {
    stub({
      asset_group_signal: stream([sig("1", aud(1)), sig("1", aud(2, "9999999999")), sig("1", aud(3)), sig("1", aud(4))]),
      audience: stream([
        { audience: { resourceName: "customers/1234567890/audiences/1", name: "Loyal", status: "ENABLED", dimensions: [{ gender: { genders: ["MALE", "UNDETERMINED"] } }] } },
        { audience: { resourceName: "customers/1234567890/audiences/3", name: "Gone", status: "REMOVED", dimensions: [{ age: { ageRanges: [{ minAge: 18, maxAge: 24 }] } }] } },
        { audience: { resourceName: "customers/1234567890/audiences/4", status: "ENABLED", dimensions: [{ audienceSegments: { segments: [{}, {}] } }, { householdIncome: { incomeRanges: ["INCOME_RANGE_0_50"] } }, { parentalStatus: { parentalStatuses: ["NOT_A_PARENT"] } }] } },
      ]),
    });
    const [, g] = (await read(hooks({ pmax: true })))["333"].groups;
    expect(from("audience")[0].query).not.toContain("9999999999");
    expect(from("audience")[0].query).toContain("'customers/1234567890/audiences/1', 'customers/1234567890/audiences/3', 'customers/1234567890/audiences/4'");
    expect(g.signals).toEqual({ ages: null, genders: ["men"], audienceNames: ["Loyal"], segments: 2, searchThemes: [], moreThemes: 0 });
    expect(JSON.stringify(g)).not.toMatch(/INCOME|PARENT|Gone/);
  });

  it("a refused query 5 keeps the themes and says audiences are set", async () => {
    stub({ asset_group_signal: stream([sig("1", aud(1)), sig("1", theme("boots"))]) });
    const [, g] = (await read(hooks({ pmax: true, charge: async (n) => n === 3 })))["333"].groups;
    expect(from("audience")).toHaveLength(0);
    expect(g.signals).toEqual({ ages: null, genders: null, audienceNames: [], segments: 0, searchThemes: ["boots"], moreThemes: 0, audiencesUnread: true });
  });

  it("an asset group whose only audience leaves nothing to show adds no group (no empty signal line)", async () => {
    stub({
      asset_group_signal: stream([sig("1", aud(3))]),
      audience: stream([{ audience: { resourceName: "customers/1234567890/audiences/3", name: "Gone", status: "REMOVED", dimensions: [] } }]),
    });
    expect((await read(hooks({ pmax: true })))["333"].groups).toHaveLength(1);
  });

  it("an age segment Google doesn't allow fails the read", async () => {
    stub({ asset_group_signal: stream([sig("1", aud(1))]), audience: stream([{ audience: { resourceName: "customers/1234567890/audiences/1", status: "ENABLED", dimensions: [{ age: { ageRanges: [{ minAge: 21 }] } }] } }]) });
    await expect(read(hooks({ pmax: true }))).rejects.toMatchObject({ reason: "failed" });
  });

  it("a deadline in round 1 stays 'deadline' (nothing read yet, not evidence of size)", async () => {
    calls = [];
    const ctl = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, query: String(init.body) });
      ctl.abort();
      throw new Error("aborted");
    }));
    const h = hooks();
    await expect(read(h, ctl.signal)).rejects.toMatchObject({ code: "deadline" });
    expect(h.charged).toEqual([2]);
  });

  it("a deadline in round 2, after round 1 returned rows, is 'deadline_after_rows' (the account is big)", async () => {
    const ctl = new AbortController();
    calls = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const query = JSON.parse(String(init.body)).query as string;
      calls.push({ url, query });
      const table = /FROM (\w+)/.exec(query)![1] as keyof Answers;
      if (table === "geo_target_constant") {
        ctl.abort();
        throw new Error("aborted");
      }
      return new Response(JSON.stringify(FIXTURES[table] ?? stream([])), { status: 200 });
    }));
    await expect(read(hooks(), ctl.signal)).rejects.toMatchObject({ reason: "failed", code: "deadline_after_rows" });
  });

  it("round 2 isn't charged or sent when the deadline passed during round 1", async () => {
    const ctl = new AbortController();
    calls = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const query = JSON.parse(String(init.body)).query as string;
      calls.push({ url, query });
      const table = /FROM (\w+)/.exec(query)![1] as keyof Answers;
      if (table === "ad_group_criterion") ctl.abort(); // the answer arrives, the time is up
      return new Response(JSON.stringify(FIXTURES[table] ?? stream([])), { status: 200 });
    }));
    const h = hooks();
    await expect(read(h, ctl.signal)).rejects.toMatchObject({ code: "deadline_after_rows" });
    expect(h.charged).toEqual([2]);
    expect(from("geo_target_constant")).toHaveLength(0);
  });

  it("an ad group's own exclusions add to the campaign's", async () => {
    stub({
      campaign_criterion: stream([cc(loc("2250")), cc(loc("1006094", true))]),
      ad_group_criterion: stream([ag("1", loc("2056", true))]),
      geo_target_constant: geoTargets,
    });
    const [, named] = (await read())["900"].groups;
    expect(named.excluded.list.map((p) => (p.kind === "named" ? p.name : p.kind === "country" ? p.code : "")).sort()).toEqual(["BE", "Paris"]);
  });

  it("signals never fill a group's own ages or genders", async () => {
    stub();
    const groups = (await read(hooks({ pmax: true })))["333"].groups.filter((g) => g.signals);
    expect(groups.length).toBe(2);
    for (const g of groups) expect([g.ages, g.genders, g.agesExcluded]).toEqual([null, null, []]);
  });

  it("an asset group without signals adds no group", async () => {
    stub({ asset_group_signal: stream([sig("1", theme("x", "DISAPPROVED"))]) });
    expect((await read(hooks({ pmax: true })))["333"].groups).toHaveLength(1);
  });
});
