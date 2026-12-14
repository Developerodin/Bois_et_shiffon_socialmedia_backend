/**
 * Live read-only probe of the campaign products reader (plan 2026-12-14-campaign-products, Task 9). RUN ONLY WITH THE
 * OWNER'S OK (N12: yes, when Google Ads is reachable). It runs the products queries once each through search() with
 * the products options (so assertReadUrl applies) and prints only counts and timings: never an item id, a title, a
 * URL, a campaign id or a token. No database: the database variables point at an address nothing listens on before
 * anything loads (deleting them would let Prisma fill them back from server/.env).
 * Its calls are NOT charged to the shared daily count (no database by design): run it on a day the count is low.
 *
 * Read the token without echo, so it stays out of the shell history, run, then unset it:
 *   bash:          read -rs GOOGLE_PROBE_TOKEN && export GOOGLE_PROBE_TOKEN
 *   PowerShell 7:  $env:GOOGLE_PROBE_TOKEN = Read-Host -AsSecureString | ConvertFrom-SecureString -AsPlainText
 *   npx tsx --conditions=react-server scripts/probe-campaign-products.ts <customerId> [loginCustomerId]
 *   bash: unset GOOGLE_PROBE_TOKEN   PowerShell: Remove-Item Env:GOOGLE_PROBE_TOKEN
 *
 * The token is read from the environment for this run only; it is never saved or logged. Don't pass --env-file.
 * What it answers (each becomes a fixture or code change, and the measured rows and seconds replace the ceiling
 * figures in google-ads.ts and google-ads-sync.ts):
 * - rows and seconds per query on the largest account: S30 with clicks > 0 and with impressions > 0, S7, L30, L7;
 * - item ids by pattern (Shopify channel id, bare digits, other) and how many hold an upper-case letter;
 * - whether Performance Max campaigns appear in landing page rows;
 * - whether metrics.units_sold is ever non-zero (N3: cart data reported), a fifth query.
 */
for (const k of ["DATABASE_URL", "DATABASE_URL_UNPOOLED"]) process.env[k] = "postgresql://probe-no-db@127.0.0.1:1/none";

const [account, login] = process.argv.slice(2);
if (!account) {
  console.error("usage: probe-campaign-products.ts <customerId> [loginCustomerId]");
  process.exit(2);
}

const METRICS = "metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions, metrics.conversions_value";
const QUERIES: [label: string, query: string][] = [
  ["S30 clicks > 0", `SELECT campaign.id, segments.product_item_id, segments.product_title, ${METRICS} FROM shopping_performance_view WHERE segments.date DURING LAST_30_DAYS AND metrics.clicks > 0`],
  ["S30 impressions > 0", `SELECT campaign.id, segments.product_item_id, segments.product_title, ${METRICS} FROM shopping_performance_view WHERE segments.date DURING LAST_30_DAYS AND metrics.impressions > 0`],
  ["S7 clicks > 0", `SELECT campaign.id, segments.product_item_id, ${METRICS} FROM shopping_performance_view WHERE segments.date DURING LAST_7_DAYS AND metrics.clicks > 0`],
  // The channel type is selected here only, to see whether Performance Max shows in landing rows.
  ["L30 clicks > 0", `SELECT campaign.id, campaign.advertising_channel_type, landing_page_view.unexpanded_final_url, ${METRICS} FROM landing_page_view WHERE segments.date DURING LAST_30_DAYS AND metrics.clicks > 0`],
  ["L7 clicks > 0", `SELECT campaign.id, landing_page_view.unexpanded_final_url, ${METRICS} FROM landing_page_view WHERE segments.date DURING LAST_7_DAYS AND metrics.clicks > 0`],
  ["units sold (N3)", "SELECT campaign.id, metrics.units_sold FROM shopping_performance_view WHERE segments.date DURING LAST_30_DAYS AND metrics.clicks > 0"],
];

async function main() {
  const token = process.env.GOOGLE_PROBE_TOKEN;
  if (!token) {
    console.error("set GOOGLE_PROBE_TOKEN");
    process.exit(2);
  }
  const { PRODUCT_SEARCH, search } = await import("@/server/data/google-ads");
  const access = { current: async () => token, renew: async () => token };
  const target = { customerId: account, loginCustomerId: login && login !== "-" ? login : null };
  for (const [label, query] of QUERIES) {
    const started = Date.now();
    try {
      const rows = await search(access, target, query, AbortSignal.timeout(180_000), PRODUCT_SEARCH);
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      const lines = [`${label}: ${rows.length} rows in ${secs} s`];
      if (label.startsWith("S")) {
        const ids = rows.map((r) => String(r.segments?.productItemId ?? ""));
        const channel = ids.filter((i) => /^shopify_[a-z0-9]{2,}_\d+_\d+$/i.test(i)).length;
        const digits = ids.filter((i) => /^\d{6,}$/.test(i)).length;
        lines.push(`  item ids: Shopify channel ${channel}, bare digits ${digits}, other ${ids.length - channel - digits}, with an upper-case letter ${ids.filter((i) => /[A-Z]/.test(i)).length}, empty ${ids.filter((i) => !i).length}`);
      }
      if (label.startsWith("L30")) {
        const pmax = rows.filter((r) => r.campaign?.advertisingChannelType === "PERFORMANCE_MAX").length;
        const pages = rows.filter((r) => /\/products\/[^/]/.test(String(r.landingPageView?.unexpandedFinalUrl ?? ""))).length;
        lines.push(`  Performance Max rows ${pmax}; rows with a /products/ page ${pages}`);
      }
      if (label.startsWith("units")) lines.push(`  rows with units_sold > 0: ${rows.filter((r) => Number(r.metrics?.unitsSold ?? 0) > 0).length}`);
      console.log(lines.join("\n"));
    } catch (e) {
      // Our reason and code only (GoogleAdsStop.reason/code): never Google's text.
      const err = e as { reason?: string; code?: string | null; name?: string };
      console.log(`${label}: stopped: ${err.name ?? "Error"} ${err.reason ?? ""} ${err.code ?? ""} after ${((Date.now() - started) / 1000).toFixed(1)} s`.trim());
    }
  }
}

void main();
export {}; // a module, so its names don't clash with the other probe scripts
