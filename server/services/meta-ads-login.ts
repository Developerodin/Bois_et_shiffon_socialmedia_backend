import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { hashToken } from "@/server/auth/tokens";
import { decryptCredentials, encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { adAccountNote, MAX_AD_ACCOUNTS, metaAccountsToConnections, metaAdsLogin, PROVIDERS, providerConfig } from "@/server/integrations/providers";
import { enqueueJob } from "@/server/jobs/queue";
import { claimConnectState, ConnectionError, disconnectIn, saveConnections } from "@/server/services/connections";

/**
 * Choosing ad accounts after a Meta Ads login on the website. A login often sees other businesses' accounts, so the
 * callback connects nothing: it keeps the login (token and account list, encrypted) on its own OAuth state row, in
 * `codeVerifier`, and Connections opens the list. One row per login, read by its raw state, so a repeated callback or
 * a refresh lands on the same list.
 *
 * The row's life: started (no consumedAt) → consumed, the code being exchanged (no codeVerifier) → waiting for the
 * choice (codeVerifier, 10 more minutes) → finished: saved, cancelled or expired (no codeVerifier, expiresAt passed).
 * A login that is not waiting, or is another person's or brand's, is a LoginGone whatever the reason.
 */
const CHOOSE_MS = 10 * 60_000;
export const CLEAR_LOGIN_JOB = "integrations.clear-login";

type Scope = { workspaceId: string; brandId: string; userId: string };
type Login = { token: string; tokenExpiresAt: string; accounts: { id: string; name: string; currency: string; note: string | null }[] };

/** The login expired, was used or cancelled, or isn't this person's on this brand. */
export class LoginGone extends Error {}
/** What was sent can't be saved as it is: the message says why. Nothing was saved and the login still waits. */
export class ChoiceRefused extends Error {
  constructor(readonly status: 409 | 422, message: string) {
    super(message);
  }
}

const waiting = (scope: { userId: string; workspaceId?: string; brandId?: string }, state: string) => ({
  stateHash: hashToken(state),
  provider: "META_ADS" as const,
  userId: scope.userId,
  workspaceId: scope.workspaceId,
  brandId: scope.brandId,
  consumedAt: { not: null },
  codeVerifier: { not: null },
  expiresAt: { gt: new Date() },
} satisfies Prisma.OAuthStateTransactionWhereInput);
/** Drops the token and ends the login. */
const finished = () => ({ codeVerifier: null, expiresAt: new Date() });

/**
 * The callback: exchange the code once and keep the login for the choice. A repeat of the callback (back button, a
 * double redirect) returns as the first one did while the login waits, and waits for a first one still exchanging.
 */
export async function receiveMetaAdsLogin(input: { state: string; code: string; userId: string }) {
  let claimed;
  try {
    claimed = await claimConnectState({ provider: "META_ADS", state: input.state, userId: input.userId, replay: false });
  } catch (e) {
    if (e instanceof ConnectionError && (await receivedAlready(input))) return;
    throw e;
  }
  const st = claimed.st!; // always there without `replay`
  const cfg = providerConfig("META_ADS");
  if (!cfg) throw new ConnectionError("Provider keys were removed during connect");
  const { token, tokenExpiresAt, accounts } = await metaAdsLogin({ code: input.code, ...cfg });
  const login: Login = { token, tokenExpiresAt: tokenExpiresAt.toISOString(), accounts: accounts.map((a) => ({ id: a.id, name: a.name, currency: a.currency, note: adAccountNote(a.account_status) })) };
  const expiresAt = new Date(Date.now() + CHOOSE_MS);
  await prisma.$transaction(async (tx) => {
    await tx.oAuthStateTransaction.update({ where: { id: st.id }, data: { codeVerifier: encryptCredentials(login), expiresAt } });
    // Nobody may come back to it: its token is cleared a minute after it stops being usable.
    await enqueueJob({ type: CLEAR_LOGIN_JOB, payload: { id: st.id }, runAt: new Date(expiresAt.getTime() + 60_000) }, tx);
  });
}

/** Whether this person's login is waiting for its choice; gives a callback still exchanging the code ~15 s. */
async function receivedAlready({ state, userId }: { state: string; userId: string }) {
  for (let i = 0; i < 30; i++) {
    if (await prisma.oAuthStateTransaction.count({ where: waiting({ userId }, state) })) return true;
    const exchanging = await prisma.oAuthStateTransaction.count({
      where: { stateHash: hashToken(state), provider: "META_ADS", userId, consumedAt: { gt: new Date(Date.now() - 60_000) }, expiresAt: { gt: new Date() } },
    });
    if (!exchanging) return false;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function open(scope: Scope, state: string) {
  const row = await prisma.oAuthStateTransaction.findFirst({ where: waiting(scope, state), select: { codeVerifier: true } });
  if (!row) throw new LoginGone();
  return { sealed: row.codeVerifier!, login: decryptCredentials<Login>(row.codeVerifier!) };
}

/** The accounts this login sees, each with its connection on the brand, if any. Reading uses nothing up. */
export async function listMetaAdsLogin(scope: Scope, state: string) {
  const { login } = await open(scope, state);
  const connected = await prisma.integrationConnection.findMany({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "META_ADS", externalAccountId: { in: login.accounts.map((a) => a.id) }, status: { not: "REVOKED" } },
    select: { externalAccountId: true, updatedAt: true },
  });
  const at = new Map(connected.map((c) => [c.externalAccountId, c.updatedAt.toISOString()]));
  return {
    max: MAX_AD_ACCOUNTS,
    // `updatedAt` comes back with a disconnect, so one connected again since the list was read isn't disconnected.
    accounts: login.accounts.map((a) => ({ ...a, connection: at.has(a.id) ? { updatedAt: at.get(a.id)! } : null })),
  };
}

/**
 * Connect the ticked accounts and disconnect the unticked ones, and use the login up, all in one transaction: a double
 * submit finds the login used (LoginGone), and any failure leaves everything, the login included, as it was, so Save
 * can be pressed again. Ids are checked against the stored list; names come from it too.
 *
 * `disconnect` is what the page said it would disconnect, with the connection as it was shown. One that changed since
 * (someone connected it again) refuses the whole save, to look again; one already disconnected is skipped. Connected
 * accounts this login can't see, or connected since the list was read, aren't in it and stay as they are.
 * Not handled: two people saving overlapping lists at the same moment may deadlock; Postgres ends one save, which then
 * answers as a failed one and can be pressed again.
 */
export async function saveMetaAdsChoice(scope: Scope, state: string, choice: { accountIds: string[]; disconnect: { id: string; updatedAt: Date }[] }) {
  const { sealed, login } = await open(scope, state);
  const ticked = new Set(choice.accountIds);
  const chosen = login.accounts.filter((a) => ticked.has(a.id));
  const listed = new Set(login.accounts.map((a) => a.id));
  if (chosen.length !== ticked.size || choice.disconnect.some((d) => !listed.has(d.id) || ticked.has(d.id))) {
    throw new ChoiceRefused(422, "Some of these accounts aren't in this login's list. Check the list and save again.");
  }
  if (!chosen.length) throw new ChoiceRefused(422, "Tick at least one ad account.");
  if (chosen.length > MAX_AD_ACCOUNTS) throw new ChoiceRefused(422, `At most ${MAX_AD_ACCOUNTS} ad accounts can be connected.`);

  let disconnected = 0;
  const saved = await saveConnections({
    workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "META_ADS", userId: scope.userId,
    accounts: metaAccountsToConnections(chosen, login.token, new Date(login.tokenExpiresAt), PROVIDERS.META_ADS.scopes),
    keep: true, // a personal login never replaces a working system user token
    guard: async (tx) => {
      const { count } = await tx.oAuthStateTransaction.updateMany({ where: { ...waiting(scope, state), codeVerifier: sealed }, data: finished() });
      if (count !== 1) throw new LoginGone();
      for (const d of choice.disconnect) {
        const where = { workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "META_ADS" as const, externalAccountId: d.id, status: { not: "REVOKED" as const } };
        const conn = await tx.integrationConnection.findFirst({ where, select: { id: true } });
        if (!conn) continue;
        if (await disconnectIn(tx, { ...scope, connectionId: conn.id, updatedAt: d.updatedAt })) disconnected++;
        else if (await tx.integrationConnection.count({ where })) {
          throw new ChoiceRefused(409, "Your connected accounts changed while this list was open. Nothing was saved. Check the list and save again.");
        }
      }
    },
  });
  return { connected: saved.length, kept: saved.kept.length, disconnected };
}

/** Cancel: forget the login. Nothing connected changes; one already gone is fine. */
export const cancelMetaAdsLogin = async (scope: Scope, state: string) => {
  await prisma.oAuthStateTransaction.updateMany({ where: waiting(scope, state), data: finished() });
};

/** CLEAR_LOGIN_JOB: the token of a login nobody finished. Runs after it expired; finished ones hold nothing. */
export async function clearLogin(payload: unknown) {
  const { id } = z.object({ id: z.string() }).parse(payload);
  await prisma.oAuthStateTransaction.updateMany({ where: { id, expiresAt: { lte: new Date() } }, data: { codeVerifier: null } });
}
