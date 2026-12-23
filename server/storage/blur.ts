import sharp, { type Sharp } from "sharp";
import { z } from "zod";
import { putMedia } from "@/server/storage/media";

/** Longest preview kept, in characters: it sits in the brand's photo JSON and goes out with every library read. */
export const BLUR_MAX = 700;

/**
 * A stored preview, checked again on the way out. Anything but our own small data link reads as none, so one odd value
 * never hides the photo it belongs to.
 */
export const StoredBlur = z
  .string()
  .max(BLUR_MAX)
  .regex(/^data:image\/(webp|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/)
  .optional()
  .catch(undefined);

/** Where a photo's small copy sits: beside it. No post can use a .webp key (ownMediaKey), so a copy is never published. */
export const smallKeyOf = (key: string) => key.replace(/\.(jpg|png)$/, "-small.webp");
/** A stored small copy's key; anything odd reads as none. Whether it is that photo's own is checked where it is signed. */
export const StoredSmallKey = z.string().max(300).optional().catch(undefined);

/**
 * A photo's tiny preview (`blur`: 20 px, shown blurred while the photo itself loads) and its `small` copy for the
 * library's tiles, both upright and without metadata. None for a picture that can't be read, is over 25 megapixels (a
 * 24-megapixel phone photo fits) or takes over 2 seconds: a photo is never refused for them.
 * The copy covers 560 x 700: a 4:5 tile is 153 to 173 px wide on phones (3x) and up to about 290 px on a 1920 px screen.
 * ponytail: one at a time per process, as one odd file of a few MB can take hundreds of MB to decode; a small pool if
 * uploads ever wait on it.
 */
let last: Promise<unknown> = Promise.resolve();
type Previews = { blur?: string; small?: Buffer };
export function previewsOf(bytes: Uint8Array, withSmall = true): Promise<Previews> {
  const mine = last.then(() => make(bytes, withSmall));
  last = mine;
  return mine;
}
export const blurOf = async (bytes: Uint8Array) => (await previewsOf(bytes, false)).blur;

async function make(bytes: Uint8Array, withSmall: boolean): Promise<Previews> {
  try {
    // Decoded once, to the copy's size; both are made from those pixels.
    const { data, info } = await sharp(bytes, { limitInputPixels: 25_000_000, sequentialRead: true })
      .rotate()
      .resize(560, 700, { fit: "outside", withoutEnlargement: true })
      .timeout({ seconds: 2 })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const pixels = () => sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } });
    const tiny = await pixels().resize(20, 20, { fit: "inside" }).webp({ quality: 50 }).toBuffer();
    return { blur: StoredBlur.parse(`data:image/webp;base64,${tiny.toString("base64")}`), small: withSmall ? await smallOf(pixels(), bytes.length) : undefined };
  } catch {
    return {};
  }
}

/** The copy, when it is worth a second file: the photo is 50 KB or more and the copy at most half of it. */
async function smallOf(pixels: Sharp, size: number) {
  if (size < 50_000) return undefined;
  const small = await pixels.webp({ quality: 75 }).timeout({ seconds: 2 }).toBuffer().catch(() => null);
  return small && small.length * 2 <= size ? small : undefined;
}

/**
 * The previews of the library photo stored under `key`, its small copy put beside it. Never throws: what fails, or
 * takes storage over 5 seconds, is left out.
 */
export async function storePreviews(bytes: Uint8Array, key: string): Promise<{ blur?: string; smallKey?: string }> {
  const { blur, small } = await previewsOf(bytes);
  if (!small) return { blur };
  const smallKey = smallKeyOf(key);
  return putMedia(smallKey, small, "image/webp", AbortSignal.timeout(5000)).then(() => ({ blur, smallKey }), () => ({ blur }));
}
