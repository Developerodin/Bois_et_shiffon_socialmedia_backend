import { pinterestApi } from "@/server/integrations/pinterest-api";
import { assertProductionEnv } from "@/server/production-env";

/** Runs once when the Next server starts. */
export function register() {
  assertProductionEnv();
  pinterestApi(); // a bad PINTEREST_API_BASE stops the app here, in every environment
}
