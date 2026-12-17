import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinterestBoard, pinterestBoards, PUBLISHERS, PublishRefused, refusalKind } from "@/server/integrations/publishers";

afterEach(() => vi.unstubAllGlobals());

describe("META publisher", () => {
  it("new facebook photo post stores post_id", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ id: "photo1", post_id: "page1_post1" }))));
    const res = await PUBLISHERS.META!(
      { text: "hi", title: "", altText: "", link: null, imageUrl: "https://x/a.jpg", imageUrls: [], videoUrl: null, boardId: null },
      { id: "page1", token: "t" },
    );
    expect(res).toEqual({ externalId: "page1_post1", externalUrl: "https://www.facebook.com/photo1" });
  });

  it.each([
    ["one photo", ["https://x/a.jpg"]],
    ["text only", []],
    ["several photos", ["https://x/a.jpg", "https://x/b.jpg"]],
  ])("%s: an OK answer that doesn't name the post is unclear, never published or refused", async (_name, imageUrls) => {
    for (const body of ["{}", '{"id":"p']) {
      // The unpublished uploads answer; the call that posts doesn't name what it made.
      const f = vi.fn(async (_url: string, init?: RequestInit) => new Response((init!.body as URLSearchParams).has("published") ? '{"id":"up"}' : body));
      vi.stubGlobal("fetch", f);
      const e = await PUBLISHERS.META!({ text: "hi", title: "", altText: "", link: null, imageUrl: imageUrls[0] ?? null, imageUrls, videoUrl: null, boardId: null }, { id: "page1", token: "t" }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(Error);
      expect(e).not.toBeInstanceOf(PublishRefused);
      expect(f.mock.calls.filter(([, init]) => !(init!.body as URLSearchParams).has("published"))).toHaveLength(1);
    }
  });

  describe("several photos", () => {
    const urls = ["https://x/a.jpg", "https://x/b.png", "https://x/c.jpg"];
    /** Every call in order; `answer` may throw (a timeout) or wait. Photo n is uploaded as id "up-<file>". */
    let calls: { path: string; params: Record<string, string> }[];
    const stub = (answer: (path: string, params: Record<string, string>) => Promise<Response | undefined> | Response | undefined = () => undefined) => {
      calls = [];
      vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
        const params = Object.fromEntries(init!.body as URLSearchParams);
        const path = new URL(url).pathname.split("/").pop()!;
        calls.push({ path, params });
        return (await answer(path, params)) ?? new Response(JSON.stringify({ id: path === "feed" ? "page1_post9" : `up-${params.url!.split("/").pop()}` }));
      }));
    };
    const beforePublish = vi.fn(async () => {});
    const publish = () => PUBLISHERS.META!({ text: "hi", title: "", altText: "", link: null, imageUrl: urls[0]!, imageUrls: urls, videoUrl: null, boardId: null, beforePublish }, { id: "page1", token: "t" });
    const feeds = () => calls.filter((c) => c.path === "feed");
    beforeEach(() => { beforePublish.mockReset().mockResolvedValue(undefined); });

    it("uploads each unpublished, then one feed post names them in order, whichever upload ends first", async () => {
      stub(async (path, params) => {
        if (path === "photos" && params.url === urls[0]) await new Promise((r) => setTimeout(r, 20));
        return undefined;
      });
      beforePublish.mockImplementation(async () => expect(calls.map((c) => c.path)).toEqual(["photos", "photos", "photos"]));
      expect(await publish()).toEqual({ externalId: "page1_post9", externalUrl: "https://www.facebook.com/page1_post9" });
      expect(calls.slice(0, 3).map((c) => c.params)).toEqual(urls.map((url) => ({ url, published: "false", access_token: "t" })));
      expect(feeds().map((c) => c.params)).toEqual([{
        message: "hi", access_token: "t",
        "attached_media[0]": '{"media_fbid":"up-a.jpg"}', "attached_media[1]": '{"media_fbid":"up-b.png"}', "attached_media[2]": '{"media_fbid":"up-c.jpg"}',
      }]);
      expect(beforePublish).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["a timeout", () => { throw new DOMException("The operation timed out", "TimeoutError"); }],
      ["a 500", () => new Response("{}", { status: 500 })],
      ["a refusal", () => new Response(JSON.stringify({ error: { message: "Invalid image ".repeat(40), code: 324 } }), { status: 400 })],
      ["an answer without an id", () => new Response("{}")],
    ])("%s on photo 3 posts nothing and says so", async (_name, fail) => {
      stub((path, params) => (params.url === urls[2] ? fail() : undefined));
      const e = await publish().catch((x: unknown) => x);
      expect(e).toBeInstanceOf(PublishRefused);
      expect((e as Error).message).toMatch(/^Nothing was posted: Facebook didn't take picture 3 /);
      expect(feeds()).toHaveLength(0);
      expect(beforePublish).not.toHaveBeenCalled();
    });

    it("a token refused midway still reads as the account's fault, even beside a timeout", async () => {
      stub((path, params) => {
        if (params.url === urls[0]) throw new DOMException("The operation timed out", "TimeoutError");
        return params.url === urls[1] ? new Response(JSON.stringify({ error: { message: "Session expired", type: "OAuthException", code: 190 } }), { status: 400 }) : undefined;
      });
      const e = await publish().catch((x: unknown) => x);
      expect(refusalKind("META", e)).toBe("expired");
      expect(feeds()).toHaveLength(0);
    });

    it("an expired token wins over another picture's refusal", async () => {
      stub((_path, params) => (params.url === urls[2] ? undefined : new Response(JSON.stringify({ error: params.url === urls[0] ? { message: "Invalid image", code: 324 } : { message: "Session expired", type: "OAuthException", code: 190 } }), { status: 400 })));
      expect(refusalKind("META", await publish().catch((x: unknown) => x))).toBe("expired");
    });

    it("stopped before posting: no feed call", async () => {
      stub();
      beforePublish.mockRejectedValue(new Error("stopped"));
      await expect(publish()).rejects.toThrow("stopped");
      expect(feeds()).toHaveLength(0);
    });

    it("a lost answer to the feed post is unclear, never a refusal, and is sent once", async () => {
      stub((path) => { if (path === "feed") throw new DOMException("The operation timed out", "TimeoutError"); return undefined; });
      const e = await publish().catch((x: unknown) => x);
      expect(e).not.toBeInstanceOf(PublishRefused);
      expect(feeds()).toHaveLength(1);
    });
  });
});

describe("Pinterest calls", () => {
  afterEach(() => vi.unstubAllEnvs());
  const pin = { text: "t", title: "T", altText: "", link: null, imageUrl: "https://x/a.jpg", imageUrls: [], videoUrl: null, boardId: "b1" };

  it("posts the Pin to the sandbox when PINTEREST_API_BASE says so", async () => {
    vi.stubEnv("PINTEREST_API_BASE", "https://api-sandbox.pinterest.com/v5");
    const f = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ id: "p1" })));
    vi.stubGlobal("fetch", f);
    await PUBLISHERS.PINTEREST!(pin, { id: "acct", token: "tok" });
    expect(f.mock.calls[0][0]).toBe("https://api-sandbox.pinterest.com/v5/pins");
  });

  it("refuses a bad base before beforePublish, so nothing is marked as going out", async () => {
    vi.stubEnv("PINTEREST_API_BASE", "https://api.pinterest.com.evil.io/v5");
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    const beforePublish = vi.fn(async () => {});
    await expect(PUBLISHERS.PINTEREST!({ ...pin, beforePublish }, { id: "acct", token: "tok" })).rejects.toThrow(PublishRefused);
    expect(beforePublish).not.toHaveBeenCalled();
    expect(f).not.toHaveBeenCalled();
  });

  it("lists boards across pages, following the bookmark past an empty page", async () => {
    const pages = [{ items: [], bookmark: "bm1" }, { items: [{ id: "b1", name: "Oak", privacy: "PUBLIC" }], bookmark: "bm2" }, { items: [{ id: "b2", name: "Pine" }], bookmark: null }];
    const f = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(pages.shift())));
    vi.stubGlobal("fetch", f);
    expect(await pinterestBoards("tok")).toEqual([{ id: "b1", name: "Oak" }, { id: "b2", name: "Pine" }]);
    expect(f.mock.calls.map((c) => c[0])).toEqual([
      "https://api.pinterest.com/v5/boards?page_size=100",
      "https://api.pinterest.com/v5/boards?page_size=100&bookmark=bm1",
      "https://api.pinterest.com/v5/boards?page_size=100&bookmark=bm2",
    ]);
  });

  it("stops listing after five pages", async () => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ items: [], bookmark: "again" })));
    vi.stubGlobal("fetch", f);
    expect(await pinterestBoards("tok")).toEqual([]);
    expect(f).toHaveBeenCalledTimes(5);
  });

  // A fetch that never answers until its signal aborts, as a hung Pinterest would.
  const hang = (_url: string, init?: RequestInit) =>
    new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));

  it("returns the boards already loaded when the overall time limit is hit", async () => {
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => (n++ === 0 ? new Response(JSON.stringify({ items: [{ id: "b1", name: "Oak" }], bookmark: "bm" })) : hang(url, init))));
    const t = Date.now();
    expect(await pinterestBoards("tok", 50)).toEqual([{ id: "b1", name: "Oak" }]);
    expect(Date.now() - t).toBeLessThan(1_000);
  });

  it("throws when the time limit is hit before any board loaded, so the page says it couldn't load", async () => {
    vi.stubGlobal("fetch", vi.fn(hang));
    await expect(pinterestBoards("tok", 50)).rejects.toThrow();
  });

  it("the limit covers all pages together, not each page", async () => {
    // Every page answers after 30 ms with a bookmark: five pages take 150 ms, past a 100 ms limit.
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => setTimeout(() => r(new Response(JSON.stringify({ items: [{ id: `b${Math.random()}`, name: "x" }], bookmark: "more" }))), 30))));
    const boards = await pinterestBoards("tok", 100);
    expect(boards.length).toBeGreaterThan(0);
    expect(boards.length).toBeLessThan(5);
  });

  it("a refusal on a later page still throws (not a time-out)", async () => {
    const pages = [new Response(JSON.stringify({ items: [{ id: "b1", name: "Oak" }], bookmark: "bm" })), new Response(JSON.stringify({ message: "nope" }), { status: 401 })];
    vi.stubGlobal("fetch", vi.fn(async () => pages.shift()!));
    await expect(pinterestBoards("tok")).rejects.toThrow(PublishRefused);
  });

  it("creates a board with its name and privacy, the token in the header", async () => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ id: "b9", name: "Kitchen" }), { status: 201 }));
    vi.stubGlobal("fetch", f);
    expect(await createPinterestBoard("tok", { name: "Kitchen", privacy: "SECRET" })).toEqual({ id: "b9", name: "Kitchen" });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://api.pinterest.com/v5/boards");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ name: "Kitchen", privacy: "SECRET" });
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer tok");
  });

  it("a refused board is a PublishRefused with Pinterest's message", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: 29, message: "Apps with Trial access may not create boards" }), { status: 403 })));
    await expect(createPinterestBoard("tok", { name: "K", privacy: "PUBLIC" })).rejects.toThrow(expect.objectContaining({ message: "403 Apps with Trial access may not create boards", constructor: PublishRefused }));
  });
});

describe("refusals that need a person (refusalKind)", () => {
  const graph = (status: number, error: object) => vi.fn(async () => new Response(JSON.stringify({ error }), { status }));
  const post = { text: "hi", title: "", altText: "", link: null, imageUrl: null, imageUrls: [], videoUrl: null, boardId: null };
  const refusal = async (provider: "META" | "THREADS" | "PINTEREST", f: ReturnType<typeof vi.fn>) => {
    vi.stubGlobal("fetch", f);
    const e = await PUBLISHERS[provider]!({ ...post, imageUrl: "https://x/a.jpg", boardId: "b1" }, { id: "acct", token: "t" }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PublishRefused);
    return refusalKind(provider, e);
  };

  it.each([
    ["Meta's app/user refusal (400, code 200 OAuthException)", 400, { message: "(#200) Cannot call API for app 1234 on behalf of user 5678", type: "OAuthException", code: 200 }, "app-access"],
    ["the same wording with no code", 400, { message: "Cannot call API for app 1234 on behalf of user 5678" }, "app-access"],
    ["an expired or revoked token (190)", 400, { message: "Error validating access token", type: "OAuthException", code: 190 }, "expired"],
    ["an expired session (102)", 400, { message: "Session key invalid", code: 102 }, "expired"],
    ["HTTP 401", 401, { message: "Unauthorized" }, "expired"],
    ["an app that isn't active (any code)", 400, { message: "App not active: This app is not currently accessible", code: 190 }, "app-inactive"],
  ])("%s", async (_name, status, error, kind) => {
    expect(await refusal("META", graph(status as number, error as object))).toBe(kind);
  });

  it("Threads shares the rule", async () => {
    expect(await refusal("THREADS", graph(400, { message: "(#200) Cannot call API for app 1 on behalf of user 2", type: "OAuthException", code: 200 }))).toBe("app-access");
  });

  it.each([
    ["a missing permission (10)", { message: "(#10) Application does not have permission for this action", type: "OAuthException", code: 10 }],
    ["a bad parameter (100)", { message: "(#100) Invalid parameter", type: "OAuthException", code: 100 }],
    ["code 200 of another type", { message: "(#200) Something", type: "GraphMethodException", code: 200 }],
    ["a per-post permission refusal (200 OAuthException)", { message: "(#200) Subject does not have permission to post videos on this target", type: "OAuthException", code: 200 }],
    ["a missing publish permission (200 OAuthException)", { message: "(#200) The user hasn't authorized the application to perform this action", type: "OAuthException", code: 200 }],
    ["another permission-family code (230)", { message: "(#230) Requires pages_manage_posts", type: "OAuthException", code: 230 }],
  ])("%s is a plain refusal", async (_name, error) => {
    expect(await refusal("META", graph(400, error))).toBeNull();
  });

  it("Pinterest's Trial access refusal is its own kind; other Pinterest refusals aren't", async () => {
    const pin = (status: number, message: string) => vi.fn(async () => new Response(JSON.stringify({ code: 29, message }), { status }));
    expect(await refusal("PINTEREST", pin(403, "Apps with Trial access may not create Pins in production. Please request Standard access."))).toBe("pinterest-trial");
    expect(await refusal("PINTEREST", pin(403, "You do not have permission to pin to this board"))).toBeNull();
    expect(await refusal("PINTEREST", pin(400, "Apps with Trial access may not create Pins in production."))).toBeNull();
  });

  it("keeps the old message shape for the callers that read it", async () => {
    vi.stubGlobal("fetch", graph(400, { message: "(#200) Cannot call API for app 1 on behalf of user 2", code: 200, type: "OAuthException" }));
    await expect(PUBLISHERS.META!(post, { id: "p", token: "t" })).rejects.toThrow("400 (#200) Cannot call API for app 1 on behalf of user 2");
  });

  it("a refusal with no platform answer, or another error, has no kind", () => {
    expect(refusalKind("META", new PublishRefused("401 YouTube rejected the access"))).toBeNull();
    expect(refusalKind("META", new Error("boom"))).toBeNull();
    expect(refusalKind("YOUTUBE", new PublishRefused("401 x", { status: 401, body: {} }))).toBeNull();
  });
});

describe("a reel Instagram is still processing", () => {
  const reel = { text: "Oak", title: "", altText: "", link: null, imageUrl: null, imageUrls: [], videoUrl: "https://x/v.mp4", boardId: null };
  const start = Date.parse("2026-12-16T10:00:00Z");
  beforeEach(() => void vi.useFakeTimers({ now: start }));
  afterEach(() => void vi.useRealTimers());
  /** Instagram's answers: `status` says how a status poll goes, every other call succeeds. */
  const instagram = (status: (init?: RequestInit) => Promise<Response>) => {
    const f = vi.fn(async (url: string, init?: RequestInit) =>
      url.includes("fields=status_code") ? status(init) : new Response(JSON.stringify({ id: url.endsWith("/media_publish") ? "media1" : "c1", permalink: "https://instagram.example/p/1" })));
    vi.stubGlobal("fetch", f);
    return { published: () => f.mock.calls.filter(([u]) => u.endsWith("/media_publish")).length, polls: () => f.mock.calls.filter(([u]) => u.includes("fields=status_code")).length };
  };
  const code = (status_code: string) => new Response(JSON.stringify({ status_code }));

  it("waits for a long video: ready after 4 minutes, it is published once", async () => {
    const ig = instagram(async () => code(Date.now() - start >= 4 * 60_000 ? "FINISHED" : "IN_PROGRESS"));
    const done = PUBLISHERS.INSTAGRAM!(reel, { id: "acct", token: "t" });
    await vi.advanceTimersByTimeAsync(4 * 60_000 + 5_000);
    expect(await done).toEqual({ externalId: "media1", externalUrl: "https://instagram.example/p/1" });
    expect(ig.published()).toBe(1);
  });

  it("stops at 5 minutes by the clock when every answer is slow, and publishes nothing", async () => {
    // Each poll answers after 20 s, unless it is cut short: a count of tries would let this run for half an hour.
    const ig = instagram((init) => new Promise((resolve, reject) => {
      const t = setTimeout(() => resolve(code("IN_PROGRESS")), 20_000);
      init?.signal?.addEventListener("abort", () => { clearTimeout(t); reject(init.signal!.reason); });
    }));
    const beforePublish = vi.fn(async () => {});
    let stopped = 0;
    const done = PUBLISHERS.INSTAGRAM!({ ...reel, beforePublish }, { id: "acct", token: "t" }).catch((e: unknown) => { stopped = Date.now() - start; return e; });
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    const e = await done;
    expect(e).toBeInstanceOf(PublishRefused);
    expect((e as Error).message).toBe("The platform took too long to process the post. Try again.");
    expect(stopped).toBe(5 * 60_000);
    expect(ig.polls()).toBeGreaterThan(5);
    expect(beforePublish).not.toHaveBeenCalled();
    expect(ig.published()).toBe(0);
  });
});
