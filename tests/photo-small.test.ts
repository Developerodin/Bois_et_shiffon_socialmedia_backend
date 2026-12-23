import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  profile: vi.fn(), brand: vi.fn(), execute: vi.fn<(...args: unknown[]) => Promise<number>>(async () => 1),
  put: vi.fn<(key: string, body: Uint8Array, type: string, signal?: AbortSignal) => Promise<void>>(), sign: vi.fn(async (k: string) => `https://s/${k}`), fetchBytes: vi.fn(), decoded: vi.fn(),
}));
vi.mock("sharp", async (orig) => {
  const { default: real } = await orig<{ default: typeof sharp }>();
  // Counts the pictures decoded from a file's bytes, not the work on pixels already decoded.
  const counted = (input: never, options?: { raw?: unknown }) => (options?.raw || (input as { create?: unknown })?.create ? null : m.decoded(input), real(input, options as never));
  return { default: Object.assign(counted, real) };
});
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: vi.fn(async () => ({ userId: "u1", workspaceId: "w1", brandId: "b1" })) }));
vi.mock("@/server/auth/rate-limit", () => ({ hitRateLimit: vi.fn(async () => ({ allowed: true, count: 1 })) }));
vi.mock("@/server/db/prisma", () => ({ prisma: { brand: { findFirstOrThrow: m.brand }, brandProfile: { findFirst: m.profile }, $executeRaw: m.execute } }));
vi.mock("@/server/storage/media", async (orig) => ({ ...(await orig<object>()), putMedia: m.put, signedMediaUrl: m.sign }));
vi.mock("@/server/research/crawl", async (orig) => ({ ...(await orig<object>()), safeFetch: vi.fn(async () => ({ status: 404, contentType: "", body: "", url: "" })), safeFetchBytes: m.fetchBytes }));

import { GET } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/assets/route";
import { POST } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/media/route";
import { brandUploads, productPhotos } from "@/server/content/knowledge";
import { BrandAssets, collectBrandAssets, storeImage } from "@/server/research/brand-assets";
import type { CrawledPage } from "@/server/research/crawl";
import { ownMediaKey } from "@/server/services/publishing";
import { previewsOf, smallKeyOf, storePreviews } from "@/server/storage/blur";
import { libraryPhotos, type BrandAssetsView } from "@/shared";

/** The small stored copies of library photos (`smallKey`), next to the tiny previews (photo-blur.test.ts). */
const scope = { workspaceId: "w1", brandId: "b1" };
const params = { params: Promise.resolve(scope) };
/** A picture that doesn't compress to nothing, as a flat colour does. */
const noisy = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: "#888", noise: { type: "gaussian", mean: 128, sigma: 30 } } });
const big = () => noisy(1600, 1200).jpeg({ quality: 95 }).toBuffer();
const BROKEN = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const small = async (bytes: Uint8Array) => (await previewsOf(bytes)).small;

beforeEach(() => {
  vi.clearAllMocks();
  m.put.mockResolvedValue(undefined);
  m.profile.mockResolvedValue({ uploads: [], assets: null });
});

describe("the small copy", () => {
  it("covers a 560 by 700 tile, whichever way the picture lies, and is well under the original", async () => {
    for (const [w, h, want] of [[1600, 1200, [933, 700]], [1200, 1600, [560, 747]], [1500, 1500, [700, 700]]] as const) {
      const bytes = await noisy(w, h).jpeg({ quality: 95 }).toBuffer();
      const copy = (await small(bytes))!;
      const meta = await sharp(copy).metadata();
      expect([meta.format, meta.width, meta.height]).toEqual(["webp", ...want]);
      expect(copy.length).toBeLessThan(bytes.length / 2);
    }
  });

  it("stands the way the picture does and carries none of its metadata", async () => {
    const turned = await noisy(1600, 1200).withMetadata({ orientation: 6, exif: { IFD0: { Copyright: "someone" } } }).jpeg({ quality: 95 }).toBuffer();
    const meta = await sharp((await small(turned))!).metadata();
    expect([meta.width, meta.height]).toEqual([560, 747]);
    expect([meta.exif, meta.icc, meta.orientation]).toEqual([undefined, undefined, undefined]);
  });

  it("keeps a transparent picture transparent, and a grey one grey", async () => {
    const hole = await sharp({ create: { width: 700, height: 700, channels: 4, background: "#fff" } }).png().toBuffer();
    const cut = await noisy(1400, 1400).ensureAlpha().composite([{ input: hole, left: 0, top: 0, blend: "dest-out" }]).png().toBuffer();
    const { data, info } = await sharp((await small(cut))!).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const alpha = (x: number, y: number) => data[(y * info.width + x) * info.channels + 3];
    expect([alpha(100, 100), alpha(600, 600)]).toEqual([0, 255]);

    const grey = await sharp((await small(await noisy(1600, 1200).greyscale().png().toBuffer()))!).raw().toBuffer({ resolveWithObject: true });
    for (let i = 0; i < 3000; i += 3) expect(Math.abs(grey.data[i]! - grey.data[i + 1]!)).toBeLessThan(8);
  });

  it("isn't made for a small picture, nor kept when it saves too little, and nothing is enlarged", async () => {
    expect(await small(await noisy(200, 150).jpeg().toBuffer())).toBeUndefined();
    expect(await small(await noisy(900, 700).webp({ quality: 60 }).toBuffer())).toBeUndefined();
    const meta = await sharp((await small(await noisy(400, 300).png().toBuffer()))!).metadata();
    expect([meta.width, meta.height]).toEqual([400, 300]);
  });

  it("isn't made for a broken, empty or oversized picture, and never throws", async () => {
    for (const bytes of [BROKEN, new Uint8Array(), new Uint8Array(200_000), await sharp({ create: { width: 8000, height: 5100, channels: 3, background: "#c84" } }).png().toBuffer()]) expect(await previewsOf(bytes)).toEqual({});
  });

  it("comes with the tiny preview from one decode, also when two are asked for at once", async () => {
    const bytes = await big();
    m.decoded.mockClear();
    const both = await Promise.all([previewsOf(bytes), previewsOf(bytes)]);
    for (const p of both) expect([typeof p.blur, Boolean(p.small)]).toEqual(["string", true]);
    expect(m.decoded).toHaveBeenCalledTimes(2);
  });

  it("is stored beside its photo under a name no post can use", async () => {
    const made = await storePreviews(await big(), "w1/b1/abc.jpg");
    expect(made).toEqual({ blur: expect.stringMatching(/^data:image\/webp/), smallKey: "w1/b1/abc-small.webp" });
    expect(m.put.mock.calls.map(([key, , type]) => [key, type])).toEqual([["w1/b1/abc-small.webp", "image/webp"]]);
    expect([ownMediaKey(scope, "w1/b1/abc.jpg"), ownMediaKey(scope, made.smallKey!)]).toEqual([true, false]);
  });

  it("is given up on after 5 s when storage never answers", async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const limit = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(20));
    m.put.mockImplementation((_k, _b, _t, signal) => new Promise((_, no) => signal?.addEventListener("abort", () => no(signal.reason))));
    const got = await storePreviews(await big(), "w1/b1/abc.jpg");
    expect(limit).toHaveBeenCalledWith(5000);
    limit.mockRestore();
    expect(got.smallKey).toBeUndefined();
    expect(got.blur).toBeDefined();
  });

  it("that can't be stored is left out, and the preview stays", async () => {
    m.put.mockRejectedValue(new Error("storage down"));
    const made = await storePreviews(await big(), "w1/b1/abc.jpg");
    expect(made.blur).toMatch(/^data:image\/webp/);
    expect(made.smallKey).toBeUndefined();
  });
});

describe("POST media", () => {
  const send = async (bytes: Uint8Array, fields: Record<string, string> = { library: "1" }) => {
    const form = new FormData();
    form.append("file", new File([new Uint8Array(bytes)], "a.jpg"));
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    const request = new Request("http://x", { method: "POST", body: form });
    request.headers.set("content-length", String(bytes.length + 500));
    return POST(request, params);
  };
  const entry = (n = 0) => JSON.parse(m.execute.mock.calls[n]![1] as string)[0];

  it("keeps the copy's key in the photo's own entry, and answers with the full picture as before", async () => {
    const res = await send(await big());
    expect(res.status).toBe(201);
    const { key, ...rest } = await res.json();
    expect(rest).toEqual({ previewUrl: `https://s/${key}` });
    expect(entry()).toMatchObject({ key, smallKey: smallKeyOf(key) });
    expect(m.put.mock.calls.map(([k]) => k).sort()).toEqual([key, smallKeyOf(key)].sort());
  });

  it("still adds the photo when the copy can't be stored", async () => {
    m.put.mockImplementation(async (key) => { if (key.endsWith("-small.webp")) throw new Error("storage down"); });
    expect((await send(await big())).status).toBe(201);
    expect(Object.keys(entry())).toEqual(["key", "title", "addedAt", "blur"]);
  });

  it("takes no copy's key from the sender, and makes none outside the library", async () => {
    expect((await send(BROKEN, { library: "1", smallKey: "w1/b1/x-small.webp" })).status).toBe(201);
    expect(entry()).not.toHaveProperty("smallKey");
    m.put.mockClear();
    expect((await send(await big(), {})).status).toBe(201);
    expect(m.put).toHaveBeenCalledTimes(1);
  });

  it("two at once each get their own", async () => {
    const bytes = await big();
    await Promise.all([send(bytes), send(bytes)]);
    const [a, b] = [entry(0), entry(1)];
    expect([a.smallKey, b.smallKey]).toEqual([smallKeyOf(a.key), smallKeyOf(b.key)]);
    expect(a.smallKey).not.toBe(b.smallKey);
  });
});

describe("Research", () => {
  const page = (image: string) =>
    [{ url: "https://shop.example/", assets: { logos: [], inlineLogos: [], icons: [], cssColors: [], themeColor: null, fonts: [], stylesheets: [], siteName: null, products: [{ title: "P", url: "https://shop.example/p", image }] } }] as unknown as CrawledPage[];

  it("stores a copy with a website product's photo, in the same place at the next run", async () => {
    m.fetchBytes.mockResolvedValue({ status: 200, truncated: false, bytes: await big() });
    const [one, two] = [await collectBrandAssets(scope, "https://shop.example", page("https://shop.example/1.jpg"), "run1"), await collectBrandAssets(scope, "https://shop.example", page("https://shop.example/2.jpg"), "run2")];
    const p = one!.products[0]!;
    expect(p.smallKey).toBe(smallKeyOf(p.imageKey!));
    expect(two!.products[0]!.smallKey).toBe(p.smallKey);
  });

  it("makes none for a logo or a catalogue picture a post imports: neither is in the library", async () => {
    m.fetchBytes.mockResolvedValue({ status: 200, truncated: false, bytes: await big() });
    await storeImage(scope, "https://shop.example/l.png", "brand-logo", "png", undefined, true);
    await storeImage(scope, "https://shop.example/c.jpg", "catalog-1", "jpeg", undefined, true);
    expect(m.put.mock.calls.map(([k]) => k).filter((k) => k.includes("-small"))).toEqual([]);
    expect(m.put).toHaveBeenCalledTimes(2);
  });
});

describe("the library view", () => {
  const read = async (uploads: object[], products: object[] = []) => {
    m.brand.mockResolvedValue({ displayName: "B", profile: { websiteUrl: null, uploads, assets: { collectedAt: "a", logo: null, colors: [], fonts: [], products } } });
    return (await (await GET(new Request("http://x"), params)).json()) as BrandAssetsView;
  };
  const upload = (over: object = {}) => ({ key: "w1/b1/a.jpg", title: "A", addedAt: "a", ...over });
  const product = (over: object = {}) => ({ title: "P", kind: null, url: "u", imageKey: "w1/b1/p.jpg", ...over });

  it("signs the copy beside the full picture, for uploads and website photos", async () => {
    const lib = libraryPhotos(await read([upload({ smallKey: "w1/b1/a-small.webp" })], [product({ smallKey: "w1/b1/p-small.webp" })]));
    expect(lib.uploads[0]).toMatchObject({ key: "w1/b1/a.jpg", url: "https://s/w1/b1/a.jpg", smallUrl: "https://s/w1/b1/a-small.webp" });
    expect(lib.website[0]).toMatchObject({ key: "w1/b1/p.jpg", url: "https://s/w1/b1/p.jpg", smallUrl: "https://s/w1/b1/p-small.webp" });
  });

  it("never signs a key that isn't that photo's own copy, and the photo stays", async () => {
    const bad = ["w2/b1/a-small.webp", "w1/b2/a-small.webp", "w1/b1/other-small.webp", "w1/b1/../b2/a-small.webp", "https://evil.example/a-small.webp", "", "x".repeat(5000), 7, null, { a: 1 }];
    for (const smallKey of bad) {
      m.sign.mockClear();
      const lib = libraryPhotos(await read([upload({ smallKey })], [product({ smallKey })]));
      expect([lib.uploads[0]!.url, lib.website[0]!.url], String(smallKey)).toEqual(["https://s/w1/b1/a.jpg", "https://s/w1/b1/p.jpg"]);
      expect([lib.uploads[0], lib.website[0]].some((p) => "smallUrl" in p! && p.smallUrl !== undefined), String(smallKey)).toBe(false);
      expect(m.sign.mock.calls.map(([k]) => k).sort()).toEqual(["w1/b1/a.jpg", "w1/b1/p.jpg"]);
    }
  });

  it("gives an older photo no copy", async () => {
    const view = await read([upload()], [product()]);
    expect([view.uploads[0]!.image, view.assets!.products[0]!.image]).toEqual([{ key: "w1/b1/a.jpg", url: "https://s/w1/b1/a.jpg" }, { key: "w1/b1/p.jpg", url: "https://s/w1/b1/p.jpg" }]);
  });

  it("the photo list the writers, reels and posts read holds the full picture only", async () => {
    const smallKey = "w1/b1/a-small.webp";
    expect(brandUploads([upload({ smallKey })])[0]!.smallKey).toBe(smallKey);
    expect(BrandAssets.shape.products.parse([product({ smallKey })])[0]!.smallKey).toBe(smallKey);
    m.profile.mockResolvedValue({ assets: { products: [product({ smallKey })] }, uploads: [upload({ smallKey })] });
    expect(await productPhotos("w1", "b1")).toStrictEqual([{ key: "w1/b1/p.jpg", title: "P", url: "u" }, { key: "w1/b1/a.jpg", title: "A", url: null }]);
  });
});
