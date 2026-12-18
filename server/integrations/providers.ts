import { ACCOUNT_PROBLEMS, CONNECT_PROBLEMS, type AccountProblemId, type ConnectFailureId } from "@/shared";
import type { IntegrationProvider } from "@prisma/client";
import { appUrl } from "@/server/auth/tokens";
import { GoogleAdsStop, listAccessibleCustomers } from "@/server/data/google-ads";
import { chargeGoogleAds } from "@/server/integrations/google-ads-budget";
import { LINKEDIN_NEEDS, LINKEDIN_PAGE_SCOPES, LINKEDIN_POSTING_ROLES, LINKEDIN_REST, LINKEDIN_SCOPES, linkedinHeaders } from "@/server/integrations/linkedin-api";
import { pinterestApi } from "@/server/integrations/pinterest-api";
import { X_API, X_SCOPES } from "@/server/integrations/x-api";

/**
 * OAuth adapters for the "Connect account" buttons. Each brand connects its own accounts;
 * the platform app keys come from env. Endpoints per provider docs (Graph v23, Threads v1.0).
 */
export type ConnectedAccount = {
  externalAccountId: string;
  displayName: string;
  credentials: { accessToken: string; refreshToken?: string };
  tokenExpiresAt: Date | null;
  scopes: string[];
  /** X: the account's subscription as X names it, kept on the connection. */
  xTier?: string | null;
  // Only to choose between a login's accounts (services/login-choice.ts); never saved on the connection.
  /** Tells same-named accounts apart: an address, a currency. */
  detail?: string;
  /** The company that owns it, when the platform says. */
  group?: string;
  /** Something to know before choosing it. */
  note?: string;
};

type Adapter = {
  label: string;
  envId: string;
  envSecret: string;
  scopes: string[];
  /** The login needs a PKCE pair (X): `codeChallenge` goes in the address, `codeVerifier` (kept with the state) redeems the code. */
  pkce?: true;
  authorizeUrl: (p: { clientId: string; redirectUri: string; state: string; scope: string; codeChallenge?: string }) => string;
  exchange: (p: { code: string; clientId: string; secret: string; redirectUri: string; codeVerifier?: string }) => Promise<ConnectedAccount[]>;
  /** Swap a token that is about to expire for a fresh one. Absent = the token doesn't expire (Facebook Pages). */
  refresh?: (p: { credentials: ConnectedAccount["credentials"]; clientId: string; secret: string }) => Promise<Pick<ConnectedAccount, "credentials" | "tokenExpiresAt">>;
  /**
   * The token can't be refreshed and is used until it actually expires, then the account needs reconnecting
   * (Meta Ads and LinkedIn: a 60-day user token). Without it, an expiring token with no `refresh` is treated as refused 3 days early.
   */
  noRefresh?: true;
};

export class ProviderError extends Error {
  /**
   * The HTTP status when the provider answered (set by `call`); undefined for errors raised before a request. `code`:
   * OAuth's error name ("invalid_client") or Meta's and Google's numeric `error.code`, when the answer had one. `reason`:
   * Google's name for the refusal ("accessNotConfigured"). `subcode`: Meta's `error_subcode`. `problem`: the known cause,
   * for the syncs (problemOf). `connect`: why a login can't be connected (connectProblemOf).
   */
  readonly reason?: string;
  readonly subcode?: number;
  readonly problem?: AccountProblemId;
  readonly connect?: ConnectFailureId;
  constructor(message: string, readonly status?: number, readonly code?: string | number, more: { reason?: string; subcode?: number; problem?: AccountProblemId; connect?: ConnectFailureId } = {}) {
    super(message);
    this.reason = more.reason;
    this.subcode = more.subcode;
    this.problem = more.problem;
    this.connect = more.connect;
  }
}

/** Shopify is connected with a pasted Admin API token (server/catalog/shopify.ts), so it has no OAuth adapter. */
export type OAuthProvider = Exclude<IntegrationProvider, "SHOPIFY">;

export const GRAPH = "https://graph.facebook.com/v23.0";
/** Instagram Login accounts and Threads have their own Graph hosts (same versions as the calls below). */
export const IG_GRAPH = "https://graph.instagram.com/v23.0";
export const THREADS_GRAPH = "https://graph.threads.net/v1.0";
/** An adapter's refusal of a login it read: the connect problem it is, in that problem's own sentence unless `message` is given. */
const cantConnect = (connect: ConnectFailureId, message: string = { ...ACCOUNT_PROBLEMS, ...CONNECT_PROBLEMS }[connect].text) => new ProviderError(message, undefined, undefined, { connect });
const REDDIT_UA = "web:ai-cmo-platform:0.1";
const qs = (o: Record<string, string>) => new URLSearchParams(o).toString();
const expiry = (seconds?: number) => (seconds ? new Date(Date.now() + seconds * 1000) : null);

export async function call<T>(url: string, init?: RequestInit, timeoutMs = 15_000): Promise<T> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const body = (await res.json().catch(() => ({}))) as T & {
    error?: { message?: string; code?: unknown; error_subcode?: unknown; errors?: { reason?: unknown }[]; details?: { reason?: unknown }[] } | string;
    error_message?: string;
    error_description?: string;
    message?: string;
  };
  if (!res.ok) {
    const e = body.error;
    const msg = typeof e === "object" ? e?.message : body.error_description ?? body.error_message ?? e ?? (url.startsWith(LINKEDIN_REST) ? body.message : undefined); // LinkedIn's REST answers; the others' texts stay as they are
    const raw = typeof e === "object" ? e?.code : e;
    const name = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z_]{1,60}$/.test(v);
    // Google's ErrorInfo says more than the older list, which calls a missing scope and a missing role the same.
    const listed = e && typeof e === "object" ? [...(Array.isArray(e.details) ? e.details : []), ...(Array.isArray(e.errors) ? e.errors : [])] : [];
    const reason = listed.map((x) => x?.reason).find(name);
    const code = name(raw) || (typeof raw === "number" && Number.isInteger(raw)) ? raw : undefined;
    const subcode = e && typeof e === "object" && Number.isInteger(e.error_subcode) ? (e.error_subcode as number) : undefined;
    throw new ProviderError(`${res.status} ${msg ?? "provider error"}`.slice(0, 300), res.status, code, { reason, subcode });
  }
  return body;
}

export const form = (o: Record<string, string>): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: qs(o),
});

/** Google's code → tokens, shared by Analytics (GOOGLE) and Business Profile (GOOGLE_BUSINESS). */
async function googleToken({ code, clientId, secret, redirectUri }: { code: string; clientId: string; secret: string; redirectUri: string }) {
  const tok = await call<{ access_token: string; refresh_token?: string; expires_in: number; scope: string }>(
    "https://oauth2.googleapis.com/token",
    form({ client_id: clientId, client_secret: secret, grant_type: "authorization_code", redirect_uri: redirectUri, code }),
  );
  return { credentials: { accessToken: tok.access_token, refreshToken: tok.refresh_token }, tokenExpiresAt: expiry(tok.expires_in), scopes: tok.scope.split(" ") };
}

async function googleRefresh({ credentials, clientId, secret }: { credentials: ConnectedAccount["credentials"]; clientId: string; secret: string }) {
  if (!credentials.refreshToken) throw new ProviderError("400 No refresh token");
  const t = await call<{ access_token: string; expires_in: number }>(
    "https://oauth2.googleapis.com/token",
    form({ client_id: clientId, client_secret: secret, grant_type: "refresh_token", refresh_token: credentials.refreshToken }),
  );
  return { credentials: { ...credentials, accessToken: t.access_token }, tokenExpiresAt: expiry(t.expires_in) };
}

export type StorefrontAddress = { addressLines?: string[]; locality?: string; postalCode?: string };
/** A Business Profile address on one line ("12 rue X, 75011 Paris"), or null: some locations have none. */
export const addressLine = (a?: StorefrontAddress) =>
  a ? [...(a.addressLines ?? []), [a.postalCode, a.locality].filter(Boolean).join(" ")].filter(Boolean).join(", ") : null;

const YOUTUBE_UPLOAD = "https://www.googleapis.com/auth/youtube.upload";
const YOUTUBE_READ = "https://www.googleapis.com/auth/youtube.readonly";

/**
 * A YouTube channel: Google's client and token refresh, asking upload + read only. No include_granted_scopes, so the
 * token never carries the Analytics or Business Profile scopes the same Google account may have granted us; read is
 * only for listing the login's channels. One connection per channel (a login with brand accounts may own several).
 */
const youtube: Adapter = {
  label: "YouTube",
  envId: "GOOGLE_CLIENT_ID",
  envSecret: "GOOGLE_CLIENT_SECRET",
  scopes: [YOUTUBE_UPLOAD, YOUTUBE_READ],
  authorizeUrl: ({ clientId, redirectUri, state, scope }) =>
    `https://accounts.google.com/o/oauth2/v2/auth?${qs({
      client_id: clientId, redirect_uri: redirectUri, state, scope: scope.replaceAll(",", " "),
      response_type: "code", access_type: "offline", prompt: "consent",
    })}`,
  async exchange(p) {
    const tok = await googleToken(p);
    // Google's consent lets people untick a scope and still come back with a code.
    if (!tok.scopes.includes(YOUTUBE_UPLOAD) || !tok.scopes.includes(YOUTUBE_READ)) {
      throw cantConnect("connect-youtube-permission");
    }
    const res = await call<{ items?: { id: string; snippet?: { title?: string } }[] }>(
      `https://www.googleapis.com/youtube/v3/channels?${qs({ part: "snippet", mine: "true", maxResults: "50" })}`,
      { headers: { authorization: `Bearer ${tok.credentials.accessToken}` } },
    );
    const channels = res.items ?? [];
    // No "400 " prefix: the connect routes show prefix-less provider messages as they are.
    if (!channels.length) throw cantConnect("connect-no-youtube-channel");
    return channels.map((c) => ({ ...tok, externalAccountId: c.id, displayName: c.snippet?.title || c.id }));
  },
  refresh: googleRefresh,
};

const ADWORDS = "https://www.googleapis.com/auth/adwords";
/** Shown when the Cloud project can't read production accounts (Test access only). Fixed text, never Google's. */
export const GOOGLE_ADS_NOT_SET_UP = "Google Ads isn't fully set up on this server yet. Ask your administrator.";

/**
 * Google Ads: one connection per Google login (`sub`, shown by its email); the brand's ad account is chosen
 * afterwards in the picker (server/integrations/google-ads.ts) and lives on the DataSource, with its manager id.
 * Google's client and refresh, like YouTube: no include_granted_scopes, so this token never carries the Analytics or
 * Business Profile scopes. The login must reach at least one Google Ads account, checked through the read-only client
 * (server/data/google-ads.ts) so Google's text never reaches a person. GOOGLE_ADS_ENABLED gates connect in
 * services/connections.ts, never here: refresh must keep working while the feature is off.
 */
const googleAds: Adapter = {
  label: "Google Ads",
  envId: "GOOGLE_CLIENT_ID",
  envSecret: "GOOGLE_CLIENT_SECRET",
  scopes: ["openid", "email", ADWORDS],
  authorizeUrl: (p) => youtube.authorizeUrl(p),
  async exchange(p) {
    const tok = await googleToken(p);
    if (!tok.scopes.includes(ADWORDS)) {
      throw cantConnect("connect-google-ads-permission");
    }
    const me = await call<{ sub: string; email: string }>("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { authorization: `Bearer ${tok.credentials.accessToken}` },
    });
    // A fresh token: nothing to renew (a second 401 is "failed").
    const token = async () => tok.credentials.accessToken;
    // One Google Ads call, counted in the syncs' share and not in a brand's or workspace's cap, so a reconnect still
    // works when the picker's share or one of those is used up (owner, 2026-12-11; google-ads-budget.ts).
    const charged = await chargeGoogleAds("sync", 1, null);
    if (!charged.ok) throw cantConnect("connect-google-ads-allowance", charged.message);
    let accounts: string[];
    try {
      accounts = await listAccessibleCustomers({ current: token, renew: token });
    } catch (e) {
      if (!(e instanceof GoogleAdsStop)) throw e;
      // No "400 " prefix: the connect routes show prefix-less provider messages as they are.
      throw e.flags.projectNotApproved ? cantConnect("ours", GOOGLE_ADS_NOT_SET_UP) : cantConnect("connect-no-answer", "Google didn't answer. Try again in a minute.");
    }
    if (!accounts.length) throw cantConnect("connect-no-google-ads");
    return [{ ...tok, externalAccountId: me.sub, displayName: me.email }];
  },
  refresh: googleRefresh,
};

// The *_secret scopes let a secret board be created, listed and pinned to; they take effect on reconnect.
const PINTEREST_SCOPES = ["user_accounts:read", "boards:read", "boards:write", "boards:read_secret", "boards:write_secret", "pins:read", "pins:write", "pins:write_secret"];

const pinterest: Adapter = {
  label: "Pinterest",
  envId: "PINTEREST_APP_ID",
  envSecret: "PINTEREST_APP_SECRET",
  scopes: PINTEREST_SCOPES,
  authorizeUrl: ({ clientId, redirectUri, state, scope }) =>
    `https://www.pinterest.com/oauth/?${qs({ client_id: clientId, redirect_uri: redirectUri, state, scope, response_type: "code" })}`,
  async exchange({ code, clientId, secret, redirectUri }) {
    // Pinterest v5: Basic auth with the app id/secret; access ~30 days, refresh token ~1 year. Tokens belong to one
    // environment (production or the API Sandbox), so the token calls use PINTEREST_API_BASE too (pinterest-api.ts).
    const tok = await call<{ access_token: string; refresh_token?: string; expires_in: number; scope?: string }>(
      `${pinterestApi()}/oauth/token`,
      {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: qs({ grant_type: "authorization_code", code, redirect_uri: redirectUri }),
      },
    );
    const me = await call<{ id?: string; username: string }>(`${pinterestApi()}/user_account`, {
      headers: { authorization: `Bearer ${tok.access_token}` },
    });
    return [{
      externalAccountId: me.id ?? me.username,
      displayName: `@${me.username}`,
      credentials: { accessToken: tok.access_token, refreshToken: tok.refresh_token },
      tokenExpiresAt: expiry(tok.expires_in),
      scopes: tok.scope ? tok.scope.split(/[ ,]+/) : PINTEREST_SCOPES,
    }];
  },
  async refresh({ credentials, clientId, secret }) {
    if (!credentials.refreshToken) throw new ProviderError("400 No refresh token stored; reconnect the account");
    const tok = await call<{ access_token: string; refresh_token?: string; expires_in: number }>(`${pinterestApi()}/oauth/token`, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: qs({ grant_type: "refresh_token", refresh_token: credentials.refreshToken }),
    });
    return { credentials: { accessToken: tok.access_token, refreshToken: tok.refresh_token ?? credentials.refreshToken }, tokenExpiresAt: expiry(tok.expires_in) };
  },
};

/** A Meta ad account as /me/adaccounts lists it. account_status: see readableAdAccount. */
export type MetaAdAccount = { id: string; name: string; currency: string; timezone_name: string; account_status: number; business?: { id: string; name: string } };
const GRACE_PERIOD = 9;
/**
 * The ad accounts we list, connect and sync: 1 (active) and 9 (in grace period: a payment is due, but Meta still runs
 * the ads and answers their numbers; checked live 2026-12-11). Every other status (2 disabled, 3 unsettled, 7 in review,
 * 101 closed, …) is left out of the lists and stops a sync as "disabled".
 */
export const readableAdAccount = (status: unknown) => status === 1 || status === GRACE_PERIOD;
/** What people are told about an account in its grace period. */
export const adAccountNote = (status: unknown) => (status === GRACE_PERIOD ? "Payment due in Meta" : undefined);
const AD_ACCOUNT_PAGES = 20; // ponytail: 20 × 100 accounts; an agency login with more sees the first 2,000
/**
 * The most ad accounts one Meta login or system token may connect. Each is its own connection, saved one by one in a
 * single transaction, and a business runs a few. On the website the person chooses, so it bounds what they tick
 * (services/login-choice.ts); where every account is saved at once (a system token, the phone app's connect) more
 * means an agency login that should be narrowed in Business Manager, refused with tooManyAdAccounts' message.
 */
export const MAX_AD_ACCOUNTS = 50;
export const tooManyAdAccounts = (count: number) =>
  `This Meta login can see ${count} ad accounts; at most ${MAX_AD_ACCOUNTS} can be connected. Use a login or system user that has only this business's ad accounts.`;

/**
 * The running ad accounts (readableAdAccount) this Meta login can read. The token rides in a header and each page is built from the
 * `after` cursor (never `paging.next`, which carries the token), so no URL here ever holds it. `company`: also ask
 * which business owns each one; most accounts name none. `refused`: also those in a status we don't read.
 */
export async function metaAdAccounts(token: string, { company = false, refused = false } = {}): Promise<MetaAdAccount[]> {
  const out: MetaAdAccount[] = [];
  let after: string | undefined;
  for (let i = 0; i < AD_ACCOUNT_PAGES; i++) {
    const page = await call<{ data?: MetaAdAccount[]; paging?: { cursors?: { after?: string }; next?: string } }>(
      `${GRAPH}/me/adaccounts?${qs({ fields: `id,name,currency,timezone_name,account_status${company ? ",business{id,name}" : ""}`, limit: "100", ...(after ? { after } : {}) })}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    out.push(...(page.data ?? []).filter((a) => refused || readableAdAccount(a.account_status)));
    after = page.paging?.cursors?.after;
    if (!page.paging?.next || !after) break; // `next` only says another page exists; it is never fetched
  }
  return out;
}

const META_ADS_SCOPES = ["ads_read"];
const SIXTY_DAYS_S = 60 * 86_400;

/**
 * One connection per ad account, all sharing the token: the personal login (60-day expiry) and the pasted system user
 * token (tokenExpiresAt null: it never expires, which is how a system token is told apart).
 */
export function metaAccountsToConnections(accounts: MetaAdAccount[], token: string, tokenExpiresAt: Date | null, scopes: string[]): ConnectedAccount[] {
  return accounts.map((a) => ({
    externalAccountId: a.id, // "act_123"
    displayName: a.name,
    credentials: { accessToken: token },
    tokenExpiresAt,
    scopes,
    detail: a.currency,
    group: a.business?.name,
    note: adAccountNote(a.account_status),
  }));
}

/**
 * Meta ad accounts: their own login (same Meta app as META), asking ads_read only, so Facebook Pages logins never
 * gain ad access. The 60-day user token can't be refreshed without the person (noRefresh); one connection per account.
 */
const metaAds: Adapter = {
  label: "Meta Ads",
  envId: "META_APP_ID",
  envSecret: "META_APP_SECRET",
  scopes: META_ADS_SCOPES,
  noRefresh: true,
  authorizeUrl: ({ clientId, redirectUri, state, scope }) =>
    `https://www.facebook.com/v23.0/dialog/oauth?${qs({ client_id: clientId, redirect_uri: redirectUri, state, scope, response_type: "code" })}`,
  async exchange({ code, clientId, secret, redirectUri }) {
    const short = await call<{ access_token: string }>(
      `${GRAPH}/oauth/access_token?${qs({ client_id: clientId, client_secret: secret, redirect_uri: redirectUri, code })}`,
    );
    const long = await call<{ access_token: string; expires_in?: number }>(
      `${GRAPH}/oauth/access_token?${qs({ grant_type: "fb_exchange_token", client_id: clientId, client_secret: secret, fb_exchange_token: short.access_token })}`,
    );
    const auth = { headers: { authorization: `Bearer ${long.access_token}` } };
    // The dialog lets people untick ads_read and still come back with a code.
    const perms = await call<{ data?: { permission: string; status: string }[] }>(`${GRAPH}/me/permissions`, auth);
    if (!perms.data?.some((p) => p.permission === "ads_read" && p.status === "granted")) {
      throw cantConnect("connect-meta-ads-permission");
    }
    // The company is only a heading in the list: refused, the accounts come without it.
    const accounts = await metaAdAccounts(long.access_token, { company: true }).catch((e: unknown) => {
      if (!(e instanceof ProviderError)) throw e;
      return metaAdAccounts(long.access_token);
    });
    if (!accounts.length) throw cantConnect("connect-no-meta-ads");
    // Meta sometimes leaves expires_in out of the long-lived answer; it is 60 days.
    // Always an expiry: a connection without one holds a system user token (saveConnections' keep rule).
    const tokenExpiresAt = expiry(long.expires_in || SIXTY_DAYS_S);
    return metaAccountsToConnections(accounts, long.access_token, tokenExpiresAt, META_ADS_SCOPES);
  },
};

const LINKEDIN_ACL_PAGES = 20; // ponytail: 20 reads of the 100 a day; a login with roles on more than 2,000 Pages sees the first ones

/** The company Pages this login may post to (organization ids). A Page comes once per role the person has on it. */
async function linkedinPageIds(token: string): Promise<string[]> {
  const ids = new Set<string>();
  for (let i = 0, start = 0; i < LINKEDIN_ACL_PAGES; i++) {
    const page = await call<{ elements?: { role?: string; state?: string; organization?: string; organizationTarget?: string }[]; paging?: { links?: { rel?: string }[] } }>(
      `${LINKEDIN_REST}/organizationAcls?${qs({ q: "roleAssignee", state: "APPROVED", count: "100", start: String(start) })}`,
      { headers: linkedinHeaders(token) },
    );
    const rows = page.elements ?? [];
    for (const r of rows) {
      const id = /^urn:li:organization:(\d+)$/.exec(r.organization ?? r.organizationTarget ?? "")?.[1];
      if (id && r.state === "APPROVED" && LINKEDIN_POSTING_ROLES.includes(r.role ?? "")) ids.add(id);
    }
    start += rows.length; // `next` only says there is more; its address is never fetched
    if (!rows.length || !page.paging?.links?.some((l) => l.rel === "next")) break;
  }
  return [...ids];
}

/**
 * LinkedIn company Pages: one connection per Page, all sharing the person's 60-day token. Nothing renews it (noRefresh): a
 * renewal token is only given to some apps, so one that comes is not kept. When the login ends each Page fails, and is
 * marked, on its own; one reconnect with all of them ticked repairs them together. LINKEDIN_ENABLED gates connecting in
 * services/connections.ts, never here.
 */
const linkedin: Adapter = {
  label: "LinkedIn",
  envId: "LINKEDIN_CLIENT_ID",
  envSecret: "LINKEDIN_CLIENT_SECRET",
  scopes: LINKEDIN_SCOPES,
  noRefresh: true,
  authorizeUrl: ({ clientId, redirectUri, state, scope }) =>
    `https://www.linkedin.com/oauth/v2/authorization?${qs({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, state, scope: scope.replaceAll(",", " ") })}`,
  async exchange({ code, clientId, secret, redirectUri }) {
    const tok = await call<{ access_token: string; expires_in?: number; scope?: string }>(
      "https://www.linkedin.com/oauth/v2/accessToken",
      form({ grant_type: "authorization_code", code, client_id: clientId, client_secret: secret, redirect_uri: redirectUri }),
    );
    const scopes = tok.scope ? tok.scope.split(/[ ,]+/) : LINKEDIN_PAGE_SCOPES; // not said: what every login asks for at least
    if (LINKEDIN_NEEDS.some((s) => !scopes.includes(s))) throw cantConnect("connect-permission-missing");
    const ids = await linkedinPageIds(tok.access_token);
    if (!ids.length) throw cantConnect("connect-no-linkedin-page");
    type Org = { localizedName?: string; vanityName?: string };
    const names = new Map<string, Org>();
    for (let i = 0; i < ids.length; i += 50) {
      const found = await call<{ results?: Record<string, Org> }>(`${LINKEDIN_REST}/organizationsLookup?ids=List(${ids.slice(i, i + 50).join(",")})`, { headers: linkedinHeaders(tok.access_token) });
      for (const [id, org] of Object.entries(found.results ?? (found as Record<string, Org>))) names.set(id, org);
    }
    const tokenExpiresAt = expiry(tok.expires_in || SIXTY_DAYS_S);
    return ids.map((id) => {
      const org = names.get(id);
      return {
        externalAccountId: id,
        displayName: org?.localizedName || `LinkedIn Page ${id}`,
        credentials: { accessToken: tok.access_token },
        tokenExpiresAt,
        scopes,
        ...(org?.vanityName && { detail: org.vanityName }),
      };
    });
  },
};

type XToken = { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string };
const X_TOKEN_S = 2 * 3_600;

/** X's token endpoints, as a confidential client: the app's keys ride in the Basic header, never in the body. */
const xToken = (path: "token" | "revoke", keys: { clientId: string; secret: string }, body: Record<string, string>, timeoutMs?: number) =>
  call<XToken>(`${X_API}/oauth2/${path}`, {
    method: "POST",
    headers: { authorization: `Basic ${Buffer.from(`${keys.clientId}:${keys.secret}`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded" },
    body: qs(body),
  }, timeoutMs);

/** Ends one of the account's tokens at X (its access or refresh token). */
export const revokeXToken = (token: string, keys: { clientId: string; secret: string }) => xToken("revoke", keys, { token }, 5_000);

/**
 * An X account. The access lasts two hours and renews itself; each renewal may end the refresh token it used, so only one
 * runs at a time (services/connections.ts). X_ENABLED gates connecting there, never here.
 */
const x: Adapter = {
  label: "X",
  envId: "X_CLIENT_ID",
  envSecret: "X_CLIENT_SECRET",
  scopes: X_SCOPES,
  pkce: true,
  authorizeUrl: ({ clientId, redirectUri, state, scope, codeChallenge }) =>
    `https://x.com/i/oauth2/authorize?${qs({
      response_type: "code", client_id: clientId, redirect_uri: redirectUri, state, scope: scope.replaceAll(",", " "),
      code_challenge: codeChallenge ?? "", code_challenge_method: "S256",
    })}`,
  async exchange({ code, clientId, secret, redirectUri, codeVerifier }) {
    if (!codeVerifier) throw cantConnect("connect-expired");
    const tok = await xToken("token", { clientId, secret }, { grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: codeVerifier });
    if (!tok.access_token) throw cantConnect("connect-no-answer");
    const scopes = tok.scope ? tok.scope.split(/[ ,]+/) : X_SCOPES;
    // Without a refresh token the access would end two hours from now.
    if (!tok.refresh_token || !scopes.includes("tweet.write")) throw cantConnect("connect-permission-missing");
    const me = (await call<{ data?: { id?: string; username?: string; subscription_type?: string; verified_type?: string } }>(
      `${X_API}/users/me?${qs({ "user.fields": "verified_type,subscription_type" })}`, { headers: { authorization: `Bearer ${tok.access_token}` } },
    )).data;
    if (!me?.id || !me.username) throw cantConnect("connect-no-answer");
    return [{
      externalAccountId: me.id,
      displayName: `@${me.username}`,
      credentials: { accessToken: tok.access_token, refreshToken: tok.refresh_token },
      tokenExpiresAt: expiry(tok.expires_in || X_TOKEN_S),
      scopes,
      // No subscription named: its check mark instead ("blue", "business" and "government" post long texts too, "none" doesn't).
      xTier: String(me.subscription_type || me.verified_type || "").slice(0, 40) || null,
    }];
  },
  async refresh({ credentials, clientId, secret }) {
    if (!credentials.refreshToken) throw new ProviderError("400 No refresh token stored; reconnect the account", 400);
    const tok = await xToken("token", { clientId, secret }, { grant_type: "refresh_token", refresh_token: credentials.refreshToken });
    if (!tok.access_token) throw new ProviderError("X renewed the access without naming it");
    // Answering without a new refresh token keeps the old one.
    return { credentials: { accessToken: tok.access_token, refreshToken: tok.refresh_token ?? credentials.refreshToken }, tokenExpiresAt: expiry(tok.expires_in || X_TOKEN_S) };
  },
};

export const PROVIDERS: Record<OAuthProvider, Adapter> = {
  PINTEREST: pinterest,
  META: {
    label: "Facebook Pages",
    envId: "META_APP_ID",
    envSecret: "META_APP_SECRET",
    scopes: ["pages_show_list", "pages_manage_posts", "pages_read_engagement", "read_insights", "business_management", "pages_messaging"],
    authorizeUrl: ({ clientId, redirectUri, state, scope }) =>
      `https://www.facebook.com/v23.0/dialog/oauth?${qs({ client_id: clientId, redirect_uri: redirectUri, state, scope, response_type: "code" })}`,
    async exchange({ code, clientId, secret, redirectUri }) {
      const short = await call<{ access_token: string }>(
        `${GRAPH}/oauth/access_token?${qs({ client_id: clientId, client_secret: secret, redirect_uri: redirectUri, code })}`,
      );
      const long = await call<{ access_token: string }>(
        `${GRAPH}/oauth/access_token?${qs({ grant_type: "fb_exchange_token", client_id: clientId, client_secret: secret, fb_exchange_token: short.access_token })}`,
      );
      // Page tokens derived from a long-lived user token don't expire. The consent dialog lets
      // the user pick which Pages to grant, but earlier grants come back too (services/login-choice.ts). Graph's default page is 25.
      // ponytail: the first 100 Pages; follow paging.cursors.after if a login ever has more.
      const pages = await call<{ data: { id: string; name: string; access_token: string }[] }>(
        `${GRAPH}/me/accounts?${qs({ fields: "id,name,access_token", limit: "100", access_token: long.access_token })}`,
      );
      if (!pages.data.length) throw cantConnect("connect-no-page");
      return pages.data.map((p) => ({
        externalAccountId: p.id,
        displayName: p.name,
        credentials: { accessToken: p.access_token },
        tokenExpiresAt: null,
        scopes: PROVIDERS.META.scopes,
      }));
    },
  },
  INSTAGRAM: {
    label: "Instagram",
    envId: "INSTAGRAM_APP_ID",
    envSecret: "INSTAGRAM_APP_SECRET",
    scopes: ["instagram_business_basic", "instagram_business_content_publish", "instagram_business_manage_insights", "instagram_business_manage_messages"],
    authorizeUrl: ({ clientId, redirectUri, state, scope }) =>
      `https://www.instagram.com/oauth/authorize?${qs({ client_id: clientId, redirect_uri: redirectUri, state, scope, response_type: "code" })}`,
    async exchange({ code, clientId, secret, redirectUri }) {
      const short = await call<{ access_token: string }>(
        "https://api.instagram.com/oauth/access_token",
        form({ client_id: clientId, client_secret: secret, grant_type: "authorization_code", redirect_uri: redirectUri, code }),
      );
      const long = await call<{ access_token: string; expires_in: number }>(
        `https://graph.instagram.com/access_token?${qs({ grant_type: "ig_exchange_token", client_secret: secret, access_token: short.access_token })}`,
      );
      const me = await call<{ user_id: string; username: string }>(
        `https://graph.instagram.com/v23.0/me?${qs({ fields: "user_id,username", access_token: long.access_token })}`,
      );
      return [{
        externalAccountId: me.user_id,
        displayName: `@${me.username}`,
        credentials: { accessToken: long.access_token },
        tokenExpiresAt: expiry(long.expires_in),
        scopes: PROVIDERS.INSTAGRAM.scopes,
      }];
    },
    // Long-lived tokens (60 days) refresh themselves once they're at least a day old.
    async refresh({ credentials }) {
      const t = await call<{ access_token: string; expires_in: number }>(
        `https://graph.instagram.com/refresh_access_token?${qs({ grant_type: "ig_refresh_token", access_token: credentials.accessToken })}`,
      );
      return { credentials: { accessToken: t.access_token }, tokenExpiresAt: expiry(t.expires_in) };
    },
  },
  THREADS: {
    label: "Threads",
    envId: "THREADS_APP_ID",
    envSecret: "THREADS_APP_SECRET",
    scopes: ["threads_basic", "threads_content_publish", "threads_manage_insights"],
    authorizeUrl: ({ clientId, redirectUri, state, scope }) =>
      `https://threads.net/oauth/authorize?${qs({ client_id: clientId, redirect_uri: redirectUri, state, scope, response_type: "code" })}`,
    async exchange({ code, clientId, secret, redirectUri }) {
      const short = await call<{ access_token: string }>(
        "https://graph.threads.net/oauth/access_token",
        form({ client_id: clientId, client_secret: secret, grant_type: "authorization_code", redirect_uri: redirectUri, code }),
      );
      const long = await call<{ access_token: string; expires_in: number }>(
        `https://graph.threads.net/access_token?${qs({ grant_type: "th_exchange_token", client_secret: secret, access_token: short.access_token })}`,
      );
      const me = await call<{ id: string; username: string }>(
        `https://graph.threads.net/v1.0/me?${qs({ fields: "id,username", access_token: long.access_token })}`,
      );
      return [{
        externalAccountId: me.id,
        displayName: `@${me.username}`,
        credentials: { accessToken: long.access_token },
        tokenExpiresAt: expiry(long.expires_in),
        scopes: PROVIDERS.THREADS.scopes,
      }];
    },
    async refresh({ credentials }) {
      const t = await call<{ access_token: string; expires_in: number }>(
        `https://graph.threads.net/refresh_access_token?${qs({ grant_type: "th_refresh_token", access_token: credentials.accessToken })}`,
      );
      return { credentials: { accessToken: t.access_token }, tokenExpiresAt: expiry(t.expires_in) };
    },
  },
  GOOGLE: {
    label: "Google Analytics & Search Console",
    envId: "GOOGLE_CLIENT_ID",
    envSecret: "GOOGLE_CLIENT_SECRET",
    scopes: [
      "openid",
      "email",
      "https://www.googleapis.com/auth/analytics.readonly",
      "https://www.googleapis.com/auth/webmasters.readonly",
    ],
    authorizeUrl: ({ clientId, redirectUri, state, scope }) =>
      `https://accounts.google.com/o/oauth2/v2/auth?${qs({
        client_id: clientId, redirect_uri: redirectUri, state, scope: scope.replaceAll(",", " "),
        response_type: "code", access_type: "offline", prompt: "consent", include_granted_scopes: "true",
      })}`,
    async exchange(p) {
      const tok = await googleToken(p);
      const me = await call<{ sub: string; email: string }>("https://openidconnect.googleapis.com/v1/userinfo", {
        headers: { authorization: `Bearer ${tok.credentials.accessToken}` },
      });
      return [{ ...tok, externalAccountId: me.sub, displayName: me.email }];
    },
    refresh: googleRefresh,
  },
  GOOGLE_BUSINESS: {
    label: "Google Business Profile",
    envId: "GOOGLE_CLIENT_ID",
    envSecret: "GOOGLE_CLIENT_SECRET",
    scopes: ["openid", "email", "https://www.googleapis.com/auth/business.manage"],
    authorizeUrl: (p) => PROVIDERS.GOOGLE.authorizeUrl(p),
    // One connection per location the Google account manages, like Facebook Pages. They share the account's tokens.
    async exchange(p) {
      const tok = await googleToken(p);
      const auth = { headers: { authorization: `Bearer ${tok.credentials.accessToken}` } };
      const accounts = await call<{ accounts?: { name: string }[] }>("https://mybusinessaccountmanagement.googleapis.com/v1/accounts", auth);
      const out: ConnectedAccount[] = [];
      // ponytail: first page of accounts and of each account's locations (100); paginate if someone manages more.
      for (const a of accounts.accounts ?? []) {
        // One account Google refuses (a personal account, a location group, quota) mustn't lose the others.
        const locs = await call<{ locations?: { name: string; title: string; storefrontAddress?: StorefrontAddress }[] }>(
          `https://mybusinessbusinessinformation.googleapis.com/v1/${a.name}/locations?${qs({ readMask: "name,title,storefrontAddress", pageSize: "100" })}`,
          auth,
        ).catch((e: unknown) => (console.warn("[integrations] google_business locations", a.name, e), {} as { locations?: undefined }));
        for (const l of locs.locations ?? []) out.push({ ...tok, externalAccountId: `${a.name}/${l.name}`, displayName: l.title, detail: addressLine(l.storefrontAddress) ?? undefined }); // accounts/1/locations/2: the v4 path
      }
      // No "400 " prefix: the connect routes show prefix-less provider messages as they are.
      if (!out.length) throw cantConnect("connect-no-business-profile");
      return out;
    },
    refresh: googleRefresh,
  },
  REDDIT: {
    label: "Reddit",
    envId: "REDDIT_CLIENT_ID",
    envSecret: "REDDIT_CLIENT_SECRET",
    scopes: ["identity", "read", "submit", "history"],
    authorizeUrl: ({ clientId, redirectUri, state, scope }) =>
      `https://www.reddit.com/api/v1/authorize?${qs({
        client_id: clientId, redirect_uri: redirectUri, state, scope: scope.replaceAll(",", " "),
        response_type: "code", duration: "permanent",
      })}`,
    async exchange({ code, clientId, secret, redirectUri }) {
      const tok = await call<{ access_token: string; refresh_token?: string; expires_in: number; scope: string }>(
        "https://www.reddit.com/api/v1/access_token",
        {
          method: "POST",
          headers: {
            authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
            "content-type": "application/x-www-form-urlencoded",
            "user-agent": REDDIT_UA,
          },
          body: qs({ grant_type: "authorization_code", code, redirect_uri: redirectUri }),
        },
      );
      const me = await call<{ id: string; name: string }>("https://oauth.reddit.com/api/v1/me", {
        headers: { authorization: `Bearer ${tok.access_token}`, "user-agent": REDDIT_UA },
      });
      return [{
        externalAccountId: me.id,
        displayName: `u/${me.name}`,
        credentials: { accessToken: tok.access_token, refreshToken: tok.refresh_token },
        tokenExpiresAt: expiry(tok.expires_in),
        scopes: tok.scope.split(" "),
      }];
    },
  },
  META_ADS: metaAds,
  YOUTUBE: youtube,
  GOOGLE_ADS: googleAds,
  LINKEDIN: linkedin,
  X: x,
};

/** The providers whose logins can't renew themselves: people are warned before one ends, and reconnect. */
export const noRefreshProviders = () => (Object.keys(PROVIDERS) as OAuthProvider[]).filter((p) => PROVIDERS[p].noRefresh);

/** URL slug ↔ enum. Callback paths match the *_REDIRECT_URI values in .env. */
export const PROVIDER_SLUGS: Record<string, OAuthProvider> = {
  meta: "META",
  instagram: "INSTAGRAM",
  threads: "THREADS",
  google: "GOOGLE",
  google_business: "GOOGLE_BUSINESS",
  reddit: "REDDIT",
  pinterest: "PINTEREST",
  meta_ads: "META_ADS",
  youtube: "YOUTUBE",
  google_ads: "GOOGLE_ADS",
  linkedin: "LINKEDIN",
  x: "X",
};
export const providerSlug = (p: IntegrationProvider) => p.toLowerCase();

// META_REDIRECT_URI, GOOGLE_BUSINESS_REDIRECT_URI, …: by provider name, since GOOGLE and GOOGLE_BUSINESS share app keys.
const envPrefix = (p: OAuthProvider) => p;

export function providerConfig(p: OAuthProvider) {
  const a = PROVIDERS[p];
  const clientId = process.env[a.envId];
  const secret = process.env[a.envSecret];
  const redirectUri =
    process.env[`${envPrefix(p)}_REDIRECT_URI`] || appUrl(`/api/v1/integrations/${providerSlug(p)}/callback`);
  return clientId && secret ? { clientId, secret, redirectUri } : null;
}
