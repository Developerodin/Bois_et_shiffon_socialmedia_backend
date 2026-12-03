import { ContentChannel } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { channelsWhere, matchesPlatforms, parsePlatformSelection, PLATFORM_MAP_ROWS } from "@/server/content/platform-filter";
import { isPagedRequest, parseIdeasQuery } from "@/server/content/opportunity-list";
import { PLATFORM_KEYS, platformOfChannel } from "@/shared";

describe("platforms", () => {
  it("puts every content channel on exactly one platform, Instagram's formats together, Facebook alone, no Meta", () => {
    for (const c of Object.values(ContentChannel)) expect(platformOfChannel(c), c).not.toBeNull();
    expect(["INSTAGRAM_POST", "INSTAGRAM_CAROUSEL", "INSTAGRAM_REEL", "INSTAGRAM_STORY"].map(platformOfChannel)).toEqual(Array(4).fill("instagram"));
    expect(platformOfChannel("FACEBOOK_POST")).toBe("facebook");
    expect(PLATFORM_KEYS).not.toContain("meta");
    expect(platformOfChannel("MYSPACE_POST")).toBeNull();
    expect(PLATFORM_MAP_ROWS.channels).toHaveLength(Object.values(ContentChannel).length);
  });

  it("parses platforms in one order, each once, and refuses unknown ones and Meta", () => {
    expect(parsePlatformSelection("pinterest, instagram,pinterest", null)).toEqual({ platforms: ["instagram", "pinterest"], unassigned: false });
    expect(parsePlatformSelection(null, "1")).toEqual({ platforms: [], unassigned: true });
    expect(parsePlatformSelection("", "false")).toEqual({ platforms: [], unassigned: false });
    expect(parsePlatformSelection("meta", null)).toMatch(/unknown platform "meta"/);
    expect(parsePlatformSelection("INSTAGRAM_POST", null)).toMatch(/unknown platform/);
    expect(parsePlatformSelection(null, "yes")).toMatch(/unassigned/);
  });

  it("matches with OR across platforms; Unassigned is no known channel", () => {
    const ig = { platforms: ["instagram" as const], unassigned: false };
    const igOrPin = { platforms: ["instagram" as const, "pinterest" as const], unassigned: false };
    const none = { platforms: [], unassigned: true };
    expect(matchesPlatforms(["INSTAGRAM_CAROUSEL", "PINTEREST_PIN"], ig)).toBe(true);
    expect(matchesPlatforms(["FACEBOOK_POST"], igOrPin)).toBe(false);
    expect(matchesPlatforms(["PINTEREST_PIN"], igOrPin)).toBe(true);
    expect(matchesPlatforms([], none)).toBe(true);
    expect(matchesPlatforms(["MYSPACE_POST"], none)).toBe(true);
    expect(matchesPlatforms(["FACEBOOK_POST"], none)).toBe(false);
    expect(matchesPlatforms(["FACEBOOK_POST"], { platforms: [], unassigned: false })).toBe(true);
  });

  it("builds the Prisma filter: nothing chosen is no constraint, the rest an OR", () => {
    expect(channelsWhere({ platforms: [], unassigned: false })).toEqual({});
    expect(channelsWhere({ platforms: ["facebook", "pinterest"], unassigned: true })).toEqual({
      OR: [{ channels: { hasSome: ["FACEBOOK_POST", "PINTEREST_PIN"] } }, { NOT: { channels: { hasSome: PLATFORM_MAP_ROWS.channels } } }],
    });
  });
});

describe("ideas query", () => {
  const q = (s: string) => parseIdeasQuery(new URLSearchParams(s));
  it("is paged only when a paging or filter parameter is present", () => {
    expect(isPagedRequest(new URLSearchParams(""))).toBe(false);
    expect(isPagedRequest(new URLSearchParams("foo=1"))).toBe(false);
    for (const p of ["status=all", "platforms=x", "unassigned=1", "cursor=a", "limit=5", "facets=0"]) expect(isPagedRequest(new URLSearchParams(p)), p).toBe(true);
  });
  it("defaults to every status, 30 a page, no cursor", () => {
    expect(q("limit=30")).toEqual({ status: "all", platforms: { platforms: [], unassigned: false }, cursor: null, limit: 30, facets: true });
    expect(q("facets=0")).toMatchObject({ facets: false });
    expect(q("facets=no")).toMatch(/facets/);
  });
  it("refuses a bad status, limit or cursor", () => {
    expect(q("status=NEW")).toMatch(/status/);
    expect(q("status=shortlisted")).toMatchObject({ status: "shortlisted" });
    expect(q("limit=0")).toMatch(/limit/);
    expect(q("limit=101")).toMatch(/limit/);
    expect(q("limit=2.5")).toMatch(/limit/);
    expect(q("cursor=nope")).toMatch(/cursor/);
    expect(q(`cursor=${Buffer.from(JSON.stringify({ s: "x" })).toString("base64url")}`)).toMatch(/cursor/);
    expect(q(`cursor=${Buffer.from(JSON.stringify({ s: 1e12, at: new Date(0).toISOString(), id: "a" })).toString("base64url")}`)).toMatch(/cursor/);
    expect(q(`cursor=${"A".repeat(401)}`)).toMatch(/cursor/);
    const good = Buffer.from(JSON.stringify({ s: 5, at: new Date(0).toISOString(), id: "abc" })).toString("base64url");
    expect(q(`cursor=${good}`)).toMatchObject({ cursor: { s: 5, id: "abc" } });
  });
});
