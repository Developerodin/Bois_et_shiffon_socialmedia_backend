import { describe, expect, it } from "vitest";
import { cleanMessage, cleanText, cleanTitle } from "@/server/text";

describe("cleanText", () => {
  it("keeps a long URL whole when the limit allows it", () => {
    const url = "https://x.com/" + "a".repeat(1_500 - 14);
    expect(url).toHaveLength(1_500);
    expect(cleanText(url, 2_000)).toBe(url);
  });

  it("strips bidi, zero-width and control characters and cuts at the limit", () => {
    expect(cleanText("a\u202eb\u200bc\nd\u2066e", 100)).toBe("a b c d e");
    expect(cleanText("abcdef", 3)).toBe("abc");
  });

  it("matches cleanTitle at 100 characters", () => {
    const t = "x".repeat(150);
    expect(cleanText(t, 100)).toBe(cleanTitle(t));
  });
});

describe("cleanMessage", () => {
  it("keeps line breaks, as \n, and the two joiners that Persian, Hindi and joined emoji need", () => {
    expect(cleanMessage("one\r\ntwo\rthree\n\nfour")).toBe("one\ntwo\nthree\n\nfour");
    for (const t of ["می\u200cخواهم", "क्\u200dष", "👩\u200d💻"]) expect(cleanMessage(t)).toBe(t);
  });

  it("strips what cleanText strips, half an emoji too, and trims", () => {
    expect(cleanMessage("  a\u0000b\u202ec\u200bd\te\ufeff \n")).toBe("a b c d e");
    expect(cleanMessage("a\ud83db")).toBe("a\ufffdb");
  });

  it("is empty when nothing can be seen", () => {
    expect(cleanMessage(" \n\u200b\u200d\u200c\t ")).toBe("");
  });
});
