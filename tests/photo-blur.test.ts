import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ profile: vi.fn(), execute: vi.fn<(...args: unknown[]) => Promise<number>>(async () => 1), put: vi.fn(async () => {}), fetchBytes: vi.fn() }));
vi.mock("@/server/api/brand-route", () => ({ authorizeBrandRoute: vi.fn(async () => ({ userId: "u1", workspaceId: "w1", brandId: "b1" })) }));
vi.mock("@/server/auth/rate-limit", () => ({ hitRateLimit: vi.fn(async () => ({ allowed: true, count: 1 })) }));
vi.mock("@/server/db/prisma", () => ({ prisma: { brandProfile: { findFirst: m.profile }, $executeRaw: m.execute } }));
vi.mock("@/server/storage/media", async (orig) => ({ ...(await orig<object>()), putMedia: m.put, signedMediaUrl: vi.fn(async (k: string) => `https://s/${k}`) }));
vi.mock("@/server/research/crawl", async (orig) => ({ ...(await orig<object>()), safeFetch: vi.fn(async () => ({ status: 404, contentType: "", body: "", url: "" })), safeFetchBytes: m.fetchBytes }));

import { POST } from "@/app/api/v1/workspaces/[workspaceId]/brands/[brandId]/media/route";
import { brandUploads, productPhotos } from "@/server/content/knowledge";
import { BrandAssets, collectBrandAssets } from "@/server/research/brand-assets";
import type { CrawledPage } from "@/server/research/crawl";
import { BLUR_MAX, blurOf, StoredBlur } from "@/server/storage/blur";
import { libraryPhotos, type BrandAssetsView } from "@/shared";

const flat = (width: number, height: number, background = "#c84") => sharp({ create: { width, height, channels: 3, background } });
const decode = (blur: string) => Buffer.from(blur.split(",")[1]!, "base64");
const GOOD = "data:image/webp;base64,UklGRg==";
/** Starts like a JPEG (so the upload takes it) and is nothing after that. */
const BROKEN = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

beforeEach(() => {
  vi.clearAllMocks();
  m.profile.mockResolvedValue({ uploads: [], assets: null });
});

describe("blurOf", () => {
  it("makes a 20 px WebP data link under the cap, whatever the picture holds", async () => {
    const noise = await sharp({ create: { width: 800, height: 800, channels: 3, background: "#888", noise: { type: "gaussian", mean: 128, sigma: 80 } } }).png().toBuffer();
    for (const bytes of [await flat(1200, 900).jpeg().toBuffer(), noise]) {
      const blur = (await blurOf(bytes))!;
      expect(blur).toMatch(/^data:image\/webp;base64,/);
      expect(blur.length).toBeLessThanOrEqual(BLUR_MAX);
      expect(StoredBlur.parse(blur)).toBe(blur);
      const meta = await sharp(decode(blur)).metadata();
      expect(Math.max(meta.width!, meta.height!)).toBe(20);
    }
  });

  it("stands the way the picture does and carries none of its metadata", async () => {
    const turned = await flat(400, 200).withMetadata({ orientation: 6, exif: { IFD0: { Copyright: "someone" } } }).jpeg().toBuffer();
    const meta = await sharp(decode((await blurOf(turned))!)).metadata();
    expect([meta.width, meta.height]).toEqual([10, 20]);
    expect([meta.exif, meta.icc, meta.orientation]).toEqual([undefined, undefined, undefined]);
  });

  it("gives none for a broken, cut-off or oversized picture, and never throws", async () => {
    expect(await blurOf(BROKEN)).toBeUndefined();
    expect(await blurOf(new Uint8Array())).toBeUndefined();
    expect(await blurOf(await flat(8000, 5100).png().toBuffer())).toBeUndefined();
  });

  it("takes a 24-megapixel phone photo, not a larger one", async () => {
    expect(await blurOf(await flat(6000, 4000).jpeg().toBuffer())).toBeDefined();
    expect(await blurOf(await flat(6000, 4400).jpeg().toBuffer())).toBeUndefined();
  });

  it("makes one at a time, and a broken one doesn't stop those behind it", async () => {
    const good = await flat(300, 200).jpeg().toBuffer();
    const done: number[] = [];
    const all = await Promise.all([await flat(6000, 4000).jpeg().toBuffer(), BROKEN, good].map((b, i) => blurOf(b).then((r) => (done.push(i), !!r))));
    expect(done).toEqual([0, 1, 2]);
    expect(all).toEqual([true, false, true]);
  });
});

describe("a stored preview", () => {
  const bad = ["https://evil.example/x.webp", "data:image/svg+xml;base64,AAAA", "data:text/html;base64,AAAA", `${GOOD}" onload="x`, `data:image/webp;base64,${"A".repeat(BLUR_MAX)}`, "", 7, null, { a: 1 }];

  it("that isn't ours is read as none, and the photo stays", () => {
    for (const blur of bad) {
      expect(brandUploads([{ key: "k", title: "t", addedAt: "a", blur }, { key: "k2", title: "t", addedAt: "a", blur: GOOD }]), String(blur)).toEqual([
        { key: "k", title: "t", addedAt: "a", blur: undefined }, { key: "k2", title: "t", addedAt: "a", blur: GOOD },
      ]);
      expect(BrandAssets.shape.products.parse([{ title: "t", kind: null, url: "u", imageKey: "k", blur }])[0]!.blur).toBeUndefined();
    }
  });

  it("may be missing: photos stored before previews stay valid", () => {
    expect(brandUploads([{ key: "k", title: "t", addedAt: "a" }])).toHaveLength(1);
    expect(BrandAssets.shape.products.safeParse([{ title: "t", kind: null, url: "u", imageKey: "k" }]).success).toBe(true);
  });

  it("reaches the library's photos, and never the photo list the writers and reels read", async () => {
    const view = {
      assets: { products: [{ title: "Chair", kind: null, url: "u", image: { key: "k1", url: "s1", blur: GOOD } }] },
      uploads: [{ title: "Photo", addedAt: "a", image: { key: "k2", url: "s2", blur: GOOD } }],
    } as unknown as BrandAssetsView;
    const lib = libraryPhotos(view);
    expect([lib.website[0]!.blur, lib.uploads[0]!.blur]).toEqual([GOOD, GOOD]);

    m.profile.mockResolvedValue({ assets: { products: [{ title: "Chair", kind: null, url: "u", imageKey: "k1", blur: GOOD }] }, uploads: [{ key: "k2", title: "Photo", addedAt: "a", blur: GOOD }] });
    expect(await productPhotos("w1", "b1")).toStrictEqual([{ key: "k1", title: "Chair", url: "u" }, { key: "k2", title: "Photo", url: null }]);
  });
});

describe("POST media", () => {
  const send = async (bytes: Uint8Array, fields: Record<string, string> = { library: "1" }) => {
    const form = new FormData();
    form.append("file", new File([new Uint8Array(bytes)], "a.jpg"));
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    // A Request built from a FormData has no Content-Length here; fetch always sends one.
    const request = new Request("http://x", { method: "POST", body: form });
    request.headers.set("content-length", String(bytes.length + 500));
    return POST(request, { params: Promise.resolve({ workspaceId: "w1", brandId: "b1" }) });
  };
  const entry = () => JSON.parse(m.execute.mock.calls[0]![1] as string)[0];

  it("stores the preview in the photo's own entry", async () => {
    expect((await send(await flat(300, 200).jpeg().toBuffer())).status).toBe(201);
    expect(entry()).toEqual({ key: expect.stringMatching(/^w1\/b1\/.+\.jpg$/), title: "Photo", addedAt: expect.any(String), blur: expect.stringMatching(/^data:image\/webp;base64,/) });
  });

  it("still adds the photo when no preview can be made", async () => {
    expect((await send(BROKEN)).status).toBe(201);
    expect(m.put).toHaveBeenCalledTimes(1);
    expect(Object.keys(entry())).toEqual(["key", "title", "addedAt"]);
  });

  it("takes no preview from the sender", async () => {
    expect((await send(BROKEN, { library: "1", blur: GOOD })).status).toBe(201);
    expect(entry()).not.toHaveProperty("blur");
  });
});

describe("collectBrandAssets", () => {
  const scope = { workspaceId: "w1", brandId: "b1" };
  const page = (images: string[]) =>
    [{ url: "https://shop.example/", assets: { logos: [], inlineLogos: [], icons: [], cssColors: [], themeColor: null, fonts: [], stylesheets: [], siteName: null, products: images.map((image, i) => ({ title: `P${i}`, url: `https://shop.example/${i}`, image })) } }] as unknown as CrawledPage[];

  it("stores a preview with each product photo, and none where the photo failed", async () => {
    const jpg = await flat(300, 200).jpeg().toBuffer();
    m.fetchBytes.mockImplementation(async (url: string) => ({ status: 200, truncated: false, bytes: url.endsWith("bad.jpg") ? BROKEN : jpg }));
    const assets = await collectBrandAssets(scope, "https://shop.example", page(["https://shop.example/ok.jpg", "https://shop.example/bad.jpg"]), "run1");
    expect(assets!.products.map((p) => [Boolean(p.imageKey), Boolean(p.blur)])).toEqual([[true, true], [false, false]]);
    expect(StoredBlur.parse(assets!.products[0]!.blur)).toBe(assets!.products[0]!.blur);
  });

  it("keeps the last run's previews when this run finds no products", async () => {
    const products = [{ title: "Chair", kind: null, url: "u", imageKey: "k1", blur: GOOD }];
    m.profile.mockResolvedValue({ assets: { collectedAt: "a", logo: null, colors: [], fonts: [], products } });
    const pages = page([]);
    pages[0]!.assets!.themeColor = "#c84010";
    expect((await collectBrandAssets(scope, "https://shop.example", pages, "run2"))!.products).toEqual(products);
  });
});
