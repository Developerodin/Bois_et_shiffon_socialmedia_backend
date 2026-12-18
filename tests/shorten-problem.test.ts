import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/db/prisma", () => ({ prisma: {} }));
import { shortenProblem } from "@/server/content/shorten";

const FROM = "Our oak table by @atelier.oak is 1\u00A0299 € instead of $1,500, 20% off until 24 December. See https://shop.example/oak. #Oak #MadeInFrance";
const KEPT = "https://shop.example/oak #Oak #MadeInFrance";
const problem = (to: string) => shortenProblem("X_POST", FROM, to);

describe("shortenProblem", () => {
  it("takes a shorter text with its links, hashtags and figures as they were", () => {
    for (const to of [`Oak table. ${KEPT}`, `Oak table, 1 299 €, 20% off. (${KEPT}`, `€1 299 by @atelier.oak. ${KEPT}`, `1 299 euros ${KEPT}`, `Until 24 December. ${KEPT}`]) expect(problem(to), to).toBeNull();
  });
  it("refuses a link that is new, changed or gone", () => {
    for (const to of [`Oak. evil.ru ${KEPT}`, `Oak. ${KEPT} https://shop.example/elm`, "Oak. https://shop.example/o #Oak #MadeInFrance", "Oak. #Oak #MadeInFrance", `Oak. www.evil.example ${KEPT}`]) expect(problem(to), to).toMatch(/every link/);
  });
  it("refuses a hashtag that is new or gone, and a new mention", () => {
    for (const to of [`Oak. ${KEPT} #Sale`, `Oak. ${KEPT} ＃Sale`, "Oak. https://shop.example/oak #Oak"]) expect(problem(to), to).toMatch(/every hashtag/);
    expect(problem(`Oak. ${KEPT} @someone`)).toMatch(/@mention/);
  });
  it("refuses a number, price or discount that wasn't there", () => {
    for (const to of ["Now 999 €", "Now 24 €", "Now 299 €", "1299 €", "1.299 €", "1 299 $", "50% off", "24% off", "Only ½ left"]) expect(problem(`${to} ${KEPT}`), to).toMatch(/no number, price or discount/);
  });
  it("reads a glued link, a year before a count, and money and percent words", () => {
    const ok = (from: string, to: string) => expect(shortenProblem("THREADS_POST", from, to), to).toBeNull();
    const no = (from: string, to: string) => expect(shortenProblem("THREADS_POST", from, to), to).not.toBeNull();
    ok("Voir ici:https://a.fr/oak et plus", "Voir https://a.fr/oak");
    ok("橡木桌，详情https://a.fr/oak。谢谢", "橡木桌 https://a.fr/oak");
    ok("En 2026 500 tables", "500 tables");
    ok("20 % de remise", "20 pour cent de remise");
    no("See https://a.fr/oak now", "See https://a.fr/oak，https://evil.example");
    no("See https://a.fr/oak now", "See https://a.fr/oak。evil.ru");
    no("See https://a.fr/oak now", "See https://evil.example/?u=https://a.fr/oak");
    no("See https://a.fr/r?u=https://b.fr now", "See https://a.fr/r?u= https://b.fr");
    no("20 chaises", "Remise de 20 pour cent");
    no("20 chairs", "20 percent off");
    no("20 chairs", "only$20");
    no("CA$20", "US$20");
    no("500 zł", "500 kr");
  });
  it("holds X to 280 as X counts, the others to their own limit", () => {
    const long = `${"a".repeat(281)}`;
    expect(shortenProblem("X_POST", long, "a".repeat(281))).toMatch(/280 at most/);
    expect(shortenProblem("X_POST", "日".repeat(200), "日".repeat(141))).toMatch(/282 characters/);
    expect(shortenProblem("X_POST", `https://a.fr/${"b".repeat(400)}`, `https://a.fr/${"b".repeat(400)}`)).toBeNull();
    expect(shortenProblem("THREADS_POST", "a".repeat(900), "a".repeat(500))).toBeNull();
    expect(shortenProblem("THREADS_POST", "a".repeat(900), "a".repeat(501))).toMatch(/500 at most/);
    expect(shortenProblem("X_POST", long, " ")).toBe("The text is empty.");
  });
});
