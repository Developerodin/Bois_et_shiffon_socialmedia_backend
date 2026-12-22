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

/**
 * GOOGLE_BUSINESS_SYNC_ENABLED=true turns on the daily Business Profile sync (the review copy, the stored daily numbers,
 * the Business Profile tab and Load more). Off by default: no source, copy row or stored day is written, the kind isn't
 * listed or synced, the tab answers 404 and the reviews list is as before. The prune and the disconnect delete run
 * whatever it says. Never on where the database is shared with a server that doesn't know the kind yet.
 */
export const businessSyncEnabled = () => process.env.GOOGLE_BUSINESS_SYNC_ENABLED === "true";

/**
 * GOOGLE_REVIEW_REPLIES_ENABLED=true turns on review replies (Google Business plan §8, §14): the draft job and, from R4b,
 * the reply jobs. Off by default: no `reviews.draft` job is queued and one already queued exits at once. The settings
 * routes still read and save (a brand can be set up before switch-on); the prune and the disconnect delete run whatever
 * it says.
 */
export const reviewRepliesEnabled = () => process.env.GOOGLE_REVIEW_REPLIES_ENABLED === "true";
