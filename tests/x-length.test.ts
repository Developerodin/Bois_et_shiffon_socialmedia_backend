import { describe, expect, it } from "vitest";
import { captionMaxFor, CHANNEL_SPEC, counterMaxFor, postedLength, premiumNote, writtenPostProblem } from "@/shared";
import { checkDraft } from "@/server/content/rules";

const x = (t: string) => postedLength("X_POST", t);

describe("postedLength", () => {
  it("counts an X post as X does: links 23, emoji and wide letters 2, the rest 1", () => {
    expect(x("Une table en chêne, « faite main »…")).toBe(36); // the ellipsis counts 2
    expect(x("e\u0301")).toBe(1); // a letter and its accent as two characters is one letter
    expect(x(`Voir https://example.com/${"a".repeat(100)}.`)).toBe(5 + 23 + 1);
    expect(x("http://a.fr")).toBe(23);
    expect(x("Voir boisetchiffons.fr/table")).toBe(5 + 23);
    expect(x("écrire à a@example.com")).toBe(22); // an e-mail address is no link
    expect(x("fin.Nouveau")).toBe(11);
    expect(x("🪑")).toBe(2);
    expect(x("👩🏽‍🚒❤️🇫🇷")).toBe(6);
    expect(x("日本")).toBe(4);
  });
  it("takes an emoji as 2 however it is written, and a link only as far as X does", () => {
    const signs = { keycap: "1\u{FE0F}\u{20E3}", info: "\u{2139}\u{FE0F}", copyright: "\u{A9}\u{FE0F}", england: "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}" };
    for (const [name, sign] of Object.entries(signs)) expect(x(sign), name).toBe(2);
    expect(x("5 chaises, 12 %")).toBe(15);
    expect(x("https://a.fr/" + "\u{65E5}".repeat(50))).toBe(123);
    expect(x("https://a.fr,https://b.fr")).toBe(47);
    expect(x("https://a.fr/x,https://b.fr/y")).toBe(47);
    expect(x("https://a.fr/x\u{2026}")).toBe(25);
    expect(x("https://a.fr/x\u{1FA91}")).toBe(25);
    expect(x(`/https://example.com/${"a".repeat(60)}`)).toBe(24);
    expect(x("http://localhost/abc")).toBe(20);
    expect(x("(https://a.fr/x?y=1&z=2)")).toBe(25);
    expect(x("https://\u{E9}t\u{E9}.fr/caf\u{E9}")).toBe(23);
  });
  it("counts plain characters on every other channel", () => {
    expect(postedLength("THREADS_POST", "https://example.com/abc 🪑")).toBe("https://example.com/abc 🪑".length);
  });
  it("decides New post and the Quality check", () => {
    const long = `${"a".repeat(250)} https://example.com/${"b".repeat(60)}`;
    expect(writtenPostProblem("X_POST", { text: long, photos: 0 })).toBeNull();
    expect(writtenPostProblem("X_POST", { text: "日".repeat(141), photos: 0 })).toBeNull();
    expect(writtenPostProblem("X_POST", { text: "日".repeat(2501), photos: 0 })).toMatch(/5000/);
    const over = (caption: string) => checkDraft("X_POST", { hook: "", caption, hashtags: [] } as never).some((c) => c.check === "X length");
    expect(over(long)).toBe(false);
    expect(over("日".repeat(141))).toBe(true);
  });
  it("notes X Premium from 281 to 5,000 and counts against 280 until then; no other channel has the note", () => {
    const note = "Over 280 characters needs X Premium.";
    expect([280, 281, 5000, 5001].map((n) => [premiumNote("X_POST", n), counterMaxFor("X_POST", n)])).toEqual([[null, 280], [note, 280], [note, 280], [null, 5000]]);
    for (const c of Object.keys(CHANNEL_SPEC).filter((k) => k !== "X_POST")) for (const n of [281, 5001]) expect([premiumNote(c, n), counterMaxFor(c, n)], c).toEqual([null, captionMaxFor(c)]);
  });
});
