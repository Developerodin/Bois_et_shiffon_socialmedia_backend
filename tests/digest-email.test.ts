import { describe, expect, it, vi } from "vitest";

vi.mock("@/server/db/prisma", () => ({ prisma: {} }));
vi.mock("@/server/auth/tokens", async (orig) => ({ ...(await orig<object>()), appUrl: (p: string) => `https://app.test${p}` }));
vi.mock("@/server/digest/unsubscribe", () => ({ unsubscribeUrl: vi.fn() }));
vi.mock("@/server/digest/build", () => ({ readableDigest: vi.fn(), readerAccess: vi.fn() }));

import { adAlertText } from "@/server/ads/alerts";
import { digestText } from "@/server/digest/email";
import type { DigestBody, DigestSection } from "@/shared";

const body = (ads: DigestSection): DigestBody => ({ brands: [{ brandId: "b", brandName: "B", week: { from: "2026-11-16", to: "2026-11-22" }, sections: [ads] }] });
const data = [{ currency: "EUR", spend: "120.00", purchases: 4, purchaseValue: "300.00", roas: 2.5 }];

describe("digest email: ads alerts", () => {
  it("adds one line per alert under the ads line, and counts the rest", () => {
    // The text as the digest stores it: adAlertText's, so a campaign name with a line break stays on one line.
    const text = adAlertText({ kind: "NO_PURCHASES", accountId: "act_1", campaignName: "Spring\nSubject: forged", currency: "EUR", values: { day: "2026-11-21", spend: "46.10" } });
    const out = digestText(body({ kind: "ads", key: "ads.read", data, alerts: [{ kind: "NO_PURCHASES", text, firstDay: "2026-11-21", lastDay: "2026-11-21" }], moreAlerts: 2 }), "https://u");
    const lines = out.split("\n");
    const at = lines.indexOf("Ads: 120.00 EUR spent, 4 purchases");
    expect(lines.slice(at, at + 3)).toEqual([
      "Ads: 120.00 EUR spent, 4 purchases",
      '  - alert: Campaign "Spring Subject: forged" spent 46.10 EUR with no purchases for 3 days to 2026-11-21 (purchases can still grow a little)',
      "  - 2 more alerts in the app",
    ]);
    expect(lines.some((l) => l.startsWith("Subject:"))).toBe(false);
  });

  it("a stored body from before alerts renders as before", () => {
    expect(digestText(body({ kind: "ads", key: "ads.read", data }), "https://u")).toContain("B (2026-11-16 to 2026-11-22)\nAds: 120.00 EUR spent, 4 purchases\n\n");
    expect(digestText(body({ kind: "ads", key: "ads.read", data: null }), "https://u")).toContain("Ads: no data yet\n\n");
  });

  it("with a Google Ads account: two named blocks, never added together", () => {
    const google = [{ currency: "EUR", spend: "30.00", purchases: 2.5, purchaseValue: "90.00", roas: 3 }];
    expect(digestText(body({ kind: "ads", key: "ads.read", data, google }), "https://u")).toContain("Meta Ads: 120.00 EUR spent, 4 purchases\nGoogle Ads: 30.00 EUR spent, 2.5 purchases\n\n");
    expect(digestText(body({ kind: "ads", key: "ads.read", data, google: null }), "https://u")).toContain("Google Ads: no data yet");
    // A platform synced only part of the week says through which day (owner N5).
    expect(digestText(body({ kind: "ads", key: "ads.read", data, google, through: { GOOGLE: "2026-11-20" } }), "https://u")).toContain("Meta Ads: 120.00 EUR spent, 4 purchases\nGoogle Ads (through 20 Nov): 30.00 EUR spent");
    const googleOnly = digestText(body({ kind: "ads", key: "ads.read", data: null, google, hasMeta: false }), "https://u");
    expect(googleOnly).toContain("B (2026-11-16 to 2026-11-22)\nGoogle Ads: 30.00 EUR spent");
    expect(googleOnly).not.toContain("Meta Ads");
  });

  it("shows the week before as 'was' where it is covered, and one line saying why where it isn't (owner 2026-12-08)", () => {
    const google = [{ currency: "EUR", spend: "30.00", purchases: 2, purchaseValue: "90.00", roas: 3 }];
    const text = digestText(body({ kind: "ads", key: "ads.read", data, google, was: { META: [{ currency: "EUR", spend: "100.00", purchases: 3, purchaseValue: "250.00", roas: 2.5 }], GOOGLE: null } }), "https://u");
    expect(text).toContain("Meta Ads: 120.00 EUR spent, 4 purchases (was 100.00 EUR spent, 3 purchases)\nGoogle Ads: 30.00 EUR spent, 2 purchases\n  - no comparison: the week before is before the synced ad history");
    // Synced for part of the week only: compared with as many days, not a week.
    const part = digestText(body({ kind: "ads", key: "ads.read", data, google, through: { META: "2026-11-20", GOOGLE: "2026-11-20" }, previousDays: { META: 5, GOOGLE: 5 }, was: { META: [{ currency: "EUR", spend: "100.00", purchases: 3, purchaseValue: "250.00", roas: 2.5 }], GOOGLE: null } }), "https://u");
    expect(part).toContain("(was 100.00 EUR spent, 3 purchases in the 5 days before)");
    expect(part).toContain("no comparison: the 5 days before are before the synced ad history");
    const m = (clicks: number) => ({ clicks, impressions: 1000, ctr: 0.05, position: 3 });
    const range = { from: "2026-11-14", to: "2026-11-20" };
    expect(digestText(body({ kind: "seo", key: "analytics.read", data: { range, totals: m(50), previous: m(40), previousCovered: true } }), "https://u")).toContain("50 clicks, 1,000 impressions, CTR 5.0% (was 40 clicks, 1,000 impressions, CTR 5.0%)");
    const uncovered = digestText(body({ kind: "seo", key: "analytics.read", data: { range, totals: m(50), previousCovered: false, dataFrom: "2026-11-01" } }), "https://u");
    expect(uncovered).toContain("  - no comparison: Search Console data starts 2026-11-01");
    expect(uncovered).not.toContain("(was");
    // A digest stored before the coverage flag: no "was" (its week before may predate the data), no line.
    const old = digestText(body({ kind: "seo", key: "analytics.read", data: { range, totals: m(50), previous: m(40) } }), "https://u");
    expect(old).not.toContain("(was");
    expect(old).not.toContain("no comparison");
  });

  it("a platform whose sync stopped before the week: no data yet with its day, never 'no spend' (review D1)", () => {
    const text = digestText(body({ kind: "ads", key: "ads.read", data: null, google: [], through: { META: "2026-11-10" } }), "https://u");
    expect(text).toContain("Meta Ads: no data for this week yet (synced through 10 Nov)\nGoogle Ads: no spend");
  });
});

describe("digest email: declining pages", () => {
  const seo = (declines?: { count: number; pages: string[] }): DigestSection => ({ kind: "seo", key: "analytics.read", data: null, ...(declines && { declines }) });
  it("adds one line with the count and the cleaned paths", () => {
    expect(digestText(body(seo({ count: 4, pages: ["/a", "/b"] })), "https://u")).toContain("Search: no data yet\n  - losing search traffic: 4 (/a, /b)\n");
  });
  it("a stored body from before declines renders as before", () => {
    expect(digestText(body(seo()), "https://u")).toContain("Search: no data yet\n\n");
  });
});
