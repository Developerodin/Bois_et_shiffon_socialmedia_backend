/**
 * Where Google Ads API calls go, which version they use, and whether the feature is on.
 *
 * - GOOGLE_ADS_ENABLED=true turns Google Ads on (connect button, picker routes, sync). Off: no Google Ads call at all,
 *   but tokens keep refreshing (it is not checked in providerConfig, so connections survive a switch-off).
 * - GOOGLE_ADS_API_BASE: Google's host by default. Outside production it may point at a local mock
 *   (http://localhost:<port> or http://127.0.0.1:<port>, scripts/mock-google-ads.mjs). Never credentials, a query or a
 *   fragment: a typo must not send an account's token anywhere else. Checked at startup (instrumentation.ts,
 *   worker/main.ts) like PINTEREST_API_BASE, so a bad value stops the app instead of failing on the first sync.
 * - GOOGLE_ADS_VERSION: v26 sunsets in November 2027 (docs/HANDOVER.md). Moving is this constant plus a fixture check.
 */
export const GOOGLE_ADS_VERSION = "v26";
export const GOOGLE_ADS_PRODUCTION = "https://googleads.googleapis.com";

export const googleAdsEnabled = () => process.env.GOOGLE_ADS_ENABLED === "true";

export function googleAdsApi(): string {
  // Read by name (not process.env[name]) so Next's bundles see it.
  const raw = process.env.GOOGLE_ADS_API_BASE?.trim();
  if (!raw) return GOOGLE_ADS_PRODUCTION;
  let u: URL | null = null;
  try {
    u = new URL(raw);
  } catch {
    u = null;
  }
  const clean = !!u && !u.username && !u.password && !u.search && !u.hash && (u.pathname === "/" || u.pathname === "");
  const google = clean && u!.origin === GOOGLE_ADS_PRODUCTION;
  const local = clean && process.env.NODE_ENV !== "production" && u!.protocol === "http:" && (u!.hostname === "localhost" || u!.hostname === "127.0.0.1");
  if (!google && !local) {
    throw new Error(`GOOGLE_ADS_API_BASE must be ${GOOGLE_ADS_PRODUCTION}${process.env.NODE_ENV === "production" ? "" : " or http://localhost:<port> / http://127.0.0.1:<port>"}`);
  }
  return u!.origin;
}
