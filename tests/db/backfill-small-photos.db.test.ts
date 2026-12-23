import sharp from "sharp";
import { beforeAll, expect, it, vi } from "vitest";

const files = vi.hoisted(() => new Map<string, Buffer>());
const hook = vi.hoisted(() => ({ onRead: (async () => {}) as (key: string) => Promise<void> }));
vi.mock("@/server/storage/media", async (orig) => ({
  ...(await orig<object>()),
  putMedia: vi.fn(async (key: string, body: Uint8Array) => void files.set(key, Buffer.from(body))),
  getMediaBytes: vi.fn(async (key: string) => {
    await hook.onRead(key);
    if (!files.has(key)) throw new Error("NoSuchKey");
    return files.get(key)!;
  }),
}));

import { prisma } from "@/server/db/prisma";
import { smallKeyOf } from "@/server/storage/blur";
import { backfillSmallPhotos } from "@/scripts/backfill-small-photos";

/** The one-off that gives older library photos their small copy, on a real database and in-memory storage. */
let ws: string;
let brand: string;
let originals: Map<string, Buffer>;
const k = (name: string) => `${ws}/${brand}/${name}`;
type Entry = { key: string; title: string; blur?: string; smallKey?: string };
const uploads = async () => (await prisma.brandProfile.findUniqueOrThrow({ where: { brandId: brand } })).uploads as Entry[];
const run = (apply: boolean) => backfillSmallPhotos({ apply }, () => {});
const noisy = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: "#888", noise: { type: "gaussian", mean: 128, sigma: 30 } } });

beforeAll(async () => {
  ws = (await prisma.workspace.create({ data: { name: "W", slug: "w-backfill" } })).id;
  brand = (await prisma.brand.create({ data: { workspaceId: ws, slug: "b", displayName: "B" } })).id;
  files.set(k("big.jpg"), await noisy(1600, 1200).jpeg().toBuffer());
  files.set(k("big2.png"), await noisy(900, 900).png().toBuffer());
  files.set(k("tiny.jpg"), await sharp({ create: { width: 200, height: 200, channels: 3, background: "#a51" } }).jpeg().toBuffer());
  files.set(k("broken.jpg"), Buffer.alloc(60_000, 1));
  files.set(k("odd.jpeg"), await noisy(1600, 1200).jpeg().toBuffer());
  files.set("other/brand/x.jpg", await noisy(1600, 1200).jpeg().toBuffer());
  files.set(k("gone.jpg"), await noisy(1600, 1200).jpeg().toBuffer());
  originals = new Map([...files].map(([key, b]) => [key, Buffer.from(b)]));
  const names = ["big.jpg", "big2.png", "tiny.jpg", "broken.jpg", "odd.jpeg", "lost.jpg", "gone.jpg"].map(k);
  await prisma.brandProfile.create({
    data: { workspaceId: ws, brandId: brand, uploads: [...names, "other/brand/x.jpg"].map((key) => ({ key, title: key.split("/").at(-1)!, addedAt: "2026-01-01" })) },
  });
});

it("a dry run counts and writes nothing", async () => {
  const before = await uploads();
  expect(await run(false)).toMatchObject({ photos: 8, missing: 6, odd: 2, copied: 0, failed: 0 });
  expect(await uploads()).toEqual(before);
  expect(files.size).toBe(originals.size);
});

it("adds copies beside the originals, keeps order, and keeps an upload and a removal made meanwhile", async () => {
  hook.onRead = async (key) => {
    if (key !== k("gone.jpg")) return;
    const now = (await uploads()).filter((u) => u.key !== key);
    await prisma.brandProfile.update({ where: { brandId: brand }, data: { uploads: [...now, { key: k("new.jpg"), title: "new.jpg", addedAt: "b" }] } });
  };
  expect(await run(true)).toEqual({ photos: 8, missing: 6, copied: 2, previewOnly: 1, noPreview: 1, removed: 1, odd: 2, failed: 1 });
  hook.onRead = async () => {};
  const list = await uploads();
  expect(list.map((u) => u.title)).toEqual(["big.jpg", "big2.png", "tiny.jpg", "broken.jpg", "odd.jpeg", "lost.jpg", "x.jpg", "new.jpg"]);
  expect(list.map((u) => u.smallKey)).toEqual([smallKeyOf(k("big.jpg")), smallKeyOf(k("big2.png")), ...Array(6).fill(undefined)]);
  expect(list.map((u) => Boolean(u.blur))).toEqual([true, true, true, false, false, false, false, false]);
  // Every original is the same, byte for byte.
  for (const [key, bytes] of originals) expect(files.get(key)!.equals(bytes), key).toBe(true);
  const small = files.get(smallKeyOf(k("big.jpg")))!;
  expect((await sharp(small).metadata()).format).toBe("webp");
  expect(small.length * 2).toBeLessThanOrEqual(originals.get(k("big.jpg"))!.length);
});

it("a second run leaves finished photos alone", async () => {
  const before = await uploads();
  expect(await run(true)).toMatchObject({ copied: 0, previewOnly: 1, odd: 2 });
  expect(await uploads()).toEqual(before);
});
