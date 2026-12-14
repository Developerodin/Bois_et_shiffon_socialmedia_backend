import { hitRateLimit } from "@/server/auth/rate-limit";
import { prisma } from "@/server/db/prisma";

/**
 * The Google Ads API's daily operation allowance, shared by every brand: one count for every Google Ads call this app
 * makes (owner answer 11). Explorer access allows GOOGLE_ADS_OPS_PER_DAY operations a day for the whole project; one
 * Search or SearchStream request is one operation.
 *
 * Who charges it, before calling Google, with the calls it is about to make:
 * - "sync": the daily, manual and backfill windows (3 calls each), the campaign read after a daily or manual run
 *   (1 call) and the one call of a connect or reconnect. Allowed up to the whole allowance.
 * - "picker": the account picker (31 for a list read, its worst case; 1 for choosing). Allowed only while the day's
 *   count stays within the allowance less SYNC_RESERVE, so the picker can never use the syncs' share.
 * - "targeting": the campaign targeting view (2 to 5 calls a fresh read, charged per round as each round runs;
 *   server/services/ads-targeting.ts). Allowed only while the day's count stays within TARGETING_MAX (1,000, owner Q4),
 *   so it is refused before the picker (1,380). After a full targeting day the picker has 380 left, which is 12 list
 *   reads for everyone; the sync keeps at least SYNC_RESERVE (1,500) whatever the other two do.
 * - "products": the nightly read of the products each campaign advertised (2 or 4 calls an account, charged at once
 *   before the read; server/data/google-ads-products.ts). Allowed only while the day's count stays within PRODUCTS_MAX
 *   (700, owner N4b), below targeting's 1,000, so the night's product reads always leave targeting at least 300 calls
 *   (60 to 150 fresh reads) of daytime room, until the syncs alone pass 700 (about 175 accounts).
 * Each use also has a cap per brand (BRAND_LIMITS) and per workspace, across its brands (WORKSPACE_LIMITS), so neither
 * can use up the count for the others. Connecting has neither (`scope` null), so a brand or workspace at its cap can
 * still reconnect; it has a limit per person instead (server/services/connections.ts, completeConnect).
 * Refused, by any limit: nothing is added to any count and the caller makes no call. A sync reports it as Google's own
 * "rate_limited" stop.
 *
 * How it behaves:
 * - Two processes at once (the API and the worker): each count is one Postgres row changed by one atomic statement
 *   (hitRateLimit, `whole`), all in one short transaction. So concurrent charges all count and none can pass a limit
 *   together. Every charge locks its rows in one order, brand, workspace, shared, so two can't deadlock: keep it.
 * - Cost: one database round trip a statement, so five a charge (begin, three counts, commit). The shared row, where
 *   every brand's charges queue, comes last and stays locked for about one round trip: some 15 to 30 charges a second
 *   on a slow link (63 to 31 ms). At most 2 syncs run at once, plus a few picker clicks. Past that, do the three counts
 *   in one database function. TX is how long a charge waits in that queue before it fails.
 * - Retries: a job that runs again charges again, as it calls Google again. The client's own retries inside one call
 *   (up to 3 attempts, plus one after a token renew; server/data/google-ads.ts) are NOT charged, so a bad hour can
 *   spend up to about 3 times what is counted. Google counts a request it rejected with an error but not a network
 *   failure. A call charged and then not made (a crash, a list read that needed fewer than 31) stays counted.
 * - Day boundary: each 24 hours run from the first charge after the last window ended, not from a fixed clock time and
 *   not from Google's own reset (Google doesn't document one). So up to twice the allowance can be let through
 *   around Google's boundary; Google then answers 429, which every caller already treats as "rate_limited".
 * - The database failing: the charge throws and the caller fails as on any database error (a sync job is retried).
 *
 * Ceiling (all brands): with 4 calls a day per account (sync 3 + campaigns 1), about 345 accounts use the picker's
 * whole share (the picker is then refused all day) and 720 use the allowance. On a day Google fails every window, the
 * job's 3 runs charge 9 an account: about 153 and 320. Before that: Basic access (15,000 a day, needs brand
 * verification), then raise GOOGLE_ADS_OPS_PER_DAY and SYNC_RESERVE, and work out the account numbers here and in
 * google-ads-sync.ts again.
 * Ceiling (one brand, owner 2026-12-11): BRAND_LIMITS.sync calls a day. Connecting an account costs about 22 on its first day
 * (backfill 18, daily 4), so 9 accounts started on one day fit (a brand has one on at a time), or 50 already running.
 * Past it a backfill's window is tried again hourly, 3 times, then by the next daily sweep; a refused daily run's days
 * are read by the next one, which re-reads 30.
 * Ceiling (one workspace, owner 2026-12-11 and Q4 2026-12-14): WORKSPACE_LIMITS, so at most 1,410 of the 2,880 calls
 * (600 sync + 600 picker + 150 targeting + 60 products). Its sync calls cover 150 accounts on a normal day, 66 on one where Google
 * fails every window, or 27 first days; its picker calls 19 list reads; its targeting calls 30 to 75 fresh reads. Past
 * it, the same as for a brand, for every brand in the workspace.
 * Ceiling (targeting, all tenants): about 7 workspaces at their targeting cap use the whole targeting share for every
 * tenant; then targeting is refused for everyone until the window ends (the picker and the sync are not affected).
 * Ceiling (products, owner N4b 2026-12-14): one shared rolling count, so every use is refused once the count would pass
 * its own limit, and the 24 hours run from the first charge after the last window, not from midnight: "charged at
 * night when the count is low" is not guaranteed (yesterday afternoon's targeting can still be in the window). In the
 * sweep each account costs sync 3 + campaigns 1 + products up to 4 = 8, in the same order every night (spreadSecs).
 * At PRODUCTS_MAX 700, products are read for about the first 87 accounts of a sweep (fewer when targeting ran in the
 * same window); the rest are refused, the same ones every night, and their panels show the last read's rows or
 * not_read_yet. The picker's share (1,380) is used up at about 172 accounts (1,380 / 8), the whole allowance at about
 * 360. BRAND_LIMITS.products 12 is 3 accounts a brand; WORKSPACE_LIMITS.products 60 is 15 accounts a workspace, past
 * which its other brands are refused every night. A workspace's total is then at most 1,410 of the 2,880 (600 + 600 +
 * 150 + 60). Upgrade: Basic access (15,000 a day), then raise the ceilings. The refusal log line names the use, so the
 * first refusals show.
 * These counts follow from the caps below: change one, work them out again.
 */
export const GOOGLE_ADS_OPS_PER_DAY = 2_880;
export const SYNC_RESERVE = 1_500;
/** The shared count past which the targeting view is refused (owner Q4, 2026-12-14). */
const TARGETING_MAX = 1_000;
/** The shared count past which the nightly product reads are refused (owner N4b, 2026-12-14): below targeting's. */
export const PRODUCTS_MAX = 700;
export type GoogleAdsUse = "sync" | "picker" | "targeting" | "products";
/** How far the shared count may go for each use. */
const LIMITS: Record<GoogleAdsUse, number> = { sync: GOOGLE_ADS_OPS_PER_DAY, picker: GOOGLE_ADS_OPS_PER_DAY - SYNC_RESERVE, targeting: TARGETING_MAX, products: PRODUCTS_MAX };
/** What one brand may use a day (owner: sync 2026-12-11, picker answer 11, targeting Q4, products N4). */
export const BRAND_LIMITS: Record<GoogleAdsUse, number> = { sync: 200, picker: 300, targeting: 60, products: 12 };
/** What one workspace's brands may use a day together (owner, 2026-12-11; targeting Q4; products N4). */
export const WORKSPACE_LIMITS: Record<GoogleAdsUse, number> = { sync: 600, picker: 600, targeting: 150, products: 60 };

const KEY = "google-ads:ops-day";
const DAY_MS = 24 * 60 * 60_000;
// The same waits as TX in server/services/publishing.ts, which can't be imported here (it imports the providers).
const TX = { maxWait: 10_000, timeout: 20_000 };

/** What people are told when a count refuses: the brand's, its workspace's, or the one everyone shares. */
const REFUSED = {
  brand: "Google Ads has been asked too often for this business today. Try again tomorrow.",
  workspace: "Google Ads has been asked too often for this workspace today. Try again tomorrow.",
  shared: "Google Ads has been asked too often today. Try again tomorrow.",
};
/** Thrown inside the transaction, so the counts already charged are rolled back. */
class CountFull extends Error {
  constructor(readonly count: keyof typeof REFUSED) {
    super(count);
  }
}

/**
 * Charges `calls` Google Ads calls to the brand's day, its workspace's and the shared one, all or none. Not ok: one of
 * them is over this use's limit, and `message` says so for people. `scope`: from the authorized route or the source row,
 * never from a request; null charges the shared count only (connecting).
 */
export async function chargeGoogleAds(use: GoogleAdsUse, calls: number, scope: { workspaceId: string; brandId: string } | null): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    await prisma.$transaction(async (tx) => {
      const charge = async (count: keyof typeof REFUSED, key: string, limit: number) => {
        if (!(await hitRateLimit(key, limit, DAY_MS, calls, tx, true)).allowed) throw new CountFull(count);
      };
      if (scope) {
        await charge("brand", `google-ads:${use}-day:${scope.brandId}`, BRAND_LIMITS[use]);
        await charge("workspace", `google-ads:${use}-workspace-day:${scope.workspaceId}`, WORKSPACE_LIMITS[use]);
      }
      await charge("shared", KEY, LIMITS[use]);
    }, TX);
    return { ok: true };
  } catch (e) {
    if (!(e instanceof CountFull)) throw e;
    console.warn("[google-ads] daily call allowance used up:", use, e.count, scope?.workspaceId ?? null, scope?.brandId ?? null);
    return { ok: false, message: REFUSED[e.count] };
  }
}
