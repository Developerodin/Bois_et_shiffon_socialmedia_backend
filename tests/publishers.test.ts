import { afterEach, describe, expect, it, vi } from "vitest";
import { createPinterestBoard, pinterestBoards, PUBLISHERS, PublishRefused } from "@/server/integrations/publishers";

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
    await expect(createPinterestBoard("tok", { name: "K", privacy: "PUBLIC" })).rejects.toThrow(new PublishRefused("403 Apps with Trial access may not create boards"));
  });
});
