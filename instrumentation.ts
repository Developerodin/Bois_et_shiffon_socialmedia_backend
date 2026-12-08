import { pinterestApi } from "@/server/integrations/pinterest-api";
import { googleAdsApi } from "@/server/integrations/google-ads-api";
import { assertProductionEnv } from "@/server/production-env";

/** Runs once when the Next server starts. */
export function register() {
  assertProductionEnv();
  pinterestApi(); // a bad PINTEREST_API_BASE stops the app here, in every environment
  googleAdsApi(); // likewise GOOGLE_ADS_API_BASE
  // The credentials key check value, written if missing (server/crypto/key-check.ts); Node only, never blocks startup.
  if (process.env.NEXT_RUNTIME === "nodejs") void import("@/server/crypto/key-check").then((m) => m.ensureKeyCheck());
}
