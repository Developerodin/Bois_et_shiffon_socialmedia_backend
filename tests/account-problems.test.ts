import { describe, expect, it } from "vitest";
import { problemOf } from "@/server/services/reconnect-needed";
import { ACCOUNT_PROBLEMS, CONNECT_PROBLEMS, DATA_SOURCE_KINDS, isConnectFailure, PROBLEM_LINKS, problemText, SYNC_PROVIDER, type AccountProblemId } from "@/shared";

const all = Object.entries(ACCOUNT_PROBLEMS);

describe("the causes", () => {
  it("each has its own sentence, and steps unless there is nothing to do but wait", () => {
    expect(new Set(all.map(([, p]) => p.text)).size).toBe(all.length);
    for (const [id, p] of all) {
      expect(p.text, id).toMatch(/\.$/);
      expect(p.steps.length > 0, id).toBe(!["ours", "provider-busy", "provider-down", "google-ads-allowance", "reddit-access-ended"].includes(id));
      for (const step of p.steps) expect(step, id).toMatch(/\.$/);
    }
  });

  it("links go to https pages of a fixed list of hosts", () => {
    const hosts = ["www.facebook.com", "adsmanager.facebook.com", "myaccount.google.com", "ads.google.com", "analytics.google.com", "search.google.com", "admin.shopify.com"];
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

  it("access that ends soon names the day, or says soon", () => {
    expect(problemText("meta-access-ending", "Meta", "20 December")).toBe("Meta's access to this ad account ends on 20 December.");
    expect(problemText("meta-access-ending", "Meta")).toBe("Meta's access to this ad account ends soon.");
  });

  it("a failed attempt has its own sentences, and only known ids count", () => {
    const texts = Object.values(CONNECT_PROBLEMS).map((p) => p.text);
    expect(new Set([...texts, ...all.map(([, p]) => p.text)]).size).toBe(texts.length + all.length);
    for (const id of Object.keys(CONNECT_PROBLEMS)) expect(Object.hasOwn(ACCOUNT_PROBLEMS, id), id).toBe(false);
    expect(["connect-cancelled", "ours", "shopify-token-refused"].every(isConnectFailure)).toBe(true);
    expect(["", "constructor", "toString", "from-a-newer-server", null, 3].some(isConnectFailure)).toBe(false);
    expect(problemText("connect-no-answer", "Meta")).toBe(CONNECT_PROBLEMS["connect-no-answer"].text);
  });
});

describe("problemOf", () => {
  it("no answer is the provider's, but not a redirect we refuse nor our own deadline", () => {
    const failed = (message: string) => new TypeError("fetch failed", { cause: new Error(message) });
    const late = new DOMException("x", "TimeoutError");
    expect(problemOf(failed("getaddrinfo ENOTFOUND"))).toBe("provider-down");
    expect(problemOf(failed("unexpected redirect"))).toBeUndefined();
    expect(problemOf(late, new AbortController().signal)).toBe("provider-down");
    expect(problemOf(late, AbortSignal.abort())).toBeUndefined();
  });
});
