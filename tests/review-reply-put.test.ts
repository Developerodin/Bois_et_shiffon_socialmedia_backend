import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchLiveReview, putReviewReply } from "@/server/data/google-business";
import { sameText } from "@/server/google/review-replies";
import { CredentialsUnavailable, ReconnectNeeded } from "@/server/services/reconnect-needed";

/** The reply PUT's classes (Google Business plan §8.4, C2): one try, never retried, each answer one outcome. */
const LOC = "accounts/1/locations/2";
const access = (renew: () => Promise<string> = async () => "fresh") => ({ current: async () => "tok", renew });
const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });

let calls = 0;
function answer(...responses: (Response | Error)[]) {
  calls = 0;
  vi.stubGlobal("fetch", vi.fn(async () => {
    const r = responses[Math.min(calls++, responses.length - 1)];
    if (r instanceof Error) throw r;
    return r.clone(); // a body reads once: the last answer may be given again
  }));
}

beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("putReviewReply", () => {
  it("200 → sent with Google's reply; the text goes as JSON in one PUT to the review's reply", async () => {
    answer(json(200, { comment: "Merci", updateTime: "2026-12-22T10:00:00Z", reviewReplyState: "PENDING" }));
    expect(await putReviewReply(access(), LOC, "r1", "Merci")).toEqual({ kind: "sent", reply: { comment: "Merci", updateTime: "2026-12-22T10:00:00Z", reviewReplyState: "PENDING", policyViolation: undefined } });
    const [url, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://mybusiness.googleapis.com/v4/accounts/1/locations/2/reviews/r1/reply");
    expect(init).toMatchObject({ method: "PUT", body: JSON.stringify({ comment: "Merci" }) });
  });

  it("timeout, network error, 5xx and an unreadable 2xx → unknown, asked once only", async () => {
    for (const r of [new Error("network"), json(500), json(503), new Response("<html>", { status: 200 })]) {
      answer(r);
      expect(await putReviewReply(access(), LOC, "r1", "Merci")).toEqual({ kind: "unknown" });
      expect(calls).toBe(1);
    }
  });

  it("400 and 403 → refused; 404 → gone; 429 → busy; another 4xx → refused", async () => {
    for (const [status, want] of [[400, { kind: "refused", status: 400 }], [403, { kind: "refused", status: 403 }], [404, { kind: "gone" }], [429, { kind: "busy" }], [409, { kind: "refused", status: 400 }]] as const) {
      answer(json(status));
      expect(await putReviewReply(access(), LOC, "r1", "Merci"), String(status)).toEqual(want);
      expect(calls).toBe(1);
    }
  });

  it("401 → renewed once and asked again; 401 again or a refused renew → reconnect; unreadable credentials → busy", async () => {
    answer(json(401), json(200, { comment: "Merci", updateTime: "2026-12-22T10:00:00Z" }));
    expect((await putReviewReply(access(), LOC, "r1", "Merci")).kind).toBe("sent");
    expect(calls).toBe(2);
    answer(json(401));
    expect(await putReviewReply(access(), LOC, "r1", "Merci")).toEqual({ kind: "reconnect" });
    answer(json(401));
    expect(await putReviewReply(access(async () => { throw new ReconnectNeeded("gone"); }), LOC, "r1", "Merci")).toEqual({ kind: "reconnect" });
    answer(json(200));
    expect(await putReviewReply({ current: async () => { throw new CredentialsUnavailable("credentials-key"); }, renew: async () => "x" }, LOC, "r1", "Merci")).toEqual({ kind: "busy" });
    expect(calls).toBe(0);
  });

  it("a bad review id or location is refused before any call", async () => {
    answer(json(200));
    await expect(putReviewReply(access(), LOC, "a/b", "Merci")).rejects.toThrow();
    await expect(putReviewReply(access(), "accounts/1/locations/2/../x", "r1", "Merci")).rejects.toThrow();
    expect(calls).toBe(0);
  });
});

describe("the live read keeps the reply's text in memory, and Google's rejection word", () => {
  it("reply comment, state and policyViolation (enum words only)", async () => {
    answer(json(200, { reviewId: "r1", starRating: "FIVE", reviewReply: { comment: "Merci !", updateTime: "2026-12-22T10:00:00Z", reviewReplyState: "REJECTED", policyViolation: "REPETITIVE" } }));
    expect((await fetchLiveReview(access(), LOC, "r1"))!.reply).toEqual({ comment: "Merci !", state: "REJECTED", policyViolation: "REPETITIVE" });
    answer(json(200, { reviewId: "r1", reviewReply: { comment: "Merci", reviewReplyState: "REJECTED", policyViolation: "<b>x</b>" } }));
    expect((await fetchLiveReview(access(), LOC, "r1"))!.reply).toEqual({ comment: "Merci", state: "REJECTED", policyViolation: null });
  });

  it("our text is recognised with Google's whitespace changes, not with other words", () => {
    expect(sameText("Merci  beaucoup,\n\nL'équipe ", "Merci beaucoup, L'équipe")).toBe(true);
    expect(sameText("Merci beaucoup", "Merci beaucoup !")).toBe(false);
    expect(sameText(null, "x")).toBe(false);
  });
});
