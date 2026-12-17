/**
 * Where files are stored. STORAGE_* names any S3-compatible storage and wins when its endpoint or key is set (tests and
 * test sites point it at a stand-in). Otherwise the usual AWS_* names mean AWS S3, whose endpoint follows from the
 * region. One set or the other, never a mix: half of each would sign one storage's requests with the other's key.
 * Each variable is read by name, not process.env[name], so Next's edge bundle sees it (production-env.ts).
 */
export function storageSettings() {
  if (process.env.STORAGE_ENDPOINT || process.env.STORAGE_ACCESS_KEY_ID) {
    return {
      endpoint: process.env.STORAGE_ENDPOINT,
      region: process.env.STORAGE_REGION,
      bucket: process.env.STORAGE_BUCKET || "media",
      accessKeyId: process.env.STORAGE_ACCESS_KEY_ID,
      secretAccessKey: process.env.STORAGE_SECRET_ACCESS_KEY,
    };
  }
  const region = process.env.AWS_REGION;
  return {
    endpoint: region && `https://s3.${region}.amazonaws.com`,
    region,
    // No default: a guessed bucket could be someone else's.
    bucket: process.env.AWS_S3_BUCKET_NAME || process.env.AWS_BUCKET_NAME || "",
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  };
}
