import { describe, expect, it } from "vitest";
import { ACCOUNT_PROBLEMS, DATA_SOURCE_KINDS, PROBLEM_LINKS, problemText, SYNC_PROVIDER, type AccountProblemId } from "@/shared";

const all = Object.entries(ACCOUNT_PROBLEMS);

describe("the causes", () => {
  it("each has its own sentence, and steps unless there is nothing to do but wait", () => {
    expect(new Set(all.map(([, p]) => p.text)).size).toBe(all.length);
    for (const [id, p] of all) {
      expect(p.text, id).toMatch(/\.$/);
      expect(p.steps.length > 0, id).toBe(!["ours", "provider-busy", "provider-down", "google-ads-allowance"].includes(id));
      for (const step of p.steps) expect(step, id).toMatch(/\.$/);
    }
  });

  it("links go to https pages of a fixed list of hosts", () => {
    const hosts = ["www.facebook.com", "adsmanager.facebook.com", "myaccount.google.com", "ads.google.com", "search.google.com", "admin.shopify.com"];
    for (const { url } of Object.values(PROBLEM_LINKS)) {
      expect(new URL(url).protocol).toBe("https:");
      expect(hosts).toContain(new URL(url).hostname);
    }
  });

  it("busy and down name the provider, for every kind of source; an id this version doesn't know has no sentence", () => {
    expect(problemText("provider-busy", "Meta")).toBe("Meta asked us to slow down. The next sync carries on from here.");
    expect(problemText("provider-down", "Your store")).toBe("Your store didn't answer. We try again by ourselves.");
    for (const kind of DATA_SOURCE_KINDS) for (const [id] of all) expect(problemText(id as AccountProblemId, SYNC_PROVIDER[kind])).not.toMatch(/[{}]|undefined/);
    expect(problemText("from-a-newer-server" as AccountProblemId, "Meta")).toBeUndefined();
  });
});
