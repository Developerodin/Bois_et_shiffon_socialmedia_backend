import { storageSettings } from "@/server/storage/settings";

/**
 * Refuses to start a production api or worker with settings that would only fail later, or quietly: a non-https
 * AUTH_URL mints http links (email tokens in cleartext) and insecure cookies, and missing storage keys show up only as
 * signature errors on the first upload. Called from instrumentation.ts (api) and worker/main.ts (worker).
 * Each variable is read by name, not process.env[name], so Next's edge bundle sees it.
 */
export function assertProductionEnv() {
  if (process.env.NODE_ENV !== "production") return;
  if (!process.env.AUTH_URL?.startsWith("https://")) throw new Error("AUTH_URL must be an https:// URL in production");
  const storage = storageSettings();
  if (!storage.accessKeyId || !storage.secretAccessKey) {
    throw new Error("STORAGE_ACCESS_KEY_ID and STORAGE_SECRET_ACCESS_KEY (or AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY) must be set in production");
  }
  if (!storage.endpoint || !storage.bucket) {
    throw new Error("Storage needs its address too: STORAGE_ENDPOINT, or AWS_REGION and AWS_S3_BUCKET_NAME");
  }
  // Web push: off with none of the three; a half or mistyped set would show the switch and never deliver.
  const publicKey = process.env.VAPID_PUBLIC_KEY ?? "";
  const privateKey = process.env.VAPID_PRIVATE_KEY ?? "";
  const subject = process.env.VAPID_SUBJECT ?? "";
  if ((publicKey || privateKey || subject) && !(/^[A-Za-z0-9_-]{87}$/.test(publicKey) && /^[A-Za-z0-9_-]{43}$/.test(privateKey) && /^(mailto:|https:\/\/)./.test(subject))) {
    throw new Error("VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT must all be set and valid, or all be empty");
  }
}
