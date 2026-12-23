import sharp from "sharp";
import { z } from "zod";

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

/**
 * A photo's tiny preview (20 px, upright, no metadata), shown blurred while the photo itself loads. None for a picture
 * that can't be read, is over 25 megapixels (a 24-megapixel phone photo fits) or takes over 2 seconds: a photo is never
 * refused for it.
 * ponytail: one at a time per process, as one odd file of a few MB can take hundreds of MB to decode; a small pool if
 * uploads ever wait on it.
 */
let last: Promise<unknown> = Promise.resolve();
export function blurOf(bytes: Uint8Array): Promise<string | undefined> {
  const mine = last.then(() => make(bytes));
  last = mine;
  return mine;
}

async function make(bytes: Uint8Array): Promise<string | undefined> {
  try {
    const tiny = await sharp(bytes, { limitInputPixels: 25_000_000, sequentialRead: true })
      .rotate()
      .resize(20, 20, { fit: "inside" })
      .webp({ quality: 50 })
      .timeout({ seconds: 2 })
      .toBuffer();
    return StoredBlur.parse(`data:image/webp;base64,${tiny.toString("base64")}`);
  } catch {
    return undefined;
  }
}
