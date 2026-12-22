import { checkedBase } from "@/server/integrations/google-ads-api";

/**
 * Where Google Business Profile calls go.
 *
 * - Google's three hosts by default: reviews and posts (v4), Business Information, Performance.
 * - GOOGLE_BUSINESS_API_BASE: outside production it may point at a local mock (http://localhost:<port> or
 *   http://127.0.0.1:<port>); the three then sit under `/v4`, `/info/v1` and `/performance/v1` on it. Checked like
 *   GOOGLE_ADS_API_BASE (checkedBase): never credentials, a path, a query or a fragment, and in production only Google's
 *   own v4 origin, which then changes nothing. Checked at startup (instrumentation.ts, worker/main.ts).
 * The connect path (providers.ts, account management) is not routed through here.
 */
export const GOOGLE_BUSINESS_PRODUCTION = "https://mybusiness.googleapis.com";

const HOSTS = {
  v4: `${GOOGLE_BUSINESS_PRODUCTION}/v4`,
  info: "https://mybusinessbusinessinformation.googleapis.com/v1",
  performance: "https://businessprofileperformance.googleapis.com/v1",
};

export type BusinessApis = typeof HOSTS;

export function businessApis(): BusinessApis {
  // Read by name (not process.env[name]) so Next's bundles see it.
  const base = checkedBase("GOOGLE_BUSINESS_API_BASE", process.env.GOOGLE_BUSINESS_API_BASE, GOOGLE_BUSINESS_PRODUCTION);
  if (base === GOOGLE_BUSINESS_PRODUCTION) return HOSTS;
  return { v4: `${base}/v4`, info: `${base}/info/v1`, performance: `${base}/performance/v1` };
}
