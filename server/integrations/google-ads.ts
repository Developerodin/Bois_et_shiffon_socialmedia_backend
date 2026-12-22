import type { IntegrationConnection, IntegrationProvider } from "@prisma/client";
import { saveAdSource } from "@/server/data/ad-sources";
import { adsBackfillPlan } from "@/server/data/ad-sync";
import { GoogleAdsStop, listGoogleAdAccounts, MAX_SEEDS, MAX_SUB_MANAGERS, MAX_WINDOW_DAYS, readCustomer, TooManyGoogleAdAccounts, type GoogleAccess, type GoogleAdAccount } from "@/server/data/google-ads";
import { readKey } from "@/server/db/read-cache";
import { getTransient, putTransient } from "@/server/db/transient";
import { prisma } from "@/server/db/prisma";
import { AdsPickerError, adsPickerLimit, googleProblem, refusedLogin } from "@/server/integrations/ads-picker";
import { chargeGoogleAds } from "@/server/integrations/google-ads-budget";
import { googleAdsEnabled } from "@/server/integrations/google-ads-api";
import { GOOGLE_ADS_NOT_SET_UP } from "@/server/integrations/providers";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";
import { AD_PLATFORMS, type AccountProblemId, type GoogleAdAccountDto, type GoogleAdAccountsDto } from "@/shared";

/**
 * The Google Ads account picker: which ad accounts a connected Google login can read, and choosing the one a brand's
 * ad data comes from. The connection is always loaded with its brand, workspace and provider, so another brand's
 * connection id is a 404; with GOOGLE_ADS_ENABLED off everything here is a 404. Google's text never reaches an answer.
 *
 * The list costs 1 + one call per seed + one per sub-manager (up to 31), so:
 * - it is cached per connection for ACCOUNTS_TTL_MS; a refusal (too many accounts, not set up, Google failing) for
 *   REFUSED_TTL_MS; a reconnect isn't cached (the person reconnects and tries again at once);
 * - `?refresh=1` reads it again only once the cached list is REFRESH_AFTER_MS old;
 * - concurrent misses on one connection share one read (per API instance: two instances may each read once);
 * - requests are limited to PICKS_PER_MIN a minute per brand and person;
 * - Google calls are charged to the brand's day, its workspace's and the count everyone shares
 *   (google-ads-budget.ts), which refuses the picker before it can use the syncs' share: a list read is charged its worst case (LIST_CALLS) before it
 *   starts, a choose its one call.
 * Worst case per brand a day: BRAND_LIMITS.picker (300, owner answer 11: 9 list reads), if someone refreshes all day.
 * Choosing reads the cached list (the account and its manager come from it, never from the request), then one
 * `customer` call on the account for its current currency, zone, status and test flag.
 */
type Scope = { workspaceId: string; brandId: string; userId: string };

/** How the Google picker routes name it in their problem responses (adsProblem). */
export const GOOGLE_ADS_PICKER = AD_PLATFORMS.GOOGLE;

const PICKS_PER_MIN = 3;
const ACCOUNTS_TTL_MS = 10 * 60_000;
const REFUSED_TTL_MS = 2 * 60_000;
const REFRESH_AFTER_MS = 60_000;
const LIST_CALLS = 1 + MAX_SEEDS + MAX_SUB_MANAGERS;
const limit = (scope: Scope) => adsPickerLimit(`google-ads:accounts:${scope.brandId}:${scope.userId}`, PICKS_PER_MIN, "Google");

/** Charges `calls` Google calls to the daily counts (google-ads-budget.ts); over any, a 429 until that day ends. */
async function dailyBudget(scope: Scope, calls: number) {
  const charged = await chargeGoogleAds("picker", calls, scope);
  if (!charged.ok) throw new AdsPickerError(charged.message, 429, "google-ads-allowance");
}

/**
 * A Google Ads connection's access for the client: read again before each use (accessToken refreshes it 5 minutes
 * before it expires) and refreshed whatever its expiry after a 401. A refresh Google refuses marks the connection for
 * reconnect (accessToken); a disconnect midway stops the read. Scoped by brand, workspace and `provider` (another
 * Google login, such as GOOGLE_BUSINESS, reads its own connection the same way).
 */
export function googleAccess(conn: Pick<IntegrationConnection, "id" | "workspaceId" | "brandId">, provider: IntegrationProvider = "GOOGLE_ADS"): GoogleAccess {
  const fresh = async (force: boolean) => {
    const c = await prisma.integrationConnection.findFirst({ where: { id: conn.id, workspaceId: conn.workspaceId, brandId: conn.brandId, provider, status: "ACTIVE" } });
    if (!c?.encryptedCredentials) throw new ReconnectNeeded(`The ${provider === "GOOGLE_ADS" ? "Google Ads" : "Google"} login was disconnected`);
    return accessToken(c, { force });
  };
  return { current: () => fresh(false), renew: () => fresh(true) };
}

function switchedOn() {
  if (!googleAdsEnabled()) throw new AdsPickerError("Not found", 404);
}

async function adsConnection(scope: Scope, connectionId: string) {
  const conn = await prisma.integrationConnection.findFirst({
    where: { id: connectionId, brandId: scope.brandId, workspaceId: scope.workspaceId, provider: "GOOGLE_ADS", status: { not: "REVOKED" } },
  });
  if (!conn) throw new AdsPickerError("Not found", 404);
  return conn;
}

/**
 * A client stop as the picker's answer: reconnect 409, not set up 503, too many accounts 409, anything else 502.
 * The picker may adopt googleReadError (ads-picker.ts) later; that turns its 502 for permission, rate_limited and
 * disabled into 409/503, a change people see, so it needs the owner's OK.
 */
function pickerError(e: unknown, conn: IntegrationConnection): never {
  if (e instanceof TooManyGoogleAdAccounts) throw new AdsPickerError(e.message, 409);
  if (!(e instanceof GoogleAdsStop)) throw e;
  console.warn(`[google-ads] picker ${conn.id} ${e.reason}`); // our reason only: no URL, no token, no Google text
  if (e.reason === "reconnect") throw new ReconnectNeeded(`${conn.displayName}'s access expired`);
  if (e.flags.projectNotApproved) throw new AdsPickerError(GOOGLE_ADS_NOT_SET_UP, 503, googleProblem(e));
  throw new AdsPickerError("Google didn't answer. Try again in a minute.", 502, googleProblem(e));
}

/** The cached answer for one connection: its list, or the refusal people were shown. `at`: when Google was read. */
type Held = { at: number; accounts?: GoogleAdAccount[]; refused?: { status: number; message: string; problem?: AccountProblemId } };
const loading = new Map<string, Promise<Held>>();

async function load(scope: Scope, conn: IntegrationConnection, key: string): Promise<Held> {
  await dailyBudget(scope, LIST_CALLS);
  let held: Held;
  try {
    held = { at: Date.now(), accounts: await listGoogleAdAccounts(googleAccess(conn)) };
  } catch (e) {
    try {
      pickerError(e, conn);
    } catch (refusal) {
      if (!(refusal instanceof AdsPickerError)) throw refusal; // reconnect: not cached
      held = { at: Date.now(), refused: { status: refusal.status, message: refusal.message, problem: refusal.problem } };
    }
  }
  await putTransient(key, held!, held!.refused ? REFUSED_TTL_MS : ACCOUNTS_TTL_MS).catch((e: unknown) => console.error("[google-ads] cache put", e));
  return held!;
}

/** The connection's accounts: cached, else read once however many ask at the same time; `refresh` re-reads a list a minute old. */
async function accounts(scope: Scope, conn: IntegrationConnection, refresh = false): Promise<GoogleAdAccount[]> {
  const key = readKey.googleAdsAccounts(conn.id);
  let held = await getTransient<Held>(key).catch(() => null);
  if (!held || (refresh && Date.now() - held.at >= REFRESH_AFTER_MS)) {
    let pending = loading.get(key);
    if (!pending) {
      pending = load(scope, conn, key).finally(() => loading.delete(key));
      loading.set(key, pending);
    }
    held = await pending.catch(refusedLogin(conn));
  }
  if (held.refused) throw new AdsPickerError(held.refused.message, held.refused.status, held.refused.problem);
  return held.accounts ?? [];
}

const toDto = (a: GoogleAdAccount): GoogleAdAccountDto => ({ id: a.id, name: a.name, currency: a.currency, timeZone: a.timeZone, viaManager: a.viaManager, testAccount: a.testAccount });

/** The accounts the connection's Google login can read (cached); `refresh` reads them from Google again. */
export async function listGoogleAdAccountsFor(scope: Scope, connectionId: string, opts: { refresh?: boolean } = {}): Promise<GoogleAdAccountsDto> {
  switchedOn();
  const conn = await adsConnection(scope, connectionId);
  await limit(scope);
  return { accounts: (await accounts(scope, conn, opts.refresh)).map(toDto) };
}

/**
 * Choose one of the login's accounts as the brand's Google Ads source (one per brand: its other GOOGLE_ADS sources go
 * OFF, rows kept). The account must be in the login's list; its manager comes from there. A test account is only
 * choosable outside production. saveAdSource saves it and queues the first of six 30-day backfill windows. Returns the
 * source's id.
 */
export async function chooseGoogleAdAccount(scope: Scope, input: { connectionId: string; customerId: string }) {
  switchedOn();
  const conn = await adsConnection(scope, input.connectionId);
  await limit(scope);
  const account = (await accounts(scope, conn)).find((a) => a.id === input.customerId);
  if (!account) throw new AdsPickerError("This ad account isn't in the Google login's list any more. Refresh the list, or reconnect Google Ads.", 409);
  const target = { customerId: account.id, loginCustomerId: account.viaManager };
  await dailyBudget(scope, 1);
  const info = await readCustomer(googleAccess(conn), target).catch((e) => pickerError(e, conn)).catch(refusedLogin(conn));
  if (!info.enabled) throw new AdsPickerError("This ad account isn't enabled in Google Ads.", 409, info.problem);
  if (info.testAccount && process.env.NODE_ENV === "production") throw new AdsPickerError("A Google Ads test account can't be chosen here.", 409);
  return saveAdSource(scope, {
    kind: "GOOGLE_ADS",
    externalId: account.id,
    connectionId: conn.id,
    label: account.name,
    settings: {
      currency: info.currency,
      reportsIn: info.timeZone,
      ...(account.viaManager ? { loginCustomerId: account.viaManager } : {}),
      backfill: adsBackfillPlan(info.timeZone, MAX_WINDOW_DAYS),
    },
  });
}
