// Shapes from LinkedIn's 202611 docs, not recorded from a real post. fetch is stubbed: nothing is sent.
import sharp from "sharp";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { commentary, uploadAddress, WAIT } from "@/server/integrations/linkedin";
import { MediaTooLarge } from "@/server/storage/media";
import { PUBLISHERS, PublishRefused, refusalKind, type PostPayload } from "@/server/integrations/publishers";
import { autoPublishNeedsAccount, hashtagSpans, postsByHand } from "@/shared";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
const POSTED = () => json({}, 201, { "x-restli-id": "urn:li:share:71" });
type Call = { step: "start" | "put" | "status" | "post"; url: string; init: RequestInit };
let calls: Call[];
let open = 0;
let most = 0;
const statusOf = (c: Call, status: string) => json({ results: Object.fromEntries(/List\((.*)\)/.exec(c.url)![1]!.split(",").map((u) => [decodeURIComponent(u), { status }])) });
/** LinkedIn's answers; `answer` replaces one, or throws (no answer). */
function linkedin(answer: (c: Call, n: number) => Response | undefined | Promise<Response | undefined> = () => undefined) {
  calls = [];
  open = most = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const step = url.endsWith("/rest/posts") ? "post" : url.includes("initializeUpload") ? "start" : init.method === "PUT" ? "put" : "status";
    const c: Call = { step, url, init };
    calls.push(c);
    const n = calls.filter((x) => x.step === step).length;
    most = Math.max(most, ++open);
    try {
      await new Promise((r) => setTimeout(r, 1));
      return (await answer(c, n))
        ?? (step === "post" ? POSTED()
          : step === "start" ? json({ value: { uploadUrl: `https://www.linkedin.com/dms-uploads/${n}?sig=SIGNED`, image: `urn:li:image:I${n}` } })
          : step === "put" ? new Response(null, { status: 201 })
          : statusOf(c, "AVAILABLE"));
    } finally {
      open--;
    }
  }));
}
const steps = () => calls.map((c) => c.step);
const count = (step: Call["step"]) => calls.filter((c) => c.step === step).length;
const sentPost = () => JSON.parse(String(calls.find((c) => c.step === "post")!.init.body)) as Record<string, unknown>;

let jpg: Uint8Array;
let png: Uint8Array;
beforeAll(async () => {
  const blank = () => sharp({ create: { width: 4, height: 4, channels: 3, background: "#aaa" } });
  jpg = await blank().jpeg().toBuffer();
  png = await blank().png().toBuffer();
});
const beforePublish = vi.fn(async () => {});
const publish = (pictures: (() => Promise<Uint8Array>)[] = [], more: Partial<PostPayload> = {}) =>
  PUBLISHERS.LINKEDIN!({ text: "Oak.", title: "", altText: "", link: null, imageUrl: null, imageUrls: pictures.map((_, i) => `https://s/${i}`), pictures, videoUrl: null, boardId: null, beforePublish, ...more }, { id: "55", token: "li-secret" });
const failed = (p: Promise<unknown>) => p.then(() => { throw new Error("it posted"); }, (e: Error) => e);
const pics = (n: number) => Array.from({ length: n }, () => async () => jpg);

let warn: ReturnType<typeof vi.spyOn>;
const waits = { ...WAIT };
beforeEach(() => {
  Object.assign(WAIT, { firstMs: 0, maxMs: 0 });
  beforePublish.mockReset().mockResolvedValue(undefined);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  Object.assign(WAIT, waits);
  // Nothing logged carries the login or a signed address.
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/li-secret|SIGNED/);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("LinkedIn's text", () => {
  it.each([
    ["plain accents and emoji stay", "Chêne massif, été 2026 🌳", "Chêne massif, été 2026 🌳"],
    ["every reserved character is escaped once", String.raw`a|b{c}d@e[f]g(h)i<j>k*l_m~n\o`, String.raw`a\|b\{c\}d\@e\[f\]g\(h\)i\<j\>k\*l\_m\~n\\o`],
    ["a link's _ ( and # are escaped, and its # is no hashtag", "https://shop.fr/table_(oak)?a=1#avis", String.raw`https://shop.fr/table\_\(oak\)?a=1\#avis`],
    ["hashtags, with accents, an underscore and punctuation beside them", "Voilà (#chêne), #oak_table!", String.raw`Voilà \({hashtag|\#|chêne}\), {hashtag|\#|oak\_table}!`],
    ["hashtags run together", "#oak#chêne", String.raw`{hashtag|\#|oak}{hashtag|\#|chêne}`],
    ["a # inside a word, alone or before a number is only a sign", "C# n#1 # #1 #2026", String.raw`C\# n\#1 \# \#1 \#2026`],
    ["a tag after a link and at the end", "shop.fr/a #oak", String.raw`shop.fr/a {hashtag|\#|oak}`],
    ["an emoji ends a tag", "#oak🌳 ok", String.raw`{hashtag|\#|oak}🌳 ok`],
  ])("%s", (_name, text, sent) => {
    expect(commentary(text)).toBe(sent);
  });

  it("the text can be read back: what is escaped is what was typed", () => {
    const text = "Table_(chêne) #oak, https://shop.fr/a_b?x=[1]#c \\ 50% #été2026";
    expect(commentary(text).replace(/\{hashtag\|\\#\|((?:\\.|[^}\\])*)\}/g, "#$1").replace(/\\(.)/g, "$1")).toBe(text);
    expect(hashtagSpans(text).map(([a, b]) => text.slice(a, b))).toEqual(["#oak", "#été2026"]);
  });
});

describe("LinkedIn publisher", () => {
  it("text alone: one call, as the Page, and the post's link", async () => {
    linkedin();
    expect(await publish([], { text: "Oak #bois" })).toEqual({ externalId: "urn:li:share:71", externalUrl: "https://www.linkedin.com/feed/update/urn:li:share:71" });
    expect(calls).toHaveLength(1);
    expect(sentPost()).toEqual({
      author: "urn:li:organization:55", commentary: "Oak {hashtag|\\#|bois}", visibility: "PUBLIC", lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false,
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
    });
    const h = new Headers(calls[0]!.init.headers);
    expect([h.get("authorization"), h.get("linkedin-version"), h.get("x-restli-protocol-version")]).toEqual(["Bearer li-secret", "202611", "2.0.0"]);
  });

  it("one picture: uploaded for the Page, waited for, then posted as a single picture", async () => {
    linkedin((c, n) => (c.step === "status" && n < 3 ? statusOf(c, "PROCESSING") : undefined));
    beforePublish.mockImplementation(async () => expect(count("post")).toBe(0));
    await publish([async () => png]);
    expect(steps()).toEqual(["start", "put", "status", "status", "status", "post"]);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ initializeUploadRequest: { owner: "urn:li:organization:55" } });
    expect(new Headers(calls[1]!.init.headers).get("content-type")).toBe("image/png");
    expect(calls[1]!.init.redirect).toBe("error");
    expect(sentPost().content).toEqual({ media: { id: "urn:li:image:I1" } });
    expect(beforePublish).toHaveBeenCalledTimes(1);
  });

  it("two pictures: in the approved order, whichever upload ends first", async () => {
    linkedin(async (c, n) => { if (c.step === "start" && n === 1) await new Promise((r) => setTimeout(r, 15)); return undefined; });
    await publish([async () => jpg, async () => png]);
    const ids = (sentPost().content as { multiImage: { images: { id: string }[] } }).multiImage.images.map((i) => i.id);
    expect(ids).toEqual(["urn:li:image:I1", "urn:li:image:I2"]);
  });

  it("ten pictures: 12 of the day's calls, three at a time", async () => {
    linkedin();
    await publish(pics(10));
    expect([count("start"), count("put"), count("status"), count("post")]).toEqual([10, 10, 1, 1]);
    expect(most).toBeLessThanOrEqual(3);
  });

  it("a picture missing, of another type or too large stops it before LinkedIn is asked anything", async () => {
    linkedin();
    const webp = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#aaa" } }).webp().toBuffer();
    const huge = await sharp({ create: { width: 6100, height: 6000, channels: 3, background: "#aaa" } }).png().toBuffer();
    for (const [bad, says] of [[async () => { throw new Error("NoSuchKey w/b/x.jpg"); }, "couldn't be read from storage"], [async () => webp, "isn't a picture LinkedIn takes"], [async () => { throw new MediaTooLarge(); }, "too large (20 MB at most). Use a smaller one."], [async () => huge, "too large for LinkedIn"]] as const) {
      const e = await failed(publish([async () => jpg, bad]));
      expect(e).toBeInstanceOf(PublishRefused);
      expect(e.message).toContain("Nothing was posted: picture 2");
      expect(e.message).toContain(says);
    }
    // The approved pictures without a reader for each: never posted without them.
    expect(await failed(publish([], { imageUrls: ["https://s/1"] }))).toBeInstanceOf(PublishRefused);
    expect(calls).toHaveLength(0);
  });

  it("sends the picture only to LinkedIn's own address", async () => {
    for (const ok of ["https://www.linkedin.com/dms-uploads/x?a=1", "https://api.linkedin.com/mediaUpload/x"]) expect(uploadAddress(ok)).toBe(ok);
    for (const no of ["http://www.linkedin.com/x", "https://www.linkedin.com.evil.io/x", "https://evil.io/www.linkedin.com", "https://u:p@www.linkedin.com/x", "https://www.linkedin.com:8443/x", "https://linkedin.com/x", "nope", undefined]) {
      expect(uploadAddress(no), String(no)).toBeNull();
    }
    linkedin((c) => (c.step === "start" ? json({ value: { uploadUrl: "https://evil.io/x", image: "urn:li:image:I1" } }) : undefined));
    expect(await failed(publish(pics(1)))).toBeInstanceOf(PublishRefused);
    expect(steps()).toEqual(["start"]);
  });

  it("whatever goes wrong before the post is 'Nothing was posted', and the post isn't tried", async () => {
    for (const step of ["start", "put", "status"] as const) {
      for (const status of [401, 403, 408, 429, 500]) {
        linkedin((c) => (c.step === step ? json({ message: "raw words" }, status) : undefined));
        const e = await failed(publish(pics(2)));
        expect(e, `${step} ${status}`).toBeInstanceOf(PublishRefused);
        expect(e.message).toMatch(/^Nothing was posted: /);
        expect(e.message).not.toContain("raw words");
        expect(count("post")).toBe(0);
      }
      linkedin((c) => { if (c.step === step) throw new TypeError("fetch failed"); return undefined; });
      expect((await failed(publish(pics(2)))).message).toBe("Nothing was posted: LinkedIn didn't answer while the pictures were sent. Try again.");
    }
    linkedin((c) => (c.step === "status" ? statusOf(c, "PROCESSING_FAILED") : undefined));
    expect((await failed(publish(pics(1)))).message).toContain("couldn't process picture 1");
    expect(count("status")).toBe(1);
    expect(beforePublish).not.toHaveBeenCalled();
  });

  it("pictures that are never ready: given up in time, nothing posted", async () => {
    Object.assign(WAIT, { firstMs: 2, maxMs: 60, totalMs: 240 }); // the real waits, a thousand times shorter
    linkedin((c) => (c.step === "status" ? statusOf(c, "PROCESSING") : undefined));
    expect((await failed(publish(pics(1)))).message).toBe("Nothing was posted: LinkedIn took too long with the pictures. Try again.");
    expect(count("post")).toBe(0);
    expect(count("status")).toBeGreaterThan(2);
    expect(count("status")).toBeLessThanOrEqual(7);
  });

  it.each([
    [401, {}, "no longer accepts this account's login", "expired"],
    [403, { code: "ACCESS_DENIED" }, "lost their role", null],
    [429, {}, "daily limit is reached. Try again tomorrow", null],
    [426, { code: "NONEXISTENT_VERSION" }, "problem on our side", null],
    [400, { code: "VERSION_MISSING" }, "problem on our side", null],
    [422, { errorDetails: { inputErrors: [{ code: "FIELD_LENGTH_TOO_LONG" }] } }, "too long", null],
    [422, { message: "Content is a duplicate of urn:li:share:1" }, "already on the Page", null],
    [400, {}, "didn't take the post (400)", null],
  ])("the post refused with %s: a refusal in our words", async (status, body, says, kind) => {
    linkedin((c) => (c.step === "post" ? json(body, status) : undefined));
    const e = await failed(publish());
    expect(e).toBeInstanceOf(PublishRefused);
    expect(e.message).toContain(says);
    expect(refusalKind("LINKEDIN", e)).toBe(kind);
    // publishing.ts marks an account by these words when a refusal has no kind: only a 401 may.
    if (!kind) expect(e.message).not.toMatch(/^401 |access token|OAuthException/i);
    expect(count("post")).toBe(1);
  });

  it.each([["408", () => json({}, 408)], ["409", () => json({}, 409)], ["500", () => json({}, 500)], ["503", () => json({}, 503)], ["no id", () => json({}, 201)], ["no answer", () => { throw new TypeError("fetch failed"); }]])(
    "the post's outcome unknown (%s): never 'nothing was posted', never sent again", async (_name, answer) => {
      linkedin((c) => (c.step === "post" ? answer() : undefined));
      const e = await failed(publish());
      expect(e).not.toBeInstanceOf(PublishRefused);
      expect(count("post")).toBe(1);
    });

  it("stopped by beforePublish: its own error, and no post", async () => {
    linkedin();
    const stop = new Error("stopped");
    beforePublish.mockRejectedValue(stop);
    expect(await failed(publish())).toBe(stop);
    expect(calls).toHaveLength(0);
  });

  it("an id that isn't a post's gives no link", async () => {
    linkedin((c) => (c.step === "post" ? json({}, 201, { "x-restli-id": "urn:li:other:1/../x" }) : undefined));
    expect(await publish()).toEqual({ externalId: "urn:li:other:1/../x", externalUrl: null });
  });
});

describe("posted by hand", () => {
  const page = (status: string, provider = "LINKEDIN") => ({ provider, status });
  it("LinkedIn and X until an account is there, working or to reconnect; the others never", () => {
    expect(postsByHand("LINKEDIN_POST", [])).toBe(true);
    expect(postsByHand("LINKEDIN_POST", [page("REVOKED"), page("ACTIVE", "META")])).toBe(true);
    expect(postsByHand("LINKEDIN_POST", [page("ACTIVE")])).toBe(false);
    expect(postsByHand("LINKEDIN_POST", [page("ERROR")])).toBe(false);
    expect(postsByHand("X_POST", [page("ACTIVE")])).toBe(true);
    expect(postsByHand("X_POST", [page("ACTIVE", "X")])).toBe(false);
    expect(postsByHand("X_POST", [page("ERROR", "X")])).toBe(false);
    expect(postsByHand("FACEBOOK_POST", [])).toBe(false);
    expect((["LINKEDIN_POST", "X_POST", "FACEBOOK_POST", "INSTAGRAM_POST"] as const).filter(autoPublishNeedsAccount)).toEqual(["LINKEDIN_POST", "X_POST"]);
  });
});
