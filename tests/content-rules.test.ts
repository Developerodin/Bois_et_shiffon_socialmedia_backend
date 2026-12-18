import { describe, expect, it } from "vitest";
import { nextSlot, takenKey } from "@/server/content/calendar";
import { checkDraft, overallOf, type DraftBody } from "@/server/content/rules";
import { publishRequirements } from "@/server/services/publishing";
import { CHANNEL_SPEC } from "@/shared";

const good: DraftBody = {
  hook: "3 erreurs qui abîment une table en chêne",
  caption: "3 erreurs qui abîment une table en chêne massif (et comment les éviter).\n\nL'eau chaude, le dessous-de-plat oublié, le mauvais chiffon.\n\nEnregistrez ce post pour votre prochain entretien.",
  hashtags: ["#boismassif", "#tablechene"],
  altText: "Table en chêne massif, plateau huilé, lumière du matin",
};

describe("content rules", () => {
  it("a clean Instagram post passes", () => {
    const r = checkDraft("INSTAGRAM_POST", good);
    expect(r).toEqual([]);
    expect(overallOf(r)).toBe("PASS");
  });

  it("blocks over-limit hashtags, empty captions, thin carousels and missing pin titles", () => {
    expect(overallOf(checkDraft("INSTAGRAM_POST", { ...good, hashtags: Array.from({ length: 8 }, (_, i) => `#t${i}`) }))).toBe("BLOCKER");
    const linkedinTags = checkDraft("LINKEDIN_POST", { ...good, hashtags: Array.from({ length: 8 }, (_, i) => `#t${i}`) }).find((x) => x.check === "Hashtags");
    expect(linkedinTags?.status).toBe("warn");
    expect(linkedinTags?.note).not.toContain("Instagram");
    expect(overallOf(checkDraft("FACEBOOK_POST", { ...good, caption: "" }))).toBe("BLOCKER");
    // Slides are creative notes, never posted: advice only (owner's decision 2026-12-03).
    expect(checkDraft("INSTAGRAM_CAROUSEL", { ...good, slides: ["a"] }).find((x) => x.check === "Carousel")?.status).toBe("warn");
    expect(checkDraft("PINTEREST_PIN", good).map((x) => x.check)).toContain("Pin title");
    const pin = { ...good, pinTitle: "Oak table", caption: `${"Oak, oiled by hand. ".repeat(30)}Save it.` };
    expect(checkDraft("PINTEREST_PIN", pin).find((x) => x.check === "Pin description")?.status).toBe("blocker");
    expect(checkDraft("PINTEREST_PIN", { ...pin, caption: "Oak, oiled by hand. Save it." }).map((x) => x.check)).not.toContain("Pin description");
  });

  it("counts the hashtags typed into an Instagram caption with the list's, each once", () => {
    const tags = (caption: string, hashtags: string[], channel: Parameters<typeof checkDraft>[0] = "INSTAGRAM_POST") => checkDraft(channel, { ...good, caption: `${good.caption} ${caption}`, hashtags }).find((x) => x.check === "Hashtags");
    expect(tags("#a #b #c", ["#c", "#d", "#e"])).toBeUndefined();
    expect(tags("#a #b #c", ["#d", "#e", "#f"])).toMatchObject({ status: "blocker", note: "6 hashtags with the caption's; Instagram takes 5 at most." });
    expect(tags("#a #b #c", ["#d", "#e", "#f"], "FACEBOOK_POST")).toBeUndefined();
  });

  it("X caption over 280 is a note, over 5,000 a blocker", () => {
    const caption = `${"Un chêne massif, huilé à la main. ".repeat(9)}Enregistrez ce post.`;
    expect(caption.length).toBeGreaterThan(280);
    const x = (n: number) => checkDraft("X_POST", { ...good, caption: `${"a".repeat(n - 5)} save`, hashtags: [] }).find((r) => r.check === "X length");
    expect(x(280)).toBeUndefined();
    expect(x(281)).toMatchObject({ status: "warn", note: "281 characters with the hashtags. Over 280 characters needs X Premium." });
    expect(x(5000)?.status).toBe("warn");
    expect(x(5001)).toMatchObject({ status: "blocker", note: "5001 characters with the hashtags; the limit is 5000." });
    expect(checkDraft("X_POST", { ...good, caption }).find((r) => r.check === "X length")?.status).toBe("warn");
    expect(checkDraft("X_POST", good).find((x) => x.check === "X length")).toBeUndefined();
    expect(checkDraft("LINKEDIN_POST", { ...good, caption: `${"a".repeat(3001)} save` }).find((x) => x.check === "LinkedIn length")?.status).toBe("blocker");
    expect(checkDraft("LINKEDIN_POST", { ...good, caption: `${"a".repeat(2500)} save` }).map((x) => x.check)).not.toContain("Caption length");
  });

  it("counts the posted text against CHANNEL_SPEC: Facebook only advises, Pinterest never cuts, hashtags count", () => {
    const text = (n: number) => `${"a".repeat(n - 5)} save`;
    // Facebook: no block at any length; advice past 2,200, stronger past 5,000 (the AI line and hashtags counted).
    expect(checkDraft("FACEBOOK_POST", { ...good, caption: text(2200), hashtags: [] }).find((x) => x.check === "Length")).toBeUndefined();
    const fb = checkDraft("FACEBOOK_POST", { ...good, caption: text(3000), hashtags: [] });
    expect(fb.find((x) => x.check === "Length")).toMatchObject({ status: "warn", note: expect.stringContaining("long for this channel") });
    expect(fb.find((x) => x.check === "Caption length")).toBeUndefined();
    expect(checkDraft("FACEBOOK_POST", { ...good, caption: text(4999), hashtags: ["#oak"] }).find((x) => x.check === "Length")?.note).toContain("very long");
    expect(overallOf(checkDraft("FACEBOOK_POST", { ...good, caption: text(5000), hashtags: [] }))).not.toBe("BLOCKER");
    // Instagram's 2,200 counts the hashtags too, as it is posted.
    expect(checkDraft("INSTAGRAM_POST", { ...good, caption: text(2195), hashtags: ["#oak"] }).find((x) => x.check === "Caption length")?.status).toBe("blocker");
    expect(checkDraft("INSTAGRAM_POST", { ...good, caption: text(2194), hashtags: ["#oak"] }).find((x) => x.check === "Caption length")).toBeUndefined();
    // A pin's description is the posted text; its title and alt text are refused past Pinterest's caps, not cut.
    const pin = { ...good, pinTitle: "Oak table", hashtags: ["#oak"] };
    expect(checkDraft("PINTEREST_PIN", { ...pin, caption: text(495) }).find((x) => x.check === "Pin description")?.status).toBe("blocker");
    expect(checkDraft("PINTEREST_PIN", { ...pin, caption: text(494) }).find((x) => x.check === "Pin description")).toBeUndefined();
    expect(checkDraft("PINTEREST_PIN", { ...pin, caption: "Oak. Save it.", pinTitle: "t".repeat(101) }).find((x) => x.check === "Pin title")?.status).toBe("blocker");
    expect(checkDraft("PINTEREST_PIN", { ...pin, caption: "Oak. Save it.", altText: "a".repeat(501) }).find((x) => x.check === "Alt text")?.status).toBe("blocker");
  });

  it("asks for alt text only where it is sent with a picture", () => {
    const bare = { ...good, altText: "" };
    for (const ch of ["INSTAGRAM_POST", "INSTAGRAM_CAROUSEL", "PINTEREST_PIN"] as const) expect(checkDraft(ch, bare).map((x) => x.check), ch).toContain("Alt text");
    for (const ch of ["FACEBOOK_POST", "LINKEDIN_POST", "X_POST", "INSTAGRAM_REEL"] as const) expect(checkDraft(ch, { ...bare, photoKeys: ["k.jpg"] } as DraftBody).map((x) => x.check), ch).not.toContain("Alt text");
    expect(checkDraft("THREADS_POST", bare).map((x) => x.check)).not.toContain("Alt text");
    expect(checkDraft("THREADS_POST", { ...bare, photoKeys: ["k.jpg"] } as DraftBody).map((x) => x.check)).toContain("Alt text");
  });

  it("warns, for a person, when a carousel has fewer pictures than scheduling takes", () => {
    const keys = (n: number) => ({ ...good, photoKeys: Array.from({ length: n }, (_, i) => `k${i}.jpg`) }) as DraftBody;
    const pictures = (ch: "INSTAGRAM_CAROUSEL" | "INSTAGRAM_POST" | "PINTEREST_PIN", n: number) => checkDraft(ch, keys(n)).filter((x) => x.check === "Pictures");
    expect(pictures("INSTAGRAM_CAROUSEL", 0)).toEqual([{ check: "Pictures", status: "warn", note: "A carousel needs at least 2 images; it has 0. Add them in the drawer before scheduling.", person: true }]);
    expect(pictures("INSTAGRAM_CAROUSEL", 1)).toEqual([{ check: "Pictures", status: "warn", note: "A carousel needs at least 2 images; it has 1. Add them in the drawer before scheduling.", person: true }]);
    expect(pictures("INSTAGRAM_CAROUSEL", 2)).toEqual([]);
    for (const ch of ["INSTAGRAM_POST", "PINTEREST_PIN"] as const) for (const n of [0, 1]) expect(pictures(ch, n), `${ch} ${n}`).toEqual([]);
    // The minimum is scheduling's: they can't drift apart.
    expect(CHANNEL_SPEC.INSTAGRAM_CAROUSEL.media.min).toBe(publishRequirements("INSTAGRAM_CAROUSEL").minImages);
  });

  it("a reel's script is a note, except a Studio reel's, which is its voice-over", () => {
    expect(checkDraft("INSTAGRAM_REEL", { ...good, script: [] }, undefined, { studio: false }).find((x) => x.check === "Reel script")?.status).toBe("warn");
    expect(checkDraft("INSTAGRAM_REEL", { ...good, script: [] }, undefined, { studio: true }).find((x) => x.check === "Reel script")?.status).toBe("blocker");
    // Its video is there already: nobody has to film it.
    expect(checkDraft("INSTAGRAM_REEL", { ...good, script: [], videoKey: "w/b/clip.mp4" }, undefined, { studio: false }).find((x) => x.check === "Reel script")).toBeUndefined();
    expect(checkDraft("INSTAGRAM_REEL", { ...good, script: [], videoKey: "w/b/r.mp4" }, undefined, { studio: true }).find((x) => x.check === "Reel script")?.status).toBe("blocker");
  });

  it("flags French AI filler and missing asks", () => {
    const r = checkDraft("INSTAGRAM_POST", { ...good, caption: "Dans un monde où tout va vite, laissez-vous séduire par une élégance intemporelle." });
    expect(r.find((x) => x.check === "Sounds AI-written")?.status).toBe("blocker");
    expect(r.find((x) => x.check === "Call to action")?.status).toBe("warn");
  });
});

describe("calendar slots", () => {
  it("uses the channel's weekdays and never double-books a channel-day", () => {
    const taken = new Set<string>();
    const monday = new Date("2026-10-26T12:00:00Z"); // a Monday
    const a = nextSlot("INSTAGRAM_REEL", monday, taken)!;
    const b = nextSlot("INSTAGRAM_REEL", monday, taken)!;
    expect(a.getUTCDay()).toBe(1);
    expect(b.getUTCDay()).toBe(4);
    expect(taken.has(takenKey("INSTAGRAM_REEL", a))).toBe(true);
    expect(nextSlot("INSTAGRAM_CAROUSEL", monday, new Set(), 1)).toBeNull(); // Wednesday is beyond a 1-day horizon
  });
});
