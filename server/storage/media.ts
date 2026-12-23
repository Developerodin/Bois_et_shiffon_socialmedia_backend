import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { storageSettings } from "@/server/storage/settings";
import type { TenantScope } from "@/server/tenant/scope";

/**
 * S3-compatible object storage (Neon locally, any S3 endpoint on EC2). Credentials, endpoint, region and bucket come
 * from the STORAGE_* env vars, else AWS_* (settings.ts), passed to the client explicitly so the host's AWS_* defaults (e.g. an EC2 instance
 * role) never leak in. Bucket is private (neon.ts):
 * store the key in Postgres, hand out presigned URLs on read (DEC-013).
 */
const { endpoint, region, bucket } = storageSettings();
export const MEDIA_BUCKET = bucket;

const storage = {
  endpoint,
  region,
  // Read on first use, so a missing key fails with this message instead of a signature error. Production checks them
  // at startup too (server/production-env.ts).
  credentials: async () => {
    const { accessKeyId, secretAccessKey } = storageSettings();
    if (!accessKeyId || !secretAccessKey) throw new Error("Object storage isn't set up: STORAGE_ACCESS_KEY_ID and STORAGE_SECRET_ACCESS_KEY (or the AWS_ ones) are missing");
    return { accessKeyId, secretAccessKey };
  },
};
// ponytail: one module-level client; Neon requires path-style addressing
const s3 = new S3Client({ ...storage, forcePathStyle: true });
// Presigning only: with the default checksum behaviour the SDK adds x-amz-checksum parameters the phone can't satisfy.
const presigner = new S3Client({ ...storage, forcePathStyle: true, requestChecksumCalculation: "WHEN_REQUIRED" });

const SEGMENT = /^[A-Za-z0-9_-]+$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Every object lives under workspace/brand so one brand can never address another's files. */
export function mediaKey(
  scope: Required<TenantScope>,
  fileName: string,
): string {
  if (!SEGMENT.test(scope.workspaceId) || !SEGMENT.test(scope.brandId)) {
    throw new Error("Invalid tenant scope for media key");
  }
  if (!FILE_NAME.test(fileName) || fileName.includes("..")) {
    throw new Error("Invalid media file name");
  }
  return `${scope.workspaceId}/${scope.brandId}/${fileName}`;
}

export async function putMedia(
  key: string,
  body: Uint8Array | string,
  contentType: string,
  abortSignal?: AbortSignal,
) {
  await s3.send(
    new PutObjectCommand({
      Bucket: MEDIA_BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
    { abortSignal },
  );
}

/**
 * Short-lived read URL, e.g. for Meta to fetch media at publish time. With `downloadAs` the browser saves it under that
 * name; `contentType` overrides the type storage answers with (task files: the verified one).
 */
export function signedMediaUrl(key: string, expiresInSeconds = 3600, downloadAs?: string, contentType?: string) {
  // The name goes inside a quoted header value: only plain file names, never a quote or line break.
  if (downloadAs !== undefined && !FILE_NAME.test(downloadAs)) throw new Error("Invalid download file name");
  return getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: MEDIA_BUCKET,
      Key: key,
      ...(downloadAs && { ResponseContentDisposition: `attachment; filename="${downloadAs}"` }),
      ...(contentType && { ResponseContentType: contentType }),
    }),
    { expiresIn: expiresInSeconds },
  );
}

/**
 * A URL the phone can PUT one file to. The length and type are signed, so storage refuses any other size or type
 * (a signed header the client doesn't send, or sends differently, fails the signature).
 */
export function presignedPut(key: string, contentType: string, bytes: number, expiresInSeconds: number) {
  return getSignedUrl(
    presigner,
    new PutObjectCommand({ Bucket: MEDIA_BUCKET, Key: key, ContentType: contentType, ContentLength: bytes }),
    { expiresIn: expiresInSeconds, signableHeaders: new Set(["content-type", "content-length"]) },
  );
}

export class MediaTooLarge extends Error {}

/**
 * The object as bytes, never more than maxBytes: refused up front when storage reports a bigger length, and the
 * stream stops as soon as the running count passes it (so a lying length can't make us buffer a huge file).
 */
export async function getMediaBytes(key: string, maxBytes: number) {
  const r = await s3.send(new GetObjectCommand({ Bucket: MEDIA_BUCKET, Key: key }));
  const body = r.Body as (AsyncIterable<Uint8Array> & { destroy?: () => void }) | undefined;
  if (!body) throw new Error("Empty storage response");
  if ((r.ContentLength ?? 0) > maxBytes) {
    body.destroy?.();
    throw new MediaTooLarge();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.length;
    if (total > maxBytes) {
      body.destroy?.();
      throw new MediaTooLarge();
    }
    chunks.push(chunk);
  }
  // A Buffer is a Uint8Array: no second copy of a large file.
  return Buffer.concat(chunks, total);
}

/** The object's size in bytes (HeadObject), for reading it in ranges. */
export async function mediaSize(key: string) {
  const r = await s3.send(new HeadObjectCommand({ Bucket: MEDIA_BUCKET, Key: key }));
  if (typeof r.ContentLength !== "number") throw new Error("Storage didn't say the file's size");
  return r.ContentLength;
}

/** The object's size and ETag (HeadObject): the ETag pins later reads and the copy to this exact upload. */
export async function mediaHead(key: string) {
  const r = await s3.send(new HeadObjectCommand({ Bucket: MEDIA_BUCKET, Key: key }));
  if (typeof r.ContentLength !== "number" || !r.ETag) throw new Error("Storage didn't say the file's size");
  return { bytes: r.ContentLength, etag: r.ETag };
}

/**
 * Bytes [start, end) of an object (a ranged GET), so a large file is read a chunk at a time and never whole (the
 * YouTube upload and its check). Refused when storage answers with any other length. `ifMatch`: only that version of
 * the object (an ETag from mediaHead); a replaced object fails the read.
 */
export async function getMediaRange(key: string, start: number, end: number, ifMatch?: string) {
  const r = await s3.send(new GetObjectCommand({ Bucket: MEDIA_BUCKET, Key: key, Range: `bytes=${start}-${end - 1}`, ...(ifMatch ? { IfMatch: ifMatch } : {}) }));
  const body = r.Body as (AsyncIterable<Uint8Array> & { destroy?: () => void }) | undefined;
  if (!body) throw new Error("Empty storage response");
  const want = end - start;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.length;
    if (total > want) {
      body.destroy?.();
      break;
    }
    chunks.push(chunk);
  }
  if (total !== want) throw new Error(`Storage returned ${total} bytes for a ${want}-byte range`);
  return Buffer.concat(chunks, total);
}

/**
 * A server-side copy (CopyObject: storage copies it, nothing passes through us; up to 5 GB). `ifMatch`: only if the
 * source is still the version that was checked.
 */
export async function copyMedia(from: string, to: string, contentType: string, ifMatch: string) {
  await s3.send(new CopyObjectCommand({ Bucket: MEDIA_BUCKET, Key: to, CopySource: `${MEDIA_BUCKET}/${from}`, CopySourceIfMatch: ifMatch, ContentType: contentType, MetadataDirective: "REPLACE" }));
}

export async function deleteMedia(key: string) {
  await s3.send(new DeleteObjectCommand({ Bucket: MEDIA_BUCKET, Key: key }));
}

/**
 * For files that only ever appear (generic previews, voice samples): a found key is remembered for the process's
 * life, so a screen polling every 10 s doesn't ask storage each time. A failed check counts as not there yet.
 */
const known = new Set<string>();
export async function mediaKnown(key: string) {
  if (known.has(key)) return true;
  if (!(await mediaExists(key).catch(() => false))) return false;
  known.add(key);
  return true;
}

/** Whether an object is stored (false on 404; other errors throw, the signal's timeout included). */
export async function mediaExists(key: string, abortSignal?: AbortSignal) {
  try {
    await s3.send(new HeadObjectCommand({ Bucket: MEDIA_BUCKET, Key: key }), { abortSignal });
    return true;
  } catch (e) {
    if ((e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return false;
    throw e;
  }
}

/** Detect the type from the file's first bytes, not its name or the browser's claim. */
export function imageType(b: Uint8Array) {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: "jpg", type: "image/jpeg" };
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { ext: "png", type: "image/png" };
  return null;
}
