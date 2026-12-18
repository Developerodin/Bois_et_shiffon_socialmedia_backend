import { beforeEach, describe, expect, it, vi } from "vitest";
import { CAPTION_LIMITS, CHANNEL_IMAGES, captionMaxFor, countedHashtags, hashtagCount, reelPostProblem, writtenPostProblem } from "@/shared";

const db = vi.hoisted(() => {
  const d = {
    contentItem: { create: vi.fn(), findFirst: vi.fn() },
    contentVersion: { create: vi.fn() },
    auditEvent: { create: vi.fn() },
    mediaUpload: { findFirst: vi.fn() },
    $executeRaw: vi.fn(async () => 0),
    $transaction: vi.fn(),
  };
  d.$transaction.mockImplementation(async (fn: (tx: typeof d) => unknown) => fn(d));
  return d;
});
const m = vi.hoisted(() => ({ run: vi.fn(), allowed: vi.fn(), products: vi.fn() }));

vi.mock("@/server/db/prisma", () => ({ prisma: db }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: vi.fn(async () => ({ workspaceId: "w1", brandId: "b1", userId: "u1" })) }));
vi.mock("@/server/agents/engine", () => ({ startAgentRun: m.run, NothingToDoError: class extends Error {} }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));
vi.mock("@/server/content/knowledge", () => ({ productIdsForPhotos: m.products, liveOfferFor: vi.fn(async () => null), offerStated: vi.fn(async () => null) }));
vi.mock("@/server/catalog/linked", () => ({ linkedProducts: vi.fn(async () => []) }));
vi.mock("@/server/services/publishing", async (orig) => ({ ...(await orig<object>()), postAiAllowed: m.allowed }));

import { POST } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/content/route";
import { createWrittenPost, publishRequirements } from "@/server/services/publishing";

const RID = "0b9c3a4e-1f2d-4c5b-8a7e-6d5c4b3a2f10";
const post = (b: object) => POST(new Request("http://x", { method: "POST", body: JSON.stringify(b) }), { params: Promise.resolve({ workspaceId: "w1", brandId: "b1" }) });

const rows: { id: string; channel: string; status: string; title: string; productIds?: string[]; brief: { requestId?: string } }[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  rows.length = 0;
  m.allowed.mockResolvedValue(true);
  m.run.mockResolvedValue(null);
  m.products.mockImplementation((async (_w: string, _b: string, keys: string[]) => (keys.length ? ["p1"] : [])) as never);
  db.mediaUpload.findFirst.mockResolvedValue({ id: "up1" });
  db.contentItem.create.mockImplementation(async ({ data }: { data: (typeof rows)[number] }) => {
    const row = { ...data, id: `i${rows.length + 1}` };
    rows.push(row);
    return row;
  });
  db.contentItem.findFirst.mockImplementation(async ({ where }: { where: { channel: { in: string[] }; brief: { equals: string } } }) =>
    rows.find((r) => r.brief.requestId === where.brief.equals && where.channel.in.includes(r.channel)) ?? null,
  );
});

describe("writtenPostProblem (shared by the route and New post)", () => {
  const ok = { text: "Hello", photos: 0 };
  it("X takes past 280, up to the 5,000 a draft stores", () => {
    for (const n of [280, 281, 5000]) expect(writtenPostProblem("X_POST", { ...ok, text: "a".repeat(n) })).toBeNull();
    expect(writtenPostProblem("X_POST", { ...ok, text: "a".repeat(5001) })).toBe("The text takes 5000 characters at most.");
    // Counted trimmed, as saved.
    expect(writtenPostProblem("X_POST", { ...ok, text: ` ${"a".repeat(5000)} ` })).toBeNull();
  });
  it("each channel's text limit", () => {
    expect(captionMaxFor("THREADS_POST")).toBe(500);
    expect(captionMaxFor("LINKEDIN_POST")).toBe(3000);
    // Facebook never inherits Instagram's 2,200: only the storage cap applies (its own levels are advice).
    expect(captionMaxFor("FACEBOOK_POST")).toBe(5000);
    expect(writtenPostProblem("FACEBOOK_POST", { ...ok, text: "a".repeat(3000) })).toBeNull();
    expect(captionMaxFor("PINTEREST_PIN")).toBe(CAPTION_LIMITS.pinDescriptionMax);
    expect(writtenPostProblem("THREADS_POST", { ...ok, text: "a".repeat(501) })).toMatch(/500/);
  });
  it("needs text", () => expect(writtenPostProblem("FACEBOOK_POST", { ...ok, text: "  " })).toMatch(/Write/));
  it("as many images as the channel takes: Threads and LinkedIn 10, X 4, a pin 5", () => {
    for (const [c, most] of [["THREADS_POST", 10], ["LINKEDIN_POST", 10], ["X_POST", 4], ["PINTEREST_PIN", 5]] as const) {
      const post = { ...ok, pinTitle: "Oak" };
      expect(writtenPostProblem(c, { ...post, photos: most })).toBeNull();
      expect(writtenPostProblem(c, { ...post, photos: most + 1 })).toBe(`This channel takes ${most} images at most.`);
    }
  });
  it("Facebook takes up to 10", () => {
    for (const photos of [0, 1, 10]) expect(writtenPostProblem("FACEBOOK_POST", { ...ok, photos })).toBeNull();
    expect(writtenPostProblem("FACEBOOK_POST", { ...ok, photos: 11 })).toBe("This channel takes 10 images at most.");
  });
  it("a pin needs a title, an image and an https link if any", () => {
    const pin = { text: "Desc", pinTitle: "Title", photos: 1 };
    expect(writtenPostProblem("PINTEREST_PIN", pin)).toBeNull();
    expect(writtenPostProblem("PINTEREST_PIN", { ...pin, pinTitle: " " })).toMatch(/title/);
    expect(writtenPostProblem("PINTEREST_PIN", { ...pin, pinTitle: "a".repeat(101) })).toMatch(/100/);
    expect(writtenPostProblem("PINTEREST_PIN", { ...pin, photos: 0 })).toMatch(/image/);
    expect(writtenPostProblem("PINTEREST_PIN", { ...pin, pinLink: "http://shop.example/x" })).toMatch(/https/);
    expect(writtenPostProblem("PINTEREST_PIN", { ...pin, pinLink: "https://shop.example/x" })).toBeNull();
    expect(writtenPostProblem("PINTEREST_PIN", { ...pin, text: "a".repeat(501) })).toMatch(/500/);
  });
  it("the publish check reads the same image counts", () => {
    for (const [c, [min, max]] of Object.entries(CHANNEL_IMAGES)) {
      const req = publishRequirements(c as keyof typeof CHANNEL_IMAGES);
      expect([req.minImages, req.maxImages]).toEqual([min, max]);
    }
  });
});

describe("reelPostProblem and hashtagCount (shared by the route and New post)", () => {
  const ok = { text: "Oak table" };
  it("says what is wrong with the caption", () => {
    expect(reelPostProblem(ok)).toBeNull();
    expect(reelPostProblem({ ...ok, text: " \n " })).toBe("Write the reel's caption.");
    expect(reelPostProblem({ ...ok, text: ` ${"a".repeat(2200)} ` })).toBeNull();
    expect(reelPostProblem({ ...ok, text: "a".repeat(2201) })).toBe("The caption takes 2200 characters at most.");
    expect(reelPostProblem({ ...ok, text: "#a #b #c #d #e" })).toBeNull();
    expect(reelPostProblem({ ...ok, text: "#a #b #c #d #e #f" })).toBe("Instagram takes 5 hashtags at most.");
  });
  it.each([
    ["no tag", "Oak # table, n°3", [], 0],
    ["each one once, whatever its case", "#Oak #oak #OAK", ["#oak"], 1],
    ["accented letters are part of the tag", "#chêne #chene #Chêne", [], 2],
    ["the same accent typed two ways", "#che\u0302ne #ch\u00eane", [], 1],
    ["tags stuck together", "#oak#pine", [], 2],
    ["punctuation ends a tag", "(#oak), #pine. “#ash”", [], 3],
    ["a # inside a word or a link", "C#sharp https://shop.example/a#oak shop.com/#pine", [], 0],
    ["the caption's and the list's together", "New #oak", ["#pine", "ash", "#Oak"], 3],
  ])("counts %s", (_name, caption, tags, n) => expect(hashtagCount(caption, tags as string[])).toBe(n));
  it("counts the caption's only where Instagram posts it: other channels' limit is advice on the list", () => {
    const draft = { caption: "#a #b", hashtags: ["#b", "#c"] };
    expect(countedHashtags("INSTAGRAM_POST", draft)).toBe(3);
    expect(countedHashtags("INSTAGRAM_REEL", draft)).toBe(3);
    for (const channel of ["INSTAGRAM_STORY", "FACEBOOK_POST", "LINKEDIN_POST", "SOMETHING_NEW"]) expect(countedHashtags(channel, draft), channel).toBe(2);
  });
});

describe("POST content with a written post", () => {
  it("makes the post and its first version, waiting for approval: no check and no writer", async () => {
    const res = await post({ channel: "FACEBOOK_POST", text: "  New table in oak\nCome and see  ", photoKeys: ["w1/b1/a.jpg"], requestId: RID });
    expect(res.status).toBe(201);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ channel: "FACEBOOK_POST", status: "AWAITING_APPROVAL", title: "New table in oak", brief: { written: true, requestId: RID }, productIds: ["p1"] });
    expect(db.contentVersion.create).toHaveBeenCalledWith({
      data: { contentItemId: "i1", version: 1, createdBy: "u1", body: { hook: "", caption: "New table in oak\nCome and see", hashtags: [], slides: [], script: [], pinTitle: "", altText: "", photoKeys: ["w1/b1/a.jpg"], productIds: ["p1"], said: [] } },
    });
    expect(m.run).not.toHaveBeenCalled();
  });

  it("links the products of all its pictures, asked for once; ten pictures of ten products are fine", async () => {
    m.products.mockImplementation((async (_w: string, _b: string, keys: string[]) => keys.map((k) => `p-${k}`)) as never);
    expect((await post({ channel: "FACEBOOK_POST", text: "Hi", photoKeys: Array.from({ length: 10 }, (_, n) => `w1/b1/${n}.jpg`) })).status).toBe(201);
    expect(rows[0]!.productIds).toHaveLength(10);
    expect(db.contentVersion.create.mock.calls[0]![0].data.body.productIds).toEqual(rows[0]!.productIds);
    expect(m.products).toHaveBeenCalledTimes(1);
    m.products.mockReset().mockResolvedValue([]);
  });

  it("a retry with the same requestId gets the same post", async () => {
    const first = await post({ channel: "X_POST", text: "Hi", requestId: RID });
    const again = await post({ channel: "X_POST", text: "Hi", requestId: RID });
    expect(again.status).toBe(200);
    expect((await again.json()).id).toBe((await first.json()).id);
    expect(rows).toHaveLength(1);
  });

  it("a pin keeps its title and checked link; the title names it", async () => {
    const res = await post({ channel: "PINTEREST_PIN", text: "Desc", pinTitle: " Oak table ", pinLink: "https://shop.example/oak", photoKeys: ["w1/b1/a.png"] });
    expect(res.status).toBe(201);
    expect(rows[0]!.title).toBe("Oak table");
    expect(db.contentVersion.create.mock.calls[0]![0].data.body).toMatchObject({ pinTitle: "Oak table", pinLink: "https://shop.example/oak", caption: "Desc" });
  });

  it.each([
    [{ channel: "X_POST", text: "日".repeat(2501) }, /5000/],
    [{ channel: "PINTEREST_PIN", text: "Desc", pinTitle: "T" }, /image/],
    [{ channel: "X_POST", text: "Hi", photoKeys: ["a", "b", "c", "d", "e"].map((k) => `w1/b1/${k}.jpg`) }, /4 images/],
    [{ channel: "FACEBOOK_POST", text: "Hi", photoKeys: Array.from({ length: 11 }, (_, n) => `w1/b1/${n}.jpg`) }, /Invalid request/],
    [{ channel: "THREADS_POST", text: "Hi", photoKeys: ["w2/b9/a.jpg"] }, /Unknown image/],
    [{ channel: "PINTEREST_PIN", text: "Desc", pinTitle: "T", pinLink: "javascript:alert(1)", photoKeys: ["w1/b1/a.jpg"] }, /https/],
    [{ channel: "LINKEDIN_POST", text: "Hi", scheduledFor: "2020-01-01T10:00:00Z" }, /future/],
  ])("refuses %j", async (b, why) => {
    const res = await post(b);
    expect(res.status).toBe(400);
    expect((await res.json()).title).toMatch(why);
    expect(rows).toHaveLength(0);
  });

  const REEL = { channel: "INSTAGRAM_REEL", text: "  Oak, oiled by hand\nSee it in store  ", videoKey: "w1/b1/clip.mp4" };
  it("a reel from an uploaded video: the person's own, waiting for approval, no writer and no check", async () => {
    const res = await post({ ...REEL, requestId: RID });
    expect(res.status).toBe(201);
    expect(rows[0]).toMatchObject({ channel: "INSTAGRAM_REEL", status: "AWAITING_APPROVAL", title: "Oak, oiled by hand", brief: { written: true, handReel: true, requestId: RID }, productIds: [] });
    expect(rows[0]).not.toHaveProperty("studio");
    expect(db.contentVersion.create).toHaveBeenCalledWith({
      data: { contentItemId: "i1", version: 1, createdBy: "u1", body: { hook: "", caption: "Oak, oiled by hand\nSee it in store", hashtags: [], slides: [], script: [], pinTitle: "", altText: "", photoKeys: [], videoKey: "w1/b1/clip.mp4", productIds: [], said: [] } },
    });
    expect(db.mediaUpload.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { key: "w1/b1/clip.mp4", workspaceId: "w1", brandId: "b1", status: "VERIFIED", kind: "reel" } }));
    expect(m.run).not.toHaveBeenCalled();
  });

  it("an Instagram post in the person's own words: no writer; its pictures, hashtags and files as Instagram takes them", async () => {
    const own = { text: "Oak table", photoKeys: ["w1/b1/a.jpg"] };
    expect((await post({ channel: "INSTAGRAM_POST", ...own, requestId: RID })).status).toBe(201);
    expect(rows[0]).toMatchObject({ channel: "INSTAGRAM_POST", status: "AWAITING_APPROVAL", brief: { written: true, requestId: RID } });
    expect((await post({ channel: "INSTAGRAM_CAROUSEL", text: "Oak", photoKeys: ["w1/b1/a.jpg", "w1/b1/b.jpg"] })).status).toBe(201);
    expect(m.run).not.toHaveBeenCalled();
    for (const [channel, o, why] of [
      ["INSTAGRAM_POST", { photoKeys: [] }, "Instagram needs a picture."],
      ["INSTAGRAM_CAROUSEL", {}, "An Instagram carousel needs at least 2 pictures."],
      ["INSTAGRAM_POST", { text: "#a #b #c #d #e #f" }, "Instagram takes 5 hashtags at most."],
      ["INSTAGRAM_POST", { photoKeys: ["w1/b1/a.png"] }, "Instagram only accepts JPEG photos. Upload a .jpg instead."],
    ] as const) {
      const res = await post({ channel, ...own, ...o });
      expect([res.status, (await res.json()).title]).toEqual([400, why]);
    }
    expect(rows).toHaveLength(2);
  });

  it("a reel meant for Facebook too says so in its brief", async () => {
    expect((await post({ ...REEL, alsoFacebook: true })).status).toBe(201);
    expect(rows[0]).toMatchObject({ channel: "INSTAGRAM_REEL", brief: { handReel: true, alsoFacebook: true } });
  });

  it("a reel saved without its video: the same post, naming none", async () => {
    expect((await post({ ...REEL, videoKey: undefined })).status).toBe(201);
    expect(rows[0]).toMatchObject({ channel: "INSTAGRAM_REEL", status: "AWAITING_APPROVAL", brief: { written: true, handReel: true } });
    expect(db.contentVersion.create.mock.calls[0]![0].data.body).not.toHaveProperty("videoKey");
  });

  it("a reel's retry gets the same reel, even when its upload is no longer on record", async () => {
    const first = await post({ ...REEL, requestId: RID });
    db.mediaUpload.findFirst.mockResolvedValue(null);
    const again = await createWrittenPost({ workspaceId: "w1", brandId: "b1", userId: "u1", channel: "INSTAGRAM_REEL", text: "Oak", photoKeys: [], videoKey: "w1/b1/clip.mp4", requestId: RID });
    expect(again).toMatchObject({ item: { id: (await first.json()).id }, repeated: true });
    expect(rows).toHaveLength(1);
  });

  it.each([
    [{ videoKey: "" }, "Choose a video uploaded and checked for this brand"],
    [{ videoKey: null }, "Choose the reel's video."],
    [{ text: "   " }, "Write the reel's caption."],
    [{ text: "a".repeat(2201) }, "The caption takes 2200 characters at most."],
    [{ text: "a".repeat(6000) }, "The caption takes 2200 characters at most."],
    [{ text: "#a #b #c #d #e #f" }, "Instagram takes 5 hashtags at most."],
    [{ scheduledFor: "2020-01-01T10:00:00Z" }, "Pick a time in the future"],
  ])("refuses a reel with %j", async (over, why) => {
    const res = await post({ ...REEL, ...over });
    expect(res.status).toBe(400);
    const p = await res.json();
    expect([p.title, p.detail]).toContain(why);
    expect(rows).toHaveLength(0);
  });

  it("a video key on another channel's post isn't stored", async () => {
    expect((await post({ channel: "FACEBOOK_POST", text: "Hi", videoKey: "w1/b1/clip.mp4" })).status).toBe(201);
    await createWrittenPost({ workspaceId: "w1", brandId: "b1", userId: "u1", channel: "FACEBOOK_POST", text: "Hi", photoKeys: [], videoKey: "w1/b1/clip.mp4" });
    for (const [args] of db.contentVersion.create.mock.calls) expect(args.data.body).not.toHaveProperty("videoKey");
  });

  it("an Instagram post without a product is still refused (NewPostInput unchanged)", async () => {
    const res = await post({ channel: "INSTAGRAM_POST", text: "Hi" });
    expect(res.status).toBe(400);
  });
});

describe("the daily AI limit", () => {
  it("lets a person's own post through once it is spent, and refuses only what the AI would write", async () => {
    m.allowed.mockResolvedValue(false);
    expect((await post({ channel: "LINKEDIN_POST", text: "Hello" })).status).toBe(201);
    expect(m.allowed).not.toHaveBeenCalled();
    const photoKey = "w1/b1/uploads/a.jpg";
    expect((await post({ channel: "INSTAGRAM_POST", goal: "newArrival", product: { title: "Table", photoKey } })).status).toBe(429);
    expect((await post({ channel: "INSTAGRAM_STORY", goal: "newArrival", productId: "p1", requestId: RID })).status).toBe(429);
    expect(m.run).not.toHaveBeenCalled();
  });
});
