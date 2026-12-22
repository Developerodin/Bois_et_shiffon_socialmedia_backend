import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { googleFetch, RETRY_WAITS_MS, type GoogleAccess, type GoogleFetchRules } from "@/server/data/google-call";
import type { StopReason } from "@/server/data/ad-window";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";

/** A caller's own stop and classify, unlike Google Ads': 404 is "permission", 418 asks again. */
class Stop extends Error {
  constructor(readonly reason: StopReason, readonly code: string | null, readonly problem?: string) {
    super(`stop ${reason}`);
  }
}
const rules: GoogleFetchRules<Stop> = {
  log: "[test-google]",
  classify: (status) => {
    if (status >= 200 && status < 300) return null;
    if (status === 401) return "auth";
    if (status === 0 || status === 418) return "retry";
    if (status === 404) return new Stop("permission", "not_found");
    return new Stop("failed", `http_${status}`);
  },
  stop: (reason, code, problem) => new Stop(reason, code, problem),
};

type Seen = { url: string; method: string; redirect?: RequestRedirect; auth: string | null; type: string | null; body?: string };
let seen: Seen[];
function seq(...replies: (number | Error)[]) {
  seen = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const h = new Headers(init.headers);
    seen.push({ url, method: init.method!, redirect: init.redirect, auth: h.get("authorization"), type: h.get("content-type"), body: init.body as string | undefined });
    const r = replies.shift() ?? 500;
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify({ ok: r }), { status: r });
  }));
}
const access = (): GoogleAccess & { renew: ReturnType<typeof vi.fn> } => ({ current: vi.fn(async () => "t1"), renew: vi.fn(async () => "t2") });
const URL_ = "https://example.googleapis.com/v1/thing";
const call = (a: GoogleAccess, r = rules) => googleFetch(a, URL_, { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" }, undefined, r);

beforeEach(() => {
  RETRY_WAITS_MS.splice(0, 2, 0, 0);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("googleFetch", () => {
  it("sends the token first and the caller's init, refuses redirects, and returns the JSON", async () => {
    seq(200);
    await expect(call(access())).resolves.toEqual({ ok: 200 });
    expect(seen).toEqual([{ url: URL_, method: "PUT", redirect: "error", auth: "Bearer t1", type: "application/json", body: "{}" }]);
  });

  it("uses the caller's classify for the stop, as it is", async () => {
    seq(404);
    await expect(call(access())).rejects.toMatchObject({ reason: "permission", code: "not_found" });
  });

  it("renews once on auth and asks again with the new token", async () => {
    seq(401, 200);
    const a = access();
    await expect(call(a)).resolves.toEqual({ ok: 200 });
    expect(a.renew).toHaveBeenCalledTimes(1);
    expect(seen.map((s) => s.auth)).toEqual(["Bearer t1", "Bearer t2"]);
  });

  it("a second auth after a renew is failed, not reconnect, with the rules' cause", async () => {
    seq(401, 401);
    await expect(call(access(), { ...rules, authProblem: () => "google-ads-access" })).rejects.toMatchObject({ reason: "failed", code: "unauthenticated_after_renew", problem: "google-ads-access" });
  });

  it("a refused renew, or no token at all, is reconnect", async () => {
    seq(401);
    const a = access();
    a.renew.mockRejectedValue(new ReconnectNeeded("gone"));
    await expect(call(a)).rejects.toMatchObject({ reason: "reconnect", code: "renew_refused" });
    seq(200);
    await expect(call({ current: async () => { throw new ReconnectNeeded("gone"); }, renew: async () => "x" })).rejects.toMatchObject({ reason: "reconnect", code: null });
    expect(seen).toEqual([]);
  });

  it("retries the caller's retry and network errors twice, then fails as provider-down", async () => {
    seq(418, new TypeError("network"), 200);
    await expect(call(access())).resolves.toEqual({ ok: 200 });
    seq(418, 418, 418, 200);
    await expect(call(access(), { ...rules, codeOf: () => "teapot" })).rejects.toMatchObject({ reason: "failed", code: "teapot", problem: "provider-down" });
    expect(seen).toHaveLength(3);
  });

  it("a 2xx that isn't JSON fails; one over maxBytes is capped", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", { status: 200 })));
    await expect(call(access())).rejects.toMatchObject({ reason: "failed", code: "bad_json" });
    seq(200);
    await expect(call(access(), { ...rules, maxBytes: 3 })).rejects.toMatchObject({ reason: "capped", code: "too_many_bytes" });
  });

  it("the caller's deadline stops it as failed", async () => {
    const ac = new AbortController();
    ac.abort();
    seq(new DOMException("aborted", "AbortError"));
    await expect(googleFetch(access(), URL_, { method: "GET" }, ac.signal, rules)).rejects.toMatchObject({ reason: "failed", code: "deadline" });
  });
});
