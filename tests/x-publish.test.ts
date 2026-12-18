import sharp from "sharp";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDERS } from "@/server/integrations/providers";
import { PublishRefused, refusalKind } from "@/server/integrations/publishers";
import { postToX } from "@/server/integrations/x";
import { xPremium } from "@/server/integrations/x-api";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";
import { hasXLink, xLimitReached, xPostCost } from "@/server/services/x-spend";
import { MediaTooLarge } from "@/server/storage/media";
import { publishReadiness, type ReadinessFacts } from "@/server/services/publish-readiness";

/** X's publisher and login, with X stubbed: nothing is sent. */
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const problem = (name: string, detail = "") => ({ type: `https://api.x.com/2/problems/${name}`, title: "t", detail });
const blank = (detail: string) => ({ type: "about:blank", title: "Forbidden", detail });
type Call = { path: string; token: string | null; init: RequestInit };
let calls: Call[];
let jpg: Uint8Array;
/** Answers in turn per path; the last one repeats. */
function xAnswers(answers: { tweets?: (() => Response)[]; upload?: (() => Response)[] }) {
  const next = { tweets: answers.tweets ?? [() => json({ data: { id: "900" } }, 201)], upload: answers.upload ?? [() => json({ data: { id: "11" } })] };
  vi.stubGlobal("fetch", vi.fn(async (raw: string, init: RequestInit) => {
    const { pathname: path, hostname } = new URL(raw);
    if (hostname !== "api.x.com") throw new Error(`unexpected ${hostname}`);
    calls.push({ path, token: new Headers(init.headers).get("authorization"), init });
    const list = path === "/2/tweets" ? next.tweets : next.upload;
    return (list.length > 1 ? list.shift()! : list[0]!)();
  }));
}
const beforePublish = vi.fn(async () => {});
const renew = vi.fn(async () => "tok-2");
const publish = (text = "Oak", pictures: (() => Promise<Uint8Array>)[] = [], madeWithAi = false, premium = false) =>
  postToX({ text, title: "", altText: "", link: null, imageUrl: null, imageUrls: pictures.map(() => "u"), pictures, videoUrl: null, boardId: null, beforePublish, x: { attemptId: "att-1", madeWithAi, premium, renew } }, { id: "5", token: "tok-1" });
const failed = (p: Promise<unknown>) => p.then(() => { throw new Error("posted"); }, (e: Error) => e);
const sent = () => calls.filter((c) => c.path === "/2/tweets");

beforeAll(async () => {
  jpg = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#aaa" } }).jpeg().toBuffer();
});
beforeEach(() => {
  calls = [];
  beforePublish.mockReset().mockResolvedValue(undefined);
  renew.mockReset().mockResolvedValue("tok-2");
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("posting", () => {
  it("text alone: the words, the attempt as the key, our own link", async () => {
    xAnswers({});
    expect(await publish("Oak & ash")).toEqual({ externalId: "900", externalUrl: "https://x.com/i/status/900" });
    expect(JSON.parse(String(sent()[0]!.init.body))).toEqual({ text: "Oak & ash" });
    expect(new Headers(sent()[0]!.init.headers).get("idempotency-key")).toBe("att-1");
  });

  it("pictures go first, in order, with the AI label", async () => {
    xAnswers({ upload: [() => json({ data: { id: "11" } }), () => json({ data: { id: "12" } })] });
    await publish("Oak", [async () => jpg, async () => jpg], true);
    expect(calls.map((c) => c.path)).toEqual(["/2/media/upload", "/2/media/upload", "/2/tweets"]);
    const form = calls[0]!.init.body as FormData;
    expect([form.get("media_category"), (form.get("media") as Blob).type]).toEqual(["tweet_image", "image/jpeg"]);
    const body = JSON.parse(String(sent()[0]!.init.body));
    expect([[...body.media.media_ids].sort(), body.made_with_ai]).toEqual([["11", "12"], true]);
  });

  it.each([
    ["too large", async () => { throw new MediaTooLarge(); }, /picture 1 is too large for X \(5 MB/],
    ["unreadable", async () => { throw new Error("s3"); }, /couldn't be read from storage/],
    ["not a picture", async () => new Uint8Array([1, 2, 3]), /isn't a picture X takes/],
  ])("a picture that is %s: nothing posted", async (_n, read, says) => {
    xAnswers({});
    const e = await failed(publish("Oak", [read as () => Promise<Uint8Array>]));
    expect(e).toBeInstanceOf(PublishRefused);
    expect(e.message).toMatch(says);
    expect(calls).toHaveLength(0);
  });

  it.each([["500", () => json({}, 500)], ["no answer", () => { throw new TypeError("fetch failed"); }], ["no id", () => json({ data: {} })]])("X failing a picture (%s): nothing posted", async (_n, answer) => {
    xAnswers({ upload: [answer] });
    const e = await failed(publish("Oak", [async () => jpg]));
    expect(e).toBeInstanceOf(PublishRefused);
    expect(e.message).toContain("Nothing was posted");
    expect(sent()).toHaveLength(0);
  });

  it("four pictures refused at once share one renewal, also one that fails", async () => {
    const four = Array.from({ length: 4 }, () => async () => jpg);
    xAnswers({ upload: [() => (calls.at(-1)!.token === "Bearer tok-1" ? json({}, 401) : json({ data: { id: "11" } }))] });
    await publish("Oak", four);
    expect(renew).toHaveBeenCalledTimes(1);
    xAnswers({ upload: [() => json({}, 401)] });
    renew.mockClear().mockRejectedValue(new Error("timeout"));
    expect((await failed(publish("Oak", four))).message).toContain("couldn't be renewed just now");
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it("a login refused for a picture is renewed and used from there on", async () => {
    xAnswers({ upload: [() => json({}, 401), () => json({ data: { id: "11" } })] });
    await publish("Oak", [async () => jpg]);
    expect(renew).toHaveBeenCalledWith("tok-1");
    expect(calls.map((c) => c.token)).toEqual(["Bearer tok-1", "Bearer tok-2", "Bearer tok-2"]);
  });
});

describe("the post's answer", () => {
  it("401: renewed, checked again, sent once more under another key", async () => {
    xAnswers({ tweets: [() => json({}, 401), () => json({ data: { id: "900" } }, 201)] });
    expect(await publish()).toMatchObject({ externalId: "900" });
    expect(beforePublish).toHaveBeenCalledTimes(2);
    expect(sent().map((c) => [c.token, new Headers(c.init.headers).get("idempotency-key")])).toEqual([["Bearer tok-1", "att-1"], ["Bearer tok-2", "att-1-2"]]);
  });

  it("401 twice, or a login that can't be renewed: reconnect", async () => {
    xAnswers({ tweets: [() => json({}, 401)] });
    expect(refusalKind("X", await failed(publish()))).toBe("expired");
    expect(sent()).toHaveLength(2);
    renew.mockRejectedValue(new ReconnectNeeded("gone"));
    expect(refusalKind("X", await failed(publish()))).toBe("expired");
    expect(sent()).toHaveLength(3);
  });

  it("a renewal that fails for now: nothing posted, the account left alone", async () => {
    xAnswers({ tweets: [() => json({}, 401)] });
    renew.mockRejectedValue(new Error("timeout"));
    const e = await failed(publish());
    expect(e).toBeInstanceOf(PublishRefused);
    expect(refusalKind("X", e)).toBeNull();
    expect(e.message).toContain("Nothing was posted");
  });

  it("stopped before the second try: its own error, sent once", async () => {
    xAnswers({ tweets: [() => json({}, 401)] });
    const stop = new Error("stopped");
    beforePublish.mockResolvedValueOnce(undefined).mockRejectedValueOnce(stop);
    expect(await failed(publish())).toBe(stop);
    expect(sent()).toHaveLength(1);
  });

  const LONG = "a".repeat(281);
  it.each([
    ["402", 402, {}, "Oak", "x.paused", /paused on our side/],
    ["no credits, whatever the status", 503, problem("credits-depleted"), "Oak", "x.paused", /paused on our side/],
    ["spending limit", 403, problem("spend-cap-reached"), "Oak", "x.paused", /paused on our side/],
    ["usage cap", 429, problem("usage-capped"), "Oak", "x.paused", /paused on our side/],
    ["our app refused, on a long post", 403, problem("client-forbidden"), LONG, "x.paused", /paused on our side/],
    ["over 280, no Premium known: X's words and what may be behind them", 403, blank("You are not permitted to perform this action."), LONG, "x.mayBeTooLong", /X says: You are not permitted to perform this action\. Over 280 characters may need X Premium\. Shorten/],
    ["over 280, an answer that isn't JSON", 403, null, LONG, "x.mayBeTooLong", /X didn't take the post \(403\)\. Over 280/],
    ["a link our count doesn't see", 403, blank("Not permitted"), `${"a".repeat(270)} a.ai`, "x.mayBeTooLong", /X says: Not permitted\. X may count this text as over 280/],
    ["too fast", 429, problem("rate-limit-exceeded"), "Oak", undefined, /slow down/],
    ["anything else, in X's words", 403, blank(`Not allowed. See https://x.com/rules ${"z".repeat(300)}`), "Oak", undefined, /^Nothing was posted\. X says: Not allowed\. See … z+…$/],
    ["a suspended account's long post", 403, problem("user-suspended", "Suspended."), LONG, undefined, /X says: Suspended\./],
  ])("%s: nothing posted", async (_n, status, body, text, code, says) => {
    xAnswers({ tweets: [() => json(body, status as number)] });
    const e = (await failed(publish(text as string))) as PublishRefused;
    expect(e).toBeInstanceOf(PublishRefused);
    expect(e.code).toBe(code);
    expect(e.message).toMatch(says as RegExp);
    expect(e.message.length).toBeLessThan(260);
    expect(refusalKind("X", e)).toBeNull();
    expect(sent()).toHaveLength(1);
  });

  it("a long post from an account with Premium: X's reason alone", async () => {
    xAnswers({ tweets: [() => json(blank("This request looks automated."), 403)] });
    const e = (await failed(publish(LONG, [], false, true))) as PublishRefused;
    expect([e.message, e.code]).toEqual(["Nothing was posted. X says: This request looks automated.", undefined]);
  });

  it("a missing permission: reconnect", async () => {
    xAnswers({ tweets: [() => json(problem("missing-scopes"), 403)] });
    expect(refusalKind("X", await failed(publish()))).toBe("expired");
  });

  it("a duplicate, also of a long post: check the account, never 'nothing was posted'", async () => {
    xAnswers({ tweets: [() => json(blank("You are not allowed to create a Tweet with duplicate content."), 403)] });
    for (const text of ["Oak", LONG]) expect((await failed(publish(text))).message).toBe("X says this is already posted. Check the account");
  });

  it.each([
    ["408", () => json({}, 408)], ["409", () => json({}, 409)], ["500", () => json({}, 500)], ["503", () => json({}, 503)],
    ["a key conflict", () => json(problem("idempotency-conflict"), 400)], ["no id", () => json({ data: {} }, 201)], ["an odd id", () => json({ data: { id: "../9" } }, 201)],
    ["no answer", () => { throw new TypeError("fetch failed"); }],
  ])("unsure (%s): never 'nothing was posted', never sent again", async (_n, answer) => {
    xAnswers({ tweets: [answer as () => Response] });
    expect(await failed(publish())).not.toBeInstanceOf(PublishRefused);
    expect(sent()).toHaveLength(1);
  });
});

describe("the login", () => {
  const exchange = (token: object, me: object = { data: { id: "5", username: "oak", subscription_type: "Premium" } }) => {
    vi.stubGlobal("fetch", vi.fn(async (raw: string, init: RequestInit) => {
      const u = new URL(raw);
      calls.push({ path: u.pathname + u.search, token: new Headers(init.headers).get("authorization"), init });
      return json(u.pathname === "/2/oauth2/token" ? token : me);
    }));
    return PROVIDERS.X.exchange({ code: "c", clientId: "id", secret: "sec", redirectUri: "https://app/cb", codeVerifier: "ver" });
  };
  const good = { access_token: "a", refresh_token: "r", expires_in: 7200, scope: "tweet.read tweet.write users.read media offline.access" };

  it("asks for its permissions with a PKCE challenge", () => {
    const u = new URL(PROVIDERS.X.authorizeUrl({ clientId: "id", redirectUri: "https://app/cb", state: "s", scope: PROVIDERS.X.scopes.join(","), codeChallenge: "ch" }));
    expect(u.origin + u.pathname).toBe("https://x.com/i/oauth2/authorize");
    expect(Object.fromEntries(u.searchParams)).toEqual({ response_type: "code", client_id: "id", redirect_uri: "https://app/cb", state: "s", scope: "tweet.read tweet.write users.read media offline.access", code_challenge: "ch", code_challenge_method: "S256" });
  });

  it("reads the account and its subscription; the keys ride in the header only", async () => {
    const [a] = await exchange(good);
    expect(a).toMatchObject({ externalAccountId: "5", displayName: "@oak", credentials: { accessToken: "a", refreshToken: "r" }, xTier: "Premium" });
    expect(a!.tokenExpiresAt!.getTime() - Date.now()).toBeGreaterThan(7_100_000);
    expect(calls[0]!.token).toBe(`Basic ${Buffer.from("id:sec").toString("base64")}`);
    expect(String(calls[0]!.init.body)).toBe("grant_type=authorization_code&code=c&redirect_uri=https%3A%2F%2Fapp%2Fcb&code_verifier=ver");
    expect(calls[1]!.path).toContain("subscription_type");
  });

  it("without posting rights or a refresh token it isn't connected, and the account isn't read", async () => {
    for (const t of [{ ...good, scope: "tweet.read users.read offline.access" }, { ...good, refresh_token: undefined }]) await expect(exchange(t)).rejects.toMatchObject({ connect: "connect-permission-missing" });
    expect(calls.filter((c) => c.path.startsWith("/2/users"))).toHaveLength(0);
  });

  it("no subscription named: the check mark says it", async () => {
    for (const [user, tier] of [[{ verified_type: "blue" }, "blue"], [{ verified_type: "none" }, "none"], [{ subscription_type: "None", verified_type: "blue" }, "None"], [{}, null]] as const) {
      expect((await exchange(good, { data: { id: "5", username: "oak", ...user } }))[0]!.xTier).toBe(tier);
    }
  });

  it("None, or nothing said, is no Premium; every other subscription is", () => {
    expect([null, undefined, "", "None", "none", "Basic", "Premium", "PremiumPlus", "Later"].map(xPremium)).toEqual([false, false, false, false, false, true, true, true, true]);
  });
});

describe("what a post costs", () => {
  it.each(["brand.ca", "See brand.app.", "brand.paris", "brand.ai", "Brand.ME!", "brand.us", "bit.ly/x", "été.fr", "https://a.example", "voir:brand.ca,merci", "brand.ca看看", "shop.brand.co.uk", "हिन्दी.com", "भारत.भारत", "brand\u200b.com", "brand\u00ad.com", "例え.みんなです"])("%s has a link", (t) => {
    expect([hasXLink(t), xPostCost(t)]).toEqual([true, 200]);
  });
  it.each(["Oak table", "1.5 m", "12.30", "Merci.Bonne journée", "fin.coût", "Oak… ash", "www", "a . fr", "#oak @oak", "...com", "fin. La"])("%s has none", (t) => {
    expect([hasXLink(t), xPostCost(t)]).toEqual([false, 15]);
  });
  it("the limit's sentence names the next month, also in December", () => {
    expect(xLimitReached(new Date("2026-12-31T23:59:00Z"))).toBe("Nothing was posted. This month's X allowance is used up. Post it by hand, or schedule it for 1 January or later.");
  });
});

it("readiness: over 280 without Premium stops publishing with Shorten; connecting is offered by hand", () => {
  const facts: ReadinessFacts = {
    status: "APPROVED", provider: "X", providerName: "X", hasDraft: true, approvalValid: true, requirements: { minImages: 0, maxImages: 4, needsVideo: false }, studio: false, youtube: false, story: false,
    media: [], mediaTypes: ["jpg", "png"], hasVideo: false, videoVerified: true, refusingIssues: [], activeAccounts: 1, framesReady: false, textLength: 281, textLimit: 5000, fields: {}, pinTitleLength: 0, altTextLength: 0, youtubeProblem: null, needsPremium: true,
  };
  expect(publishReadiness(facts)).toEqual({ ready: false, blockers: [{ code: "needsPremium", message: "This account has no X Premium. Upgrade, or shorten it to 280 or less to post", action: "shorten" }] });
  expect(publishReadiness({ ...facts, needsPremium: false }).ready).toBe(true);
  expect(publishReadiness({ ...facts, provider: null, canConnectX: true }).blockers[0]!.message).toContain("Connect X in Connections");
});
