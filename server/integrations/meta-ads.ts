import type { IntegrationConnection } from "@prisma/client";
import { saveAdSource } from "@/server/data/ad-sources";
import { adsBackfillPlan } from "@/server/data/ad-sync";
import { CHUNK_DAYS, metaAppBlocked, STATUS_PROBLEMS } from "@/server/data/meta-ads";
import { prisma } from "@/server/db/prisma";
import { AdsPickerError, adsPickerLimit, refusedLogin } from "@/server/integrations/ads-picker";
import { adAccountNote, metaAdAccounts, ProviderError, readableAdAccount, type MetaAdAccount } from "@/server/integrations/providers";
import { accessToken, markReconnect, ReconnectNeeded, temporary } from "@/server/services/connections";
import { loginProblem } from "@/server/services/reconnect-needed";
import { ACCOUNT_PROBLEMS, AD_PLATFORMS, type MetaAdAccountDto, type MetaAdAccountsDto } from "@/shared";

/**
 * The Meta Ads account picker: which ad accounts a connected Meta Ads login can read, and choosing the one a brand's
 * ad data comes from. Read live from Meta; the connection is always loaded with its brand, workspace and provider, so
 * another brand's connection id is a 404. Meta's error text and request URLs stay out of logs and answers.
 */
type Scope = { workspaceId: string; brandId: string; userId: string };

/** How the Meta picker routes name it in their problem responses (adsProblem). */
export const META_ADS_PICKER = AD_PLATFORMS.META;

const PICKS_PER_MIN = 10;
const limit = (scope: Scope) => adsPickerLimit(`meta-ads:accounts:${scope.brandId}:${scope.userId}`, PICKS_PER_MIN, "Meta");

async function adsConnection(scope: Scope, connectionId: string) {
  const conn = await prisma.integrationConnection.findFirst({
    where: { id: connectionId, brandId: scope.brandId, workspaceId: scope.workspaceId, provider: "META_ADS", status: { not: "REVOKED" } },
  });
  if (!conn) throw new AdsPickerError("Not found", 404);
  return conn;
}

async function liveAccounts(conn: IntegrationConnection, opts?: { refused: true }): Promise<MetaAdAccount[]> {
  const token = await accessToken(conn).catch(refusedLogin(conn)); // ReconnectNeeded when expired or not connected
  try {
    return await metaAdAccounts(token, opts);
  } catch (e) {
    if (!(e instanceof ProviderError)) throw e;
    const status = e.message.slice(0, 3);
    console.warn(`[meta-ads] accounts ${conn.id} ${status}`); // status only: no URL, no token, no Meta text
    // Before the login: Meta refuses a paused app's tokens with the same code and words.
    const ours = metaAppBlocked({ error: { code: e.code, error_subcode: e.subcode, message: e.message } });
    // 190 (token expired or revoked) comes back as 400/401 "Error validating access token" / "Session has expired".
    if (!ours && /^40[01] /.test(e.message) && /access token|session/i.test(e.message)) {
      const problem = loginProblem(conn.provider, e);
      await markReconnect(conn.id, problem, undefined, token);
      throw new ReconnectNeeded(`${conn.displayName}'s access expired`, problem);
    }
    throw new AdsPickerError("Meta didn't answer. Try again in a minute.", 502, ours ? "ours" : temporary(e) ? "provider-busy" : (e.status ?? 0) >= 500 ? "provider-down" : undefined);
  }
}

const toDto = (a: MetaAdAccount): MetaAdAccountDto => ({ id: a.id, name: a.name, currency: a.currency, timeZone: a.timezone_name, note: adAccountNote(a.account_status) });

/** The active ad accounts the connection's Meta login can read now, and the connection's own account id. */
export async function listMetaAdAccounts(scope: Scope, connectionId: string): Promise<MetaAdAccountsDto> {
  const conn = await adsConnection(scope, connectionId);
  await limit(scope);
  return { accounts: (await liveAccounts(conn)).map(toDto), connectionAccountId: conn.externalAccountId };
}

/** The ad account Analytics shows for the brand (chosen and on), and the connection it is read through; null: none. */
export const shownMetaAdAccount = (scope: { workspaceId: string; brandId: string }) =>
  prisma.dataSource.findFirst({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, kind: "META_ADS", status: { not: "OFF" } }, select: { externalId: true, connectionId: true } });

/**
 * Choose the connection's ad account as the brand's ad data source (one per brand: its other META_ADS sources go
 * OFF, rows kept). The account must still be in the live list (active and readable by this login). saveAdSource
 * (server/data/ad-sources.ts) saves it with its name, currency, zone and backfill plan and queues the first window;
 * choosing the same account again while it's on changes nothing. Returns the source's id.
 */
export async function chooseMetaAdAccount(scope: Scope, connectionId: string) {
  const conn = await adsConnection(scope, connectionId);
  await limit(scope);
  const account = (await liveAccounts(conn, { refused: true })).find((a) => a.id === conn.externalAccountId);
  if (!account || !readableAdAccount(account.account_status)) {
    // Listed, but unpaid, disabled, closed…: reconnecting doesn't help.
    const problem = account && STATUS_PROBLEMS[account.account_status];
    throw new AdsPickerError(problem ? ACCOUNT_PROBLEMS[problem].text : "This ad account isn't active or readable by the connected Meta login any more. Reconnect Meta Ads.", 409, problem);
  }
  return saveAdSource(scope, {
    kind: "META_ADS",
    externalId: account.id,
    connectionId: conn.id,
    label: account.name,
    settings: { currency: account.currency, reportsIn: account.timezone_name, backfill: adsBackfillPlan(account.timezone_name, CHUNK_DAYS) },
  });
}
