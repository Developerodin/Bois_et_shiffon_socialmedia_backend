import { describe, expect, it } from "vitest";
import { parseIdeasQuery } from "@/server/content/opportunity-list";
import { IDEA_HISTORY_KINDS, IDEA_SIGNAL_FILTERS, IDEA_SORTS } from "@/shared";

const q = (s: string) => parseIdeasQuery(new URLSearchParams(s));
const cursor = (c: object) => Buffer.from(JSON.stringify(c)).toString("base64url");
const AT = "2026-12-08T10:00:00.000Z";

describe("sort=fit (Best first) and its cursor", () => {
  it("appends fit to the sorts, so old cursors still parse", () => {
    expect(IDEA_SORTS).toEqual(["best", "recent", "overlooked", "fit"]);
    expect(IDEA_SIGNAL_FILTERS).toEqual(["product_fit"]);
    expect(IDEA_HISTORY_KINDS).toEqual(["expired"]);
  });

  it("reads sort=fit and a fit cursor with its tier; a cursor without a tier is tier 0", () => {
    const first = q("status=review&sort=fit");
    expect(typeof first === "object" && first.sort).toBe("fit");
    const next = q(`status=review&sort=fit&cursor=${cursor({ o: "fit", t: 3, s: 40, at: AT, id: "i1" })}`);
    expect(typeof next === "object" && next.cursor).toMatchObject({ o: "fit", t: 3, s: 40 });
    const noTier = q(`status=review&sort=fit&cursor=${cursor({ o: "fit", s: 40, at: AT, id: "i1" })}`);
    expect(typeof noTier === "object" && (noTier.cursor?.t ?? 0)).toBe(0);
  });

  it("refuses a tier out of range, a tier on another sort, a fit cursor without a score, and a cursor from another sort", () => {
    expect(q(`status=review&sort=fit&cursor=${cursor({ o: "fit", t: 6, s: 40, at: AT, id: "i1" })}`)).toBe("cursor: invalid");
    expect(q(`status=review&sort=fit&cursor=${cursor({ o: "fit", t: -1, s: 40, at: AT, id: "i1" })}`)).toBe("cursor: invalid");
    expect(q(`status=review&cursor=${cursor({ o: "best", t: 1, s: 40, at: AT, id: "i1" })}`)).toBe("cursor: invalid");
    expect(q(`status=review&sort=fit&cursor=${cursor({ o: "fit", t: 1, at: AT, id: "i1" })}`)).toBe("cursor: invalid");
    expect(q(`status=review&sort=best&cursor=${cursor({ o: "fit", t: 0, s: 40, at: AT, id: "i1" })}`)).toMatch(/^cursor: from sort=fit/);
    expect(q(`status=review&sort=fit&cursor=${cursor({ s: 40, at: AT, id: "i1" })}`)).toMatch(/^cursor: from sort=best/); // a cursor from before sorts is best's
  });
});

describe("signal= and kind=", () => {
  it("reads signal=product_fit and refuses another value", () => {
    const ok = q("status=review&signal=product_fit");
    expect(typeof ok === "object" && ok.narrow.signal).toBe("product_fit");
    expect(q("status=review&signal=evergreen")).toBe("signal: product_fit");
  });

  it("reads kind=expired on History only", () => {
    const ok = q("status=history&kind=expired");
    expect(typeof ok === "object" && ok.narrow.kind).toBe("expired");
    expect(q("status=review&kind=expired")).toBe("kind: only with status=history");
    expect(q("status=history&kind=dismissed")).toBe("kind: expired");
  });
});
