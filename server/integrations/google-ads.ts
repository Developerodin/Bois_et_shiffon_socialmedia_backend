import type { IntegrationConnection } from "@prisma/client";
import { saveAdSource } from "@/server/data/ad-sources";
import { adsBackfillPlan } from "@/server/data/ad-sync";
import { GoogleAdsStop, listGoogleAdAccounts, MAX_WINDOW_DAYS, readCustomer, TooManyGoogleAdAccounts, type GoogleAccess, type GoogleAdAccount } from "@/server/data/google-ads";
import { cachedRead, forgetRead, readKey } from "@/server/db/read-cache";
import { prisma } from "@/server/db/prisma";
import { AdsPickerError, adsPickerLimit } from "@/server/integrations/ads-picker";
import { googleAdsEnabled } from "@/server/integrations/google-ads-api";
import { GOOGLE_ADS_NOT_SET_UP } from "@/server/integrations/providers";
import { accessToken, ReconnectNeeded } from "@/server/services/connections";
import type { GoogleAdAccountDto, GoogleAdAccountsDto } from "@/shared";

/**
 * The Google Ads account picker: which ad accounts a connected Google login can read, and choosing the one a brand's
 * ad data comes from. The connection is always loaded with its brand, workspace and provider, so another brand's
 * connection id is a 404; with GOOGLE_ADS_ENABLED off everything here is a 404. Google's text never reaches an answer.
 *
 * The list costs 1 + one call per seed + one per sub-manager (up to 31), so it is cached per connection for
 * ACCOUNTS_TTL_MS and limited to PICKS_PER_MIN a minute per brand and person; `?refresh=1` drops the cache first and
 * still counts. Choosing reads the cached list (the account and its manager come from it, never from the request),
 * then one `customer` call on the account for its current currency, zone, status and test flag.
 */
type Scope = { workspaceId: string; brandId: string; userId: string };

/** How the Google picker routes name it in their problem responses (adsProblem). */
export const GOOGLE_ADS_PICKER = { label: "Google Ads", slug: "google-ads" };

const PICKS_PER_MIN = 3;
const ACCOUNTS_TTL_MS = 10 * 60_000;
const limit = (scope: Scope) => adsPickerLimit(`google-ads:accounts:${scope.brandId}:${scope.userId}`, PICKS_PER_MIN, "Google");

/**
 * A Google Ads connection's access for the client: read again before each use (accessToken refreshes it 5 minutes
 * before it expires) and refreshed whatever its expiry after a 401. A refresh Google refuses marks the connection for
 * reconnect (accessToken); a disconnect midway stops the read. Scoped by brand and workspace.
 */
export function googleAccess(conn: Pick<IntegrationConnection, "id" | "workspaceId" | "brandId">): GoogleAccess {
  const fresh = async (force: boolean) => {
    const c = await prisma.integrationConnection.findFirst({ where: { id: conn.id, workspaceId: conn.workspaceId, brandId: conn.brandId, provider: "GOOGLE_ADS", status: "ACTIVE" } });
    if (!c?.encryptedCredentials) throw new ReconnectNeeded("The Google Ads login was disconnected");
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

/** A client stop as the picker's answer: reconnect 409, not set up 503, too many accounts 409, anything else 502. */
function pickerError(e: unknown, conn: IntegrationConnection): never {
  if (e instanceof TooManyGoogleAdAccounts) throw new AdsPickerError(e.message, 409);
  if (!(e instanceof GoogleAdsStop)) throw e;
  console.warn(`[google-ads] picker ${conn.id} ${e.reason}`); // our reason only: no URL, no token, no Google text
  if (e.reason === "reconnect") throw new ReconnectNeeded(`${conn.displayName}'s access expired`);
  if (e.flags.projectNotApproved) throw new AdsPickerError(GOOGLE_ADS_NOT_SET_UP, 503);
  throw new AdsPickerError("Google didn't answer. Try again in a minute.", 502);
}

const accounts = (conn: IntegrationConnection) =>
  cachedRead(readKey.googleAdsAccounts(conn.id), ACCOUNTS_TTL_MS, () => listGoogleAdAccounts(googleAccess(conn)).catch((e) => pickerError(e, conn)));

const toDto = (a: GoogleAdAccount): GoogleAdAccountDto => ({ id: a.id, name: a.name, currency: a.currency, timeZone: a.timeZone, viaManager: a.viaManager, testAccount: a.testAccount });

/** The accounts the connection's Google login can read (cached); `refresh` reads them from Google again. */
export async function listGoogleAdAccountsFor(scope: Scope, connectionId: string, opts: { refresh?: boolean } = {}): Promise<GoogleAdAccountsDto> {
  switchedOn();
  const conn = await adsConnection(scope, connectionId);
  await limit(scope);
  if (opts.refresh) await forgetRead(readKey.googleAdsAccounts(conn.id));
  return { accounts: (await accounts(conn)).map(toDto) };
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
  const account = (await accounts(conn)).find((a) => a.id === input.customerId);
  if (!account) throw new AdsPickerError("This ad account isn't in the Google login's list any more. Refresh the list, or reconnect Google Ads.", 409);
  const target = { customerId: account.id, loginCustomerId: account.viaManager };
  const info = await readCustomer(googleAccess(conn), target).catch((e) => pickerError(e, conn));
  if (!info.enabled) throw new AdsPickerError("This ad account isn't enabled in Google Ads.", 409);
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
