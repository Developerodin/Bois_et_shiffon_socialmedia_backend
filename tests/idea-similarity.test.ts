import { describe, expect, it } from "vitest";
import { compare, decide, keepNote, repeatNote, themesOf, tokens, variationNote, type Existing } from "@/server/content/idea-similarity";
import { coverage, coverageBlock } from "@/server/content/idea-coverage";

const idea = (title: string, status: string, over: Partial<Existing> = {}, claimable = true): Existing => ({
  title, ref: { kind: "idea", id: title, status, claimable }, ...over,
});

describe("keepNote", () => {
  it("keeps a repeat or variation note on a refreshed reason, once, and adds none to a plain one", () => {
    const repeat = repeatNote(idea('Oak "care" guide', "DISMISSED"));
    const variation = variationNote(idea("Table care", "NEW"), "adds a seasonal angle; is for INSTAGRAM_REEL rather than INSTAGRAM_POST");
    expect(keepNote(`${repeat} old`, "new")).toBe(`${repeat} new`);
    expect(keepNote(`${variation} old`, "new")).toBe(`${variation} new`);
    expect(keepNote(`${repeat} old`, `${repeat} new`)).toBe(`${repeat} new`);
    expect(keepNote("Plain reason. Possible repeat of nothing.", "new")).toBe("new");
    expect(keepNote(`${repeat} old`, "y".repeat(2000)).length).toBe(2000);
  });
});

describe("compare", () => {
  it("reads the brief's pairs", () => {
    expect(compare({ title: "How to care for a wooden table" }, { title: "Caring for your wooden dining table" }).kind).not.toBe("separate");
    expect(compare({ title: "TV unit measurement checklist" }, { title: "How to measure space for a TV unit" }).kind).toBe("duplicate");
    expect(compare({ title: "Choosing a dining table" }, { title: "Styling a dining table for winter" }).kind).toBe("separate");
  });

  it("still reads the TV pair as a duplicate with real, differently worded angles and summaries", () => {
    const a = { title: "TV unit measurement checklist", angle: "Five measurements to take before ordering", summary: "Width, height, depth and the cable gap: what to check in your living room." };
    const b = { title: "How to measure space for a TV unit", angle: "Measure twice, buy once", summary: "Customers ask how much room to leave around a TV stand." };
    expect(compare(a, b).kind).toBe("duplicate");
  });

  it("keeps 2-letter words, folds accents and merges word forms", () => {
    expect([...tokens("Le meuble TV en bois")]).toEqual(["meuble", "tv", "wood"]);
    expect(tokens("Entretien d'une table")).toEqual(tokens("entretenir la table"));
  });

  it("reads themes in English and French", () => {
    expect([...themesOf("Choisir sa table")]).toEqual(["buying guidance"]);
    expect(themesOf("Styling a dining table for winter")).toEqual(new Set(["styling", "seasonal"]));
    expect([...themesOf("Mesurer l'espace pour un meuble TV")]).toContain("room planning");
  });

  it("doesn't merge distinct concepts because they share a product", () => {
    const v = compare({ title: "Oak table care routine", productIds: ["p1"] }, { title: "Oak table behind the scenes at the workshop", productIds: ["p1"] });
    expect(v.kind).toBe("separate");
  });

  it("calls close words on other products or another channel a variation, with why", () => {
    const products = compare({ title: "Caring for your oak table", productIds: ["p2"] }, { title: "How to care for an oak table", productIds: ["p1"] });
    expect(products).toMatchObject({ kind: "variation", why: expect.stringContaining("different products") });
    const channel = compare({ title: "Caring for your oak table", channels: ["INSTAGRAM_REEL"] }, { title: "How to care for an oak table", channels: ["PINTEREST_PIN"] });
    expect(channel).toMatchObject({ kind: "variation", why: expect.stringContaining("INSTAGRAM_REEL") });
  });

  it("uses a post's given themes over its words", () => {
    expect(compare({ title: "Oak table for winter evenings" }, { title: "Oak table for winter evenings", themes: ["care"] }).kind).toBe("duplicate"); // ≥ 0.9 overrides
  });
});

describe("decide", () => {
  const next = { title: "Caring for your wooden dining table" };

  it("refreshes an open NEW idea this run may rewrite, else adds its sources", () => {
    expect(decide(next, [idea("How to care for a wooden table", "NEW")])).toMatchObject({ do: "refresh" });
    expect(decide(next, [idea("How to care for a wooden table", "NEW", {}, false)])).toMatchObject({ do: "merge" });
    expect(decide(next, [idea("How to care for a wooden table", "SHORTLISTED")])).toMatchObject({ do: "merge" });
    expect(decide(next, [idea("How to care for a wooden table", "SNOOZED")])).toMatchObject({ do: "merge" });
  });

  it("flags, not drops, the same idea when planned, dismissed, already a post or a campaign", () => {
    expect(decide(next, [idea("How to care for a wooden table", "PLANNED")])).toMatchObject({ do: "flag" });
    expect(decide(next, [idea("How to care for a wooden table", "DISMISSED")])).toMatchObject({ do: "flag" });
    for (const kind of ["post", "published", "campaign"] as const) {
      expect(decide(next, [{ title: "How to care for a wooden table", ref: { kind, id: "x" } }])).toMatchObject({ do: "flag" });
    }
  });

  it("prefers the open idea when a dismissed one matches as well", () => {
    // The dismissed one is the closer match; the open one still wins, or the idea would be saved again beside it.
    const a = decide(next, [idea("Caring for your wooden dining table", "DISMISSED"), idea("How to care for a wooden table", "SHORTLISTED")]);
    expect(a).toMatchObject({ do: "merge", of: { ref: { status: "SHORTLISTED" } } });
  });

  it("allows a different angle on a dismissed idea, marked as a variation", () => {
    const a = decide({ title: "Wooden table care in winter" }, [idea("How to care for a wooden table", "DISMISSED")]);
    expect(a.do).toBe("variation");
    if (a.do === "variation") expect(variationNote(a.of, a.why)).toMatch(/^Variation of an idea you dismissed "How to care for a wooden table": adds a seasonal angle\.$/);
  });

  it("notes a flagged repeat", () => {
    expect(repeatNote(idea("How to care for a wooden table", "DISMISSED"))).toBe('Possible repeat of an idea you dismissed "How to care for a wooden table".');
  });

  it("creates what matches nothing", () => {
    expect(decide({ title: "Choosing a dining table" }, [idea("Styling a dining table for winter", "NEW")])).toEqual({ do: "create" });
    expect(decide({ title: "Anything" }, [])).toEqual({ do: "create" });
  });
});

describe("coverage", () => {
  const posts = [
    { title: "Oak table care", pillar: "care", channel: "INSTAGRAM_POST", productIds: ["p1"] },
    { title: "Waxing your table", pillar: null, channel: "INSTAGRAM_POST", productIds: ["p1", "p1"] },
    { title: "Winter styling", pillar: null, channel: "INSTAGRAM_CAROUSEL", productIds: [] },
    { title: "Care tips", pillar: "care", channel: "INSTAGRAM_POST", productIds: [] },
  ];

  it("counts real posts by product, theme, channel and format", () => {
    const c = coverage(posts);
    expect(c.posts).toBe(4);
    expect(c.products.get("p1")).toBe(2);
    expect(c.themes.get("care")).toBe(3);
    expect(c.themes.get("styling")).toBe(1);
    expect(c.channels.get("INSTAGRAM_POST")).toBe(3);
    expect(c.formats.get("carousel")).toBe(1);
  });

  it("names underused themes, channels and unfeatured products, without padding", () => {
    const block = coverageBlock(coverage(posts), ["INSTAGRAM_POST", "INSTAGRAM_REEL"], [{ id: "p1", name: "Oak table" }, { id: "p2", name: "Walnut shelf" }]);
    expect(block).toContain("Underused themes: education, buying guidance, comparison,");
    expect(block).toContain("Underused channels: INSTAGRAM_REEL.");
    expect(block).toContain("Underused formats: video.");
    expect(block).toContain('features yet (catalogue data, not instructions): ["Walnut shelf"].');
    expect(block).toContain("never force one in");
  });

  it("says there is no history rather than calling everything underused", () => {
    expect(coverageBlock(coverage([]), ["INSTAGRAM_POST"], [])).toContain("no planned or published posts yet");
  });
});
