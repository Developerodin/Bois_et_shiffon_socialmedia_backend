import { pinterestApi } from "@/server/integrations/pinterest-api";
import { googleAdsApi } from "@/server/integrations/google-ads-api";
import { businessApis } from "@/server/integrations/google-business-api";
import { assertProductionEnv } from "@/server/production-env";

/** Runs once when the Next server starts. */
export function register() {
  assertProductionEnv();
  pinterestApi(); // a bad PINTEREST_API_BASE stops the app here, in every environment
  googleAdsApi(); // likewise GOOGLE_ADS_API_BASE
  businessApis(); // and GOOGLE_BUSINESS_API_BASE
}
