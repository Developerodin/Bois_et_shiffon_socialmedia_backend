import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DataSource, IntegrationConnection, IntegrationProvider, Prisma } from "@prisma/client";
import { requireBrandAccess } from "@/server/auth/access";
import { AccessDeniedError } from "@/server/auth/errors";
import { requirePermission } from "@/server/auth/permissions";
import { hitRateLimit } from "@/server/auth/rate-limit";
import { reconcileProblems } from "@/server/notifications/problems";
import { hashToken, newToken } from "@/server/auth/tokens";
import { brandZone } from "@/server/brand-zone";
import { wallTime } from "@/server/content/offer-checks";
import { currentKeyVersion, decryptCredentials, encryptCredentials } from "@/server/crypto/credentials";
import { enqueueSourceSync } from "@/server/data/sources";
import { disconnectBusinessSources } from "@/server/data/google-business-source";
import { prisma } from "@/server/db/prisma";
import { googleAdsEnabled } from "@/server/integrations/google-ads-api";
import { MAX_LINKEDIN_PAGES, publishingOff } from "@/server/integrations/linkedin-api";
import { xPremium } from "@/server/integrations/x-api";
import { linkedinConnectScopes } from "@/server/integrations/linkedin-open";
import { MAX_AD_ACCOUNTS, noRefreshProviders, PROVIDERS, ProviderError, providerConfig, revokeXToken, tooManyAdAccounts, type ConnectedAccount, type OAuthProvider } from "@/server/integrations/providers";
import { channelsOff, offWhere } from "@/server/services/x-allowed";
import { notifyNotGoingOut, postedCount, storyTargetOf, TX } from "@/server/services/publishing";
import { askCartConfig } from "@/server/shopify/askcart";
import { catalogMcpProfileUrl, isShopifyMcp } from "@/server/shopify/catalog-mcp";
import { CHANNEL_SPEC, CONNECT_PROBLEMS, DATA_SOURCE_KINDS, LINKEDIN_NOT_YET, type ConnectFailureId, type ConnectionProblem, type DataSourceKind } from "@/shared";
import { isMetaProvider, META_APP_INACTIVE, scrubRefusal } from "@/shared/publish-refusal";

const STATE_TTL_MS = 10 * 60_000; // DEC-017: ≤10 min

/** Its message is shown to the person; `problem`: the known reason, sent beside it (connectProblemOf). */
export class ConnectionError extends Error {
  constructor(message: string, readonly problem?: ConnectFailureId) {
    super(message);
  }
}
/** The account's access is gone (expired, revoked on the platform): a person must reconnect it. */
export { ReconnectNeeded } from "@/server/services/reconnect-needed";
import { reportFault, type FaultId } from "@/server/services/our-faults";
import { causeOf, CredentialsUnavailable, endingProblem, loginProblem, problemOf, ReconnectNeeded } from "@/server/services/reconnect-needed";
import { markReconnect, storedCredentials } from "@/server/services/stored-credentials";

const REFRESH_AHEAD_MS = 3 * 86_400_000;

/**
 * Google Ads connects and reconnects one person may finish a day, failed ones included. Each makes one call charged to
 * the count everyone shares but to no brand's or workspace's cap (google-ads-budget.ts), so this is what bounds them.
 */
export const GOOGLE_ADS_CONNECTS_PER_DAY = 20;
/** X logins one person may finish a day, failed ones included: each reads the account, which X charges our app for. */
export const X_CONNECTS_PER_DAY = 20;

/** Mark an account as needing reconnect (lives beside the credentials reader, which marks too: no import cycle). */
export { markReconnect } from "@/server/services/stored-credentials";

/** The fault of ours behind a renewal, or a connect, that failed: no app keys here, the provider refusing them, Google
 * keeping our project to our own organization (org_internal, from its docs), or Meta pausing our app. */
function renewalFault(provider: OAuthProvider, e: unknown): FaultId | null {
  if (e instanceof CredentialsUnavailable) return e.fault;
  if (!(e instanceof ProviderError)) return null;
  if (/^(invalid|unauthorized|disabled|deleted)_client$/.test(String(e.code))) return `keys-refused:${provider}`;
  if (e.code === "org_internal") return "google-app-internal";
  return (isMetaProvider(provider) || provider === "META_ADS") && META_APP_INACTIVE.test(e.message) ? "meta-app-paused" : null;
}
/** A 4xx that passes by itself: a timeout, a 429, or Meta's limits on our app, which come with any status (as in post-metrics.ts classify). */
export const temporary = (e: ProviderError) => e.status === 408 || e.status === 429 || [4, 17, 32, 613].includes(Number(e.code));

/**
 * A usable access token for this account, refreshed first when it expires within 3 days.
 * A refresh the platform refuses marks the account "Needs reconnect" and throws ReconnectNeeded.
 * A refresh that fails for another reason marks nothing: the network, a timeout, a 5xx, a rate limit, or a fault of ours
 * (renewalFault). The old token is used while it still works. Once it has expired this throws, since a platform would
 * refuse it and the caller would mark the account: CredentialsUnavailable for a fault of ours, else a ProviderError in
 * our own words. The next call refreshes again.
 * `force` refreshes whatever the expiry (the platform refused a token before it was due); a refresh that fails as above
 * then still hands back a live old one, which the caller can tell apart.
 * `onFault` hears of a fault of ours while the old token still works (an expired one throws it): for the daily renewal.
 * ponytail: two refreshes at once both succeed and the last write wins; the platforms allow it. X doesn't (xAccessToken).
 */
export async function accessToken(conn: IntegrationConnection, opts: { force?: boolean; onFault?: (fault: FaultId) => void } = {}): Promise<string> {
  if (conn.status !== "ACTIVE" || !conn.encryptedCredentials) throw new ReconnectNeeded(`${conn.displayName} isn't connected`);
  if (conn.provider === "X") return xAccessToken(conn, { onFault: opts.onFault });
  const creds = await storedCredentials<ConnectedAccount["credentials"]>(conn, conn.encryptedCredentials);
  const expiresAt = conn.tokenExpiresAt?.getTime();
  // Google access tokens live an hour: refresh just before, not 3 days ahead (that would refresh on every call). A
  // YouTube token is only read to upload, which can take minutes: 30 minutes ahead, so an upload never outlives it.
  const ahead = conn.provider === "YOUTUBE" ? 30 * 60_000 : conn.provider === "GOOGLE" || conn.provider === "GOOGLE_BUSINESS" || conn.provider === "GOOGLE_ADS" ? 5 * 60_000 : REFRESH_AHEAD_MS;
  // Shopify Admin tokens don't expire and have no refresh.
  if (conn.provider === "SHOPIFY" || (!opts.force && (!expiresAt || expiresAt - Date.now() > ahead))) return creds.accessToken;
  const adapter = PROVIDERS[conn.provider];
  // Can't be refreshed (Meta Ads, LinkedIn): used until it actually expires, then only a person reconnecting brings it back.
  if (adapter.noRefresh) {
    if (!expiresAt || expiresAt > Date.now()) return creds.accessToken;
    await markReconnect(conn.id, loginProblem(conn.provider), undefined, creds.accessToken);
    throw new ReconnectNeeded(`${conn.displayName}'s access expired`);
  }
  const cfg = providerConfig(conn.provider);
  try {
    // No refresh for this platform (Reddit): only a person reconnecting brings it back, whatever this server has set.
    if (!adapter.refresh) throw new ProviderError("400 This account can't be refreshed automatically");
    if (!cfg) throw new CredentialsUnavailable(`keys-missing:${conn.provider}`);
    const next = await adapter.refresh({ credentials: creds, ...cfg });
    const keyVersion = currentKeyVersion();
    // Only onto a still-connected account: a Disconnect during the refresh must keep its credentials gone.
    const { count } = await prisma.integrationConnection.updateMany({
      where: { id: conn.id, status: "ACTIVE" },
      data: { encryptedCredentials: encryptCredentials(next.credentials, keyVersion), credentialKeyVersion: keyVersion, tokenExpiresAt: next.tokenExpiresAt, lastError: null, problem: null },
    });
    if (count !== 1) throw new ReconnectNeeded(`${conn.displayName} isn't connected`);
    return next.credentials.accessToken;
  } catch (e) {
    if (e instanceof ReconnectNeeded) throw e;
    const fault = renewalFault(conn.provider, e);
    if (!fault && e instanceof ProviderError && /^4\d\d /.test(e.message) && !temporary(e)) {
      await markReconnect(conn.id, loginProblem(conn.provider, e), undefined, creds.accessToken);
      throw new ReconnectNeeded(`${conn.displayName}'s access expired`);
    }
    console.warn("[connections] access not renewed", conn.id, fault ?? (e instanceof ProviderError ? (e.status ?? null) : ((e as Error)?.name ?? null)));
    if (!expiresAt || expiresAt > Date.now()) {
      if (fault) opts.onFault?.(fault);
      return creds.accessToken;
    }
    throw fault ? new CredentialsUnavailable(fault) : new ProviderError("The account's access couldn't be renewed just now", undefined, undefined, { problem: !(e instanceof ProviderError) ? problemOf(e) : temporary(e) && e.status !== 408 ? "provider-busy" : "provider-down" });
  }
}

/** Long enough for a post with its pictures to go out on the access it starts with. */
const X_REFRESH_AHEAD_MS = 10 * 60_000;

/**
 * An X account's access, renewed when it ends within 10 minutes. `refused`: the access X just refused (a 401): the one
 * stored meanwhile is used, else it is renewed whatever its expiry; a renewal that fails then throws.
 *
 * X's refresh tokens work once, so renewals of one account run one at a time (an advisory lock) and read the row again
 * under it: whoever waited uses the access just stored. The new pair is saved only over the very credentials it was
 * made from, so a reconnect saved during the call wins. If this process dies between X's answer and the save, the stored
 * refresh token is spent: the next renewal is refused once and the account asks to be reconnected; it never loops.
 * ponytail: X is called inside the transaction, which holds one database connection for at most its 15 s timeout; fine at
 * a renewal every two hours per account. Past a few hundred accounts posting at once, keep a claim on the row instead.
 */
export async function xAccessToken(conn: IntegrationConnection, opts: { refused?: string; onFault?: (fault: FaultId) => void } = {}): Promise<string> {
  type Creds = ConnectedAccount["credentials"];
  const usable = (row: Pick<IntegrationConnection, "tokenExpiresAt">, creds: Creds) =>
    opts.refused !== undefined ? creds.accessToken !== opts.refused && (row.tokenExpiresAt?.getTime() ?? 0) > Date.now()
    : (row.tokenExpiresAt?.getTime() ?? 0) - Date.now() > X_REFRESH_AHEAD_MS;
  if (conn.status !== "ACTIVE" || !conn.encryptedCredentials) throw new ReconnectNeeded(`${conn.displayName} isn't connected`);
  // After a refusal only the stored row counts: the caller's may be from before an earlier renewal of the same post.
  if (opts.refused === undefined) {
    const held = await storedCredentials<Creds>(conn, conn.encryptedCredentials);
    if (usable(conn, held)) return held.accessToken;
  }

  type Lost = { failed: unknown; row: IntegrationConnection; creds: Creds } | { unsaved: Creds | null };
  // A failure comes back instead of being thrown: what follows it (the mark) is done once the lock is free.
  const got = await prisma.$transaction(async (tx): Promise<string | Lost> => {
    // Waiting is cut short, so there is always time left to save what X answers (its 15 s, inside the 45).
    await tx.$executeRaw`SET LOCAL lock_timeout = '20s'`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`x-renew:${conn.id}`}))`;
    const read = () => tx.integrationConnection.findFirst({ where: { id: conn.id, status: "ACTIVE", encryptedCredentials: { not: null } } });
    const row = await read();
    if (!row) throw new ReconnectNeeded(`${conn.displayName} isn't connected`);
    const creds = await storedCredentials<Creds>(row, row.encryptedCredentials!);
    if (usable(row, creds)) return creds.accessToken;
    const cfg = providerConfig("X");
    let made: Creds | null = null;
    let failed: unknown = cfg ? null : new CredentialsUnavailable("keys-missing:X");
    if (cfg) {
      try {
        const next = await PROVIDERS.X.refresh!({ credentials: creds, ...cfg });
        made = next.credentials;
        const keyVersion = currentKeyVersion();
        const { count } = await tx.integrationConnection.updateMany({
          where: { id: row.id, status: "ACTIVE", encryptedCredentials: row.encryptedCredentials },
          data: { encryptedCredentials: encryptCredentials(next.credentials, keyVersion), credentialKeyVersion: keyVersion, tokenExpiresAt: next.tokenExpiresAt, lastError: null, problem: null },
        });
        if (count === 1) return next.credentials.accessToken;
      } catch (e) {
        failed = e;
      }
    }
    // Reconnected (or disconnected) during the call: what is stored now counts, whatever X said about the old login.
    const now = await read();
    if (!now) return { unsaved: made };
    if (now.encryptedCredentials !== row.encryptedCredentials) return (await storedCredentials<Creds>(now, now.encryptedCredentials!)).accessToken;
    return { failed, row, creds };
  }, { timeout: 45_000, maxWait: 45_000 });
  if (typeof got === "string") return got;

  if ("unsaved" in got) {
    // Disconnected during the call: nobody holds the new login, so it ends at X too.
    if (got.unsaved) await endXLogin(conn.id, got.unsaved);
    throw new ReconnectNeeded(`${conn.displayName} isn't connected`);
  }
  const { failed, row, creds } = got;
  const fault = renewalFault("X", failed);
  if (!fault && failed instanceof ProviderError && (failed.status === 400 || failed.status === 401)) {
    await markReconnect(conn.id, loginProblem("X", failed), row.encryptedCredentials!);
    throw new ReconnectNeeded(`${conn.displayName}'s access expired`);
  }
  console.warn("[connections] access not renewed", conn.id, fault ?? (failed instanceof ProviderError ? (failed.status ?? null) : ((failed as Error)?.name ?? null)));
  if (creds.accessToken !== opts.refused && (row.tokenExpiresAt?.getTime() ?? 0) > Date.now()) {
    if (fault) opts.onFault?.(fault);
    return creds.accessToken;
  }
  throw fault ? new CredentialsUnavailable(fault) : new ProviderError("The account's access couldn't be renewed just now", undefined, undefined, { problem: failed instanceof ProviderError && temporary(failed) && failed.status !== 408 ? "provider-busy" : "provider-down" });
}

/**
 * Disconnect: X is asked to forget the login (its refresh token, then its access), after ours is dropped. Best effort, 5 s
 * each: X being down never keeps an account connected here.
 */
export async function revokeX(conn: IntegrationConnection) {
  if (conn.encryptedCredentials) await endXLogin(conn.id, () => decryptCredentials<ConnectedAccount["credentials"]>(conn.encryptedCredentials!));
}
async function endXLogin(id: string, creds: ConnectedAccount["credentials"] | (() => ConnectedAccount["credentials"])) {
  const cfg = providerConfig("X");
  if (!cfg) return;
  try {
    const { refreshToken, accessToken: access } = typeof creds === "function" ? creds() : creds;
    await Promise.all([refreshToken, access].map((t) => t && revokeXToken(t, cfg)));
  } catch (e) {
    console.warn("[connections] X login not ended at X", id, e instanceof ProviderError ? (e.status ?? null) : ((e as Error)?.name ?? null));
  }
}

/**
 * Access for the second try, after Google refused `refused` (an hour's access, not the login): the one stored meanwhile
 * (a reconnect or renewal during the run), else a renewal. Only Google refusing the renewal marks the connection
 * (accessToken). The refused access counts as ended, so a renewal that fails for now, or for a fault of ours, throws its
 * cause instead of handing the old one back.
 */
export async function renewed(conn: Pick<IntegrationConnection, "id" | "workspaceId" | "brandId">, refused: string) {
  const row = await prisma.integrationConnection.findFirst({ where: { id: conn.id, workspaceId: conn.workspaceId, brandId: conn.brandId, status: "ACTIVE" } });
  if (!row) throw new ReconnectNeeded("The Google login was disconnected");
  const held = await accessToken(row);
  return held === refused ? accessToken({ ...row, tokenExpiresAt: new Date(Date.now() - 1) }) : held;
}

const WARN_AHEAD_MS = 7 * 86_400_000;

/**
 * Daily: refresh every token that expires within 3 days, so posts never meet an expired one. Tokens that can't be
 * refreshed (noRefresh: Meta Ads, LinkedIn) get a "Reconnect … before <date>" note from 7 days ahead, status unchanged; once
 * expired, accessToken marks them Needs reconnect (so an ad sync then stops with reason "reconnect", as expected).
 * A fault of ours met on the way is reported once a run, however many accounts it stops, and already while their tokens
 * still work: there is time to repair it before posts fail.
 */
export async function refreshExpiringTokens() {
  const now = Date.now();
  const soon = await prisma.integrationConnection.findMany({
    where: { status: "ACTIVE", tokenExpiresAt: { lt: new Date(now + REFRESH_AHEAD_MS) } },
  });
  const faults = new Set<FaultId>();
  for (const c of soon) await accessToken(c, { onFault: (fault) => faults.add(fault) }).catch((e: unknown) => void (e instanceof CredentialsUnavailable && faults.add(e.fault)));
  for (const fault of faults) await reportFault(fault);
  const noRefresh = noRefreshProviders().filter((p) => !switchedOff(p));
  const ending = await prisma.integrationConnection.findMany({
    where: { status: "ACTIVE", provider: { in: noRefresh }, tokenExpiresAt: { gt: new Date(now), lt: new Date(now + WARN_AHEAD_MS) } },
    select: { id: true, workspaceId: true, brandId: true, provider: true, tokenExpiresAt: true },
  });
  for (const c of ending) {
    // Fixed text: the label and the brand-local day (UTC when the brand has no zone), nothing from the provider.
    const day = wallTime(c.tokenExpiresAt!, (await brandZone(c)).timeZone).slice(0, 10);
    const lastError = `Reconnect ${PROVIDERS[c.provider as OAuthProvider].label} before ${day}.`;
    await prisma.integrationConnection.updateMany({ where: { id: c.id, status: "ACTIVE" }, data: { lastError } });
  }
}

/** A provider behind its own switch (keys alone aren't enough): Google Ads (GOOGLE_ADS_ENABLED), LinkedIn (LINKEDIN_ENABLED), X (X_ENABLED). */
export const switchedOff = (p: OAuthProvider) => (p === "GOOGLE_ADS" && !googleAdsEnabled()) || publishingOff(p);
const offMessage = (p: OAuthProvider) => `${PROVIDERS[p].label} isn't switched on ${switchedOff(p) ? "on this server" : offWhere(p)}.`;

/** OAuth providers sign in through the platform; Shopify is connected with a pasted Admin API token ("token").
 * `linkedinOpen`: whether LinkedIn can be connected now (linkedinConnectScopes); it is listed either way.
 * `off`: what is off for the workspace (channelsOff). */
export function listProviders(linkedinOpen = false, off: (p: OAuthProvider) => boolean = () => false) {
  return [
    ...(Object.keys(PROVIDERS) as OAuthProvider[]).map((p) => ({ provider: p, label: PROVIDERS[p].label, configured: providerConfig(p) !== null && !switchedOff(p) && !off(p) && (p !== "LINKEDIN" || linkedinOpen), kind: "oauth" as const })),
    // askCart: how this deployment can read a store through AskCart: "per-brand" (each brand connects its own store),
    // "single-store" (INTERIM: one store, one brand per deployment) or null (not set up). mcp: Shopify MCP can connect
    // (a public https agent profile URL is set; server/shopify/catalog-mcp.ts).
    { provider: "SHOPIFY" as const, label: "Shopify", configured: true, kind: "token" as const, askCart: askCartConfig()?.mode ?? null, mcp: catalogMcpProfileUrl() !== null },
  ];
}

/** `problem` in a connection's answer: why it doesn't work (causeOf), or that it soon won't. */
function connectionProblem(c: IntegrationConnection): { problem?: ConnectionProblem } {
  if (c.status !== "ACTIVE") {
    const cause = causeOf(c);
    return cause ? { problem: { cause } } : {};
  }
  const left = (c.tokenExpiresAt?.getTime() ?? 0) - Date.now();
  // A login that is used until it ends without renewing (noRefresh).
  const ending = noRefreshProviders().includes(c.provider as OAuthProvider) && left > 0 && left < WARN_AHEAD_MS;
  return ending ? { problem: { cause: endingProblem(c.provider), until: c.tokenExpiresAt!.toISOString() } } : {};
}

export const toConnectionDto = (c: IntegrationConnection) => ({
  id: c.id,
  provider: c.provider,
  displayName: c.displayName,
  status: c.status,
  // Meta's ids and links masked, for reasons stored before refusals were worded (publish-refusal's scrubRefusal).
  lastError: c.lastError === null ? null : scrubRefusal(c.provider, c.lastError),
  ...connectionProblem(c),
  tokenExpiresAt: c.tokenExpiresAt?.toISOString() ?? null,
  connectedAt: c.createdAt.toISOString(),
  // Moves on status changes and token refreshes too, so it means "the last time anything changed on this connection".
  updatedAt: c.updatedAt.toISOString(),
  // A Shopify store read through the Catalog MCP: products only, no orders.
  ...(c.provider === "SHOPIFY" && isShopifyMcp(c) && { via: "mcp" as const }),
  // One Meta login's ad accounts, or LinkedIn login's Pages, can share a name: the id tells them apart. Only managers are
  // sent the ad accounts; a Page's id is public.
  ...((c.provider === "META_ADS" || c.provider === "LINKEDIN") && { accountId: c.externalAccountId }),
  // Whether the account may post more than 280, as X said when it was connected (or since, by refusing a long post).
  ...(c.provider === "X" && { xTier: c.xTier, premium: xPremium(c.xTier) }),
});

export const listConnections = async (workspaceId: string, brandId: string) => {
  const [off, rows] = await Promise.all([
    channelsOff(workspaceId),
    prisma.integrationConnection.findMany({
      where: { workspaceId, brandId, status: { not: "REVOKED" } },
      orderBy: [{ provider: "asc" }, { createdAt: "asc" }],
    }),
  ]);
  return rows.filter((c) => !off(c.provider));
};

/**
 * The X account of a workspace X was stopped for, which listConnections leaves out: sent apart, so everything that reads
 * the connections still counts it as none, and Connections can show and disconnect it. `off`: the workspace's channelsOff.
 */
export const stoppedConnections = async (workspaceId: string, brandId: string, off: (p: IntegrationProvider) => boolean) =>
  off("X") && !switchedOff("X") ? prisma.integrationConnection.findMany({ where: { workspaceId, brandId, provider: "X", status: { not: "REVOKED" } }, orderBy: { createdAt: "asc" } }) : [];

/**
 * Why a connect failed, for `connectProblem` beside today's text; undefined when nothing says (a bug of ours: the text
 * asks to try again). Only ids of our own ever come out of here.
 */
export function connectProblemOf(e: unknown, provider?: OAuthProvider): ConnectFailureId | undefined {
  if (e instanceof ConnectionError) return e.problem;
  if (e instanceof AccessDeniedError) return "connect-not-allowed";
  if (e instanceof CredentialsUnavailable) return "ours";
  if (e instanceof ProviderError) {
    if (e.connect) return e.connect;
    if (provider && renewalFault(provider, e)) return "ours";
    if (e.reason === "SERVICE_DISABLED" || e.reason === "accessNotConfigured") return "ours"; // a Google API off in our project
    return temporary(e) || (e.status ?? 0) >= 500 ? "connect-no-answer" : "connect-refused";
  }
  // The syncs' causes: one that passes by itself is "try again" here.
  const known = problemOf(e);
  return known === "provider-busy" || known === "provider-down" ? "connect-no-answer" : known;
}

/**
 * Why a provider sent the person back without a code, from the `error` in the address: OAuth's own names (RFC 6749,
 * 4.1.2.1; access_denied is also what Cancel sends), Google's policy ones and LinkedIn's own. From documentation, not checked on a real login.
 */
export function sentBackProblem(error: string | null): ConnectFailureId {
  switch (error) {
    case "access_denied": case "user_cancelled_login": case "user_cancelled_authorize": return "connect-cancelled";
    case "server_error": case "temporarily_unavailable": return "connect-no-answer";
    case "invalid_request": case "unauthorized_client": case "unsupported_response_type": case "invalid_scope": case "invalid_client": return "ours";
    case "invalid_scope_error": case "unauthorized_scope_error": return "ours"; // LinkedIn: our app lacks a permission we ask for
    case "org_internal": return "ours"; // our Google project's setting. Not reported: anyone can open this address
    case "admin_policy_enforced": return "google-workspace-blocked";
    default: return "connect-refused";
  }
}

/** Step 1: persist a single-use state bound to user + brand + provider (+ where it started), return the consent URL. */
export async function startConnect(input: {
  workspaceId: string;
  brandId: string;
  userId: string;
  provider: OAuthProvider;
  /** "mobile": the callback sends the code back to the app instead of connecting (see the callback route). */
  client?: "web" | "mobile";
}) {
  if (switchedOff(input.provider) || (await channelsOff(input.workspaceId))(input.provider)) throw new ConnectionError(offMessage(input.provider), "ours");
  const cfg = providerConfig(input.provider);
  if (!cfg) throw new ConnectionError(`${PROVIDERS[input.provider].label} isn't set up yet (missing app keys)`, "ours");
  // Asked again here: the page may have been open since before LinkedIn said otherwise.
  const scopes = input.provider === "LINKEDIN" ? await linkedinConnectScopes() : PROVIDERS[input.provider].scopes;
  if (!scopes) throw new ConnectionError(LINKEDIN_NOT_YET);
  if (input.provider === "X" && input.client === "mobile") throw new ConnectionError("Connect X on the website, in Settings → Connections.");
  const codeVerifier = PROVIDERS[input.provider].pkce ? randomBytes(32).toString("base64url") : undefined;
  return PROVIDERS[input.provider].authorizeUrl({
    clientId: cfg.clientId,
    redirectUri: cfg.redirectUri,
    state: await createConnectState({ ...input, ...(codeVerifier && { codeVerifier }) }),
    scope: scopes.join(","),
    ...(codeVerifier && { codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url") }),
  });
}

/**
 * A single-use connect state (DEC-017: only its hash is stored, ≤10 min); returns the raw state for the URL. A PKCE
 * verifier is kept encrypted like a token (it redeems the code), and cleared when the state is used.
 */
export async function createConnectState(input: {
  workspaceId: string; brandId: string; userId: string; provider: IntegrationProvider; client?: "web" | "mobile"; codeVerifier?: string; shop?: string;
}) {
  const { raw, hash } = newToken();
  await prisma.oAuthStateTransaction.create({
    data: { ...input, codeVerifier: input.codeVerifier ? encryptCredentials(input.codeVerifier) : undefined, client: input.client ?? "web", stateHash: hash, expiresAt: new Date(Date.now() + STATE_TTL_MS) },
  });
  return raw;
}

/**
 * Consume the state atomically *before* any code exchange, so a replayed or concurrent callback gets nothing, then
 * re-check access (a role revoked mid-flow must not still connect). A repeat of a callback that already connected
 * returns `replay` instead; `replay: false` skips that wait, for a caller that answers a repeat itself.
 */
export async function claimConnectState(input: { provider: IntegrationProvider; state: string; userId: string; replay?: false }) {
  const stateHash = hashToken(input.state);
  // The PKCE verifier is read before the consume clears it, so a used state holds none; only the consumer uses it.
  const stored = (await prisma.oAuthStateTransaction.findUnique({ where: { stateHash }, select: { codeVerifier: true } }))?.codeVerifier ?? null;
  // ponytail: a state started before verifiers were encrypted holds it plain; such states live 10 min, then this can go.
  const verifier = stored && stored.startsWith("v1:") ? decryptCredentials<string>(stored) : stored;
  const consumed = await prisma.oAuthStateTransaction.updateMany({
    where: {
      stateHash,
      provider: input.provider,
      userId: input.userId,
      consumedAt: null,
      expiresAt: { gt: new Date() },
    },
    data: { consumedAt: new Date(), codeVerifier: null },
  });
  if (consumed.count !== 1) {
    const replay = input.replay === false ? null : await replayedConnect(stateHash, input);
    if (replay) return { replay };
    throw new ConnectionError("This connect link expired or was already used. Try again.", "connect-expired");
  }
  const st = { ...(await prisma.oAuthStateTransaction.findUniqueOrThrow({ where: { stateHash } })), codeVerifier: verifier };
  await requireBrandAccess(st.workspaceId, st.brandId, input.userId);
  await requirePermission(st.workspaceId, input.userId, "integrations.manage", st.brandId);
  return { st };
}

/**
 * Step 2 (callback): consume the state atomically *before* the code exchange, so a replayed
 * or concurrent callback gets nothing. Re-checks access at callback time — a role revoked
 * mid-flow must not still connect.
 */
export async function completeConnect(input: {
  provider: OAuthProvider;
  state: string;
  code: string;
  userId: string;
}) {
  const claimed = await claimConnectState(input);
  if (claimed.replay) return claimed.replay;
  const { st } = claimed;

  // Taken from the workspace since the connect started (exchangeCode checks the switches).
  if ((await channelsOff(st.workspaceId))(input.provider)) throw new ConnectionError(offMessage(input.provider), "ours");
  // Counted before exchangeCode, so a refused one makes no Google call. Google Ads isn't in login-choice's CHOOSES,
  // so this is its only connect path.
  if (input.provider === "GOOGLE_ADS" && !(await hitRateLimit(`google-ads:connect-day:${input.userId}`, GOOGLE_ADS_CONNECTS_PER_DAY, 86_400_000)).allowed) {
    console.warn("[google-ads] daily connects used up by", input.userId, st.workspaceId, st.brandId);
    throw new ConnectionError("You've connected Google Ads too many times today. Try again tomorrow.", "connect-daily-limit");
  }
  if (input.provider === "X" && !(await hitRateLimit(`x:connect-day:${input.userId}`, X_CONNECTS_PER_DAY, 86_400_000)).allowed) {
    throw new ConnectionError(CONNECT_PROBLEMS["connect-x-daily-limit"].text, "connect-x-daily-limit");
  }
  const accounts = await exchangeCode(input.provider, input.code, st.codeVerifier ?? undefined);
  if (input.provider === "META_ADS" && accounts.length > MAX_AD_ACCOUNTS) throw new ProviderError(tooManyAdAccounts(accounts.length), undefined, undefined, { connect: "connect-too-many-accounts" });
  if (input.provider === "LINKEDIN" && accounts.length > MAX_LINKEDIN_PAGES) throw new ProviderError(CONNECT_PROBLEMS["connect-too-many-pages"].text, undefined, undefined, { connect: "connect-too-many-pages" });

  const saved = await saveConnections({ workspaceId: st.workspaceId, brandId: st.brandId, provider: input.provider, userId: input.userId, accounts, ...keepRule(input.provider), ...(input.provider === "X" && { guard: oneXAccount(st.brandId, accounts) }) });
  return { workspaceId: st.workspaceId, brandId: st.brandId, connections: saved };
}

/** One X account per business: another than the connected one is refused (the same one is a reconnect). Two at once wait here. */
const oneXAccount = (brandId: string, accounts: ConnectedAccount[]) => async (tx: Prisma.TransactionClient) => {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`x-account:${brandId}`}))`;
  const other = await tx.integrationConnection.findFirst({ where: { brandId, provider: "X", status: { not: "REVOKED" }, externalAccountId: { notIn: accounts.map((a) => a.externalAccountId) } }, select: { id: true } });
  if (other) throw new ConnectionError(CONNECT_PROBLEMS["connect-x-one-account"].text, "connect-x-one-account");
};

/** A used state's code for the login's accounts. Also services/login-choice.ts. */
export async function exchangeCode(provider: OAuthProvider, code: string, codeVerifier?: string) {
  // Switched off since the connect started: save nothing (the state is used up either way).
  if (switchedOff(provider)) throw new ConnectionError(offMessage(provider), "ours");
  const cfg = providerConfig(provider);
  if (!cfg) throw new ConnectionError("Provider keys were removed during connect", "ours");
  return PROVIDERS[provider].exchange({ code, ...cfg, ...(codeVerifier && { codeVerifier }) });
}

/** A personal Meta Ads login never replaces a working system user token (saveConnections' `keep`). */
export const keepRule = (provider: OAuthProvider) => (provider === "META_ADS" ? { keep: true as const } : {});

/**
 * Save connected accounts (tokens encrypted; a reconnect replaces them in place) and the `integration.connected`
 * audit event in one transaction. Used by the OAuth callback and by Shopify's token connect.
 *
 * `keep` (Meta Ads personal logins only): an account already running on a working system user token (ACTIVE, no
 * expiry) is left as it is, unless its META_ADS data source stopped at `permission` or `reconnect` (the system token
 * broke), in which case the login replaces it. Each account is one conditional INSERT … ON CONFLICT … DO UPDATE …
 * WHERE, so a pasted token and a login saving at once can't race past the rule. The returned array is the written
 * rows, as without `keep`, with the kept account ids beside it as `kept`.
 */
export async function saveConnections(input: {
  workspaceId: string; brandId: string; provider: IntegrationProvider; userId: string; accounts: ConnectedAccount[];
  /** Runs first in the same transaction; throw to save nothing (AskCart's one-brand rule). */
  guard?: (tx: Prisma.TransactionClient) => Promise<void>;
  keep?: true;
  /** Merged into the audit event's metadata (the system token path says what it replaced). */
  auditMetadata?: Record<string, unknown>;
  /** Runs last in the same transaction with the written rows (the system token clears its sources' old stops). */
  after?: (tx: Prisma.TransactionClient, rows: IntegrationConnection[]) => Promise<void>;
}): Promise<IntegrationConnection[] & { kept: string[] }> {
  const keyVersion = currentKeyVersion();
  let resumed: DataSource[] = [];
  const saved = await prisma.$transaction(async (tx) => {
    await input.guard?.(tx);
    if (input.keep) {
      const kept = await saveKeeping(tx, input, keyVersion);
      resumed = await clearStops(tx, input, kept);
      await input.after?.(tx, kept);
      return kept;
    }
    const rows = [];
    for (const a of input.accounts) {
      const data = {
        displayName: a.displayName,
        scopes: a.scopes,
        encryptedCredentials: encryptCredentials(a.credentials, keyVersion),
        credentialKeyVersion: keyVersion,
        tokenExpiresAt: a.tokenExpiresAt,
        status: "ACTIVE" as const,
        lastError: null,
        problem: null,
        connectedByUserId: input.userId,
        ...(a.xTier !== undefined && { xTier: a.xTier }),
      };
      rows.push(
        await tx.integrationConnection.upsert({
          where: {
            brandId_provider_externalAccountId: {
              brandId: input.brandId,
              provider: input.provider,
              externalAccountId: a.externalAccountId,
            },
          },
          create: { ...data, workspaceId: input.workspaceId, brandId: input.brandId, provider: input.provider, externalAccountId: a.externalAccountId },
          update: data, // reconnect refreshes tokens in place
        }),
      );
    }
    await tx.auditEvent.create({
      data: {
        workspaceId: input.workspaceId,
        brandId: input.brandId,
        actorUserId: input.userId,
        action: "integration.connected",
        entityType: "IntegrationConnection",
        entityId: rows[0].id,
        metadata: { provider: input.provider, accounts: rows.map((r) => r.displayName), ...input.auditMetadata },
      },
    });
    resumed = await clearStops(tx, input, rows);
    await input.after?.(tx, rows);
    return Object.assign(rows, { kept: [] as string[] });
  }, TX); // a Meta Ads choice can connect and disconnect dozens, one by one: longer than the 5 s default
  // After the save: the accounts are connected even if this fails, and the next daily run reads them anyway.
  for (const s of resumed) {
    await enqueueSourceSync(s, "manual", { key: `data:${s.id}:reconnect:${saved[0].updatedAt.getTime()}` })
      .catch((e) => console.warn("[connections] sync after reconnect not queued", s.kind, s.brandId, e instanceof Error ? e.name : "error"));
  }
  await reconcileProblems(input, { connected: input.provider });
  return saved;
}

/**
 * A reconnect answers the stop the old login left on the accounts' data sources ("needs reconnecting", a missing
 * permission, an account skipped): cleared with the save, so Analytics doesn't ask again for what was just done. If the new login is
 * refused too, the sync queued for them says so. `updatedAt` moves, so a run still going on the old login can't write
 * its stop back. Returns the sources cleared.
 */
async function clearStops(tx: Prisma.TransactionClient, scope: { workspaceId: string; brandId: string; provider: IntegrationProvider }, rows: IntegrationConnection[]) {
  // One source per brand that reads every account of these networks, so it names no connection.
  const brandWide: DataSourceKind[] = scope.provider === "SHOPIFY" ? ["SHOPIFY_QUOTES"] : ["INSTAGRAM", "META", "THREADS"].includes(scope.provider) ? ["POST_METRICS"] : [];
  // Known kinds only: Prisma throws on reading a row of another, and the reconnect would fail with it.
  const cleared = await tx.$queryRaw<{ id: string }[]>`
    UPDATE "DataSource" SET "status" = 'ACTIVE'::"DataSourceStatus", "updatedAt" = now(), "lastResult" = ("lastResult" - 'cause') || '{"reason": null, "error": null}'::jsonb
    WHERE "workspaceId" = ${scope.workspaceId} AND "brandId" = ${scope.brandId} AND "status" <> 'OFF' AND "kind"::text = ANY(${[...DATA_SOURCE_KINDS]}::text[])
      AND ("connectionId" = ANY(${rows.map((r) => r.id)}::text[]) OR "kind"::text = ANY(${brandWide}::text[])) AND ("lastResult"->>'reason' IN ('reconnect', 'permission') OR "lastResult"->>'cause' = 'account-skipped')
    RETURNING "id"`;
  return cleared.length ? tx.dataSource.findMany({ where: { id: { in: cleared.map((c) => c.id) }, workspaceId: scope.workspaceId, brandId: scope.brandId } }) : [];
}

/** saveConnections with `keep`: see there. Runs inside its transaction. */
async function saveKeeping(
  tx: Prisma.TransactionClient,
  input: Parameters<typeof saveConnections>[0],
  keyVersion: number,
): Promise<IntegrationConnection[] & { kept: string[] }> {
  const written: string[] = [];
  const kept: string[] = [];
  for (const a of input.accounts) {
    const ids = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO "IntegrationConnection" ("id", "workspaceId", "brandId", "provider", "externalAccountId", "displayName", "scopes",
        "encryptedCredentials", "credentialKeyVersion", "tokenExpiresAt", "status", "lastError", "connectedByUserId", "createdAt", "updatedAt")
      VALUES (${randomUUID()}, ${input.workspaceId}, ${input.brandId}, ${input.provider}::"IntegrationProvider", ${a.externalAccountId}, ${a.displayName},
        ${a.scopes}::text[], ${encryptCredentials(a.credentials, keyVersion)}, ${keyVersion}, (${a.tokenExpiresAt}::timestamptz AT TIME ZONE 'UTC'), 'ACTIVE'::"ConnectionStatus", NULL,
        ${input.userId}, now(), now())
      ON CONFLICT ("brandId", "provider", "externalAccountId") DO UPDATE SET
        "displayName" = EXCLUDED."displayName", "scopes" = EXCLUDED."scopes", "encryptedCredentials" = EXCLUDED."encryptedCredentials",
        "credentialKeyVersion" = EXCLUDED."credentialKeyVersion", "tokenExpiresAt" = EXCLUDED."tokenExpiresAt", "status" = EXCLUDED."status",
        "lastError" = NULL, "problem" = NULL, "connectedByUserId" = EXCLUDED."connectedByUserId", "updatedAt" = now()
      WHERE NOT ("IntegrationConnection"."status" = 'ACTIVE' AND "IntegrationConnection"."tokenExpiresAt" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "DataSource" d WHERE d."connectionId" = "IntegrationConnection"."id" AND d."kind" = 'META_ADS'
                        AND d."lastResult"->>'reason' IN ('permission', 'reconnect')
                        -- Only a stop recorded after this token was saved: an older one is about the token it replaced.
                        AND d."lastResult"->>'at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
                        AND ((d."lastResult"->>'at')::timestamptz AT TIME ZONE 'UTC') > "IntegrationConnection"."updatedAt"))
      RETURNING "id"`;
    if (ids.length) written.push(ids[0].id);
    else kept.push(a.externalAccountId);
  }
  const found = written.length ? await tx.integrationConnection.findMany({ where: { id: { in: written } } }) : [];
  const rows = written.map((id) => found.find((r) => r.id === id)!);
  const keptRows = kept.length
    ? await tx.integrationConnection.findMany({ where: { workspaceId: input.workspaceId, brandId: input.brandId, provider: input.provider, externalAccountId: { in: kept } }, select: { id: true, displayName: true } })
    : [];
  await tx.auditEvent.create({
    data: {
      workspaceId: input.workspaceId,
      brandId: input.brandId,
      actorUserId: input.userId,
      action: "integration.connected",
      entityType: "IntegrationConnection",
      // Every account kept: the audit names the first kept connection, never an empty array's first row.
      entityId: rows[0]?.id ?? keptRows[0].id,
      metadata: { provider: input.provider, accounts: rows.map((r) => r.displayName), ...(kept.length ? { kept: keptRows.map((r) => r.displayName) } : {}), ...input.auditMetadata },
    },
  });
  return Object.assign(rows, { kept });
}

/**
 * Browsers and providers sometimes hit the callback twice (back button, prefetch, a double
 * redirect). The first request consumed the state and connected; the repeat should report the
 * same success, not "already used". Only the same user, the same state, within 2 minutes, and it
 * never issues or touches tokens. Waits briefly in case the first request is still exchanging.
 */
async function replayedConnect(stateHash: string, input: { provider: IntegrationProvider; userId: string }) {
  const st = await prisma.oAuthStateTransaction.findUnique({ where: { stateHash } });
  if (!st?.consumedAt || st.userId !== input.userId || st.provider !== input.provider) return null;
  if (Date.now() - st.consumedAt.getTime() > 2 * 60_000) return null;
  await requireBrandAccess(st.workspaceId, st.brandId, input.userId);
  for (let i = 0; i < 15; i++) {
    const connections = await prisma.integrationConnection.findMany({
      where: { brandId: st.brandId, provider: input.provider, status: "ACTIVE", updatedAt: { gte: st.consumedAt } },
    });
    if (connections.length) return { workspaceId: st.workspaceId, brandId: st.brandId, connections };
    await new Promise((r) => setTimeout(r, 1000)); // ponytail: polls ~15s; the first request's exchange is usually <5s
  }
  return null;
}

/**
 * Disconnect = forget the tokens. Posts scheduled to this account are cancelled now (back to
 * Approved, ready to schedule elsewhere) rather than failing silently at their time.
 * Returns null when there was nothing to disconnect, else how many scheduled posts were cancelled.
 * ponytail: no provider-side revoke call but AskCart's and X's (the route, after this); the user can also remove the app in the platform's settings.
 */
export async function disconnect(input: Disconnecting) {
  const done = await prisma.$transaction((tx) => disconnectIn(tx, input));
  if (done) await reconcileProblems(input);
  return done;
}

type Disconnecting = { workspaceId: string; brandId: string; connectionId: string; userId: string };

/** disconnect in the caller's transaction. `updatedAt`: only while nothing changed the connection since (else null). */
export async function disconnectIn(tx: Prisma.TransactionClient, input: Disconnecting & { updatedAt?: Date }) {
  const { count } = await tx.integrationConnection.updateMany({
    where: { id: input.connectionId, workspaceId: input.workspaceId, brandId: input.brandId, status: { not: "REVOKED" }, updatedAt: input.updatedAt },
    data: { status: "REVOKED", encryptedCredentials: null, problem: null },
  });
  if (count === 0) return null;
  const scheduled = await tx.publicationAttempt.findMany({ where: { connectionId: input.connectionId, status: "SCHEDULED" }, select: { id: true, contentItemId: true, target: true, createdByUserId: true, item: { select: { title: true, channel: true, ownerId: true } } } });
  // A story's Post the rest carries frames already out: it goes back to PARTIAL with its item still SCHEDULED (as
  // cancelling it does), not to an approved story whose next schedule would post those frames again.
  const partial = scheduled.filter((a) => postedCount(storyTargetOf(a.target)?.progress ?? []) > 0);
  const plain = scheduled.filter((a) => !partial.includes(a));
  if (partial.length) {
    await tx.publicationAttempt.updateMany({
      where: { id: { in: partial.map((a) => a.id) }, status: "SCHEDULED" },
      data: { status: "PARTIAL", error: "The account was disconnected. Reconnect it, then post the rest or mark the story as done." },
    });
  }
  if (plain.length) {
    await tx.publicationAttempt.updateMany({
      where: { id: { in: plain.map((a) => a.id) }, status: "SCHEDULED" },
      data: { status: "CANCELLED", error: "Cancelled because the account was disconnected. Schedule it again with a connected account." },
    });
    await tx.contentItem.updateMany({ where: { id: { in: plain.map((a) => a.contentItemId) }, status: "SCHEDULED" }, data: { status: "APPROVED" } });
  }
  // A channel that falls back to by hand isn't reported as disconnected (content/disconnected.ts), so whoever booked or
  // owns a post hears here that it no longer goes out by itself.
  const told = plain.filter((a) => CHANNEL_SPEC[a.item.channel].handWhenUnconnected);
  await notifyNotGoingOut(tx, input, told, "The account this post was booked on was disconnected, so it no longer goes out by itself. Post it by hand, or schedule it again on a connected account.");
  // A Business Profile location's review copy and stored numbers go with it, whatever the sync switch says.
  await disconnectBusinessSources(tx, input);
  await tx.auditEvent.create({
    data: {
      workspaceId: input.workspaceId,
      brandId: input.brandId,
      actorUserId: input.userId,
      action: "integration.disconnected",
      entityType: "IntegrationConnection",
      entityId: input.connectionId,
      metadata: { cancelledPosts: scheduled.length },
    },
  });
  return { cancelled: scheduled.length };
}
