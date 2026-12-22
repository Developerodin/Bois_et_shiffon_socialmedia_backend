import type { IntegrationProvider, Prisma } from "@prisma/client";
import { z } from "zod";
import { requireBrandAccess } from "@/server/auth/access";
import { hashToken } from "@/server/auth/tokens";
import { decryptCredentials, encryptCredentials } from "@/server/crypto/credentials";
import { startBusinessSync } from "@/server/data/google-business-source";
import { prisma } from "@/server/db/prisma";
import { chooseMetaAdAccount, shownMetaAdAccount } from "@/server/integrations/meta-ads";
import { MAX_LINKEDIN_PAGES } from "@/server/integrations/linkedin-api";
import { MAX_AD_ACCOUNTS, type ConnectedAccount, type OAuthProvider } from "@/server/integrations/providers";
import { enqueueJob } from "@/server/jobs/queue";
import { claimConnectState, ConnectionError, disconnectIn, exchangeCode, keepRule, saveConnections, switchedOff } from "@/server/services/connections";

/**
 * Choosing which of a login's accounts to connect, on the website. A login often sees accounts of other businesses, so
 * the callback connects nothing: it keeps the login (what `exchange` returned: tokens and accounts, encrypted) on its
 * own OAuth state row, in `codeVerifier`, and Connections opens the list. One row per login, read by its raw state, so
 * a repeated callback or a refresh lands on the same list. A login with one account and nothing else connected has
 * nothing to choose and is saved at once. The phone app's connect has no list: completeConnect saves every account.
 *
 * The row's life: started (no consumedAt) → consumed, the code being exchanged (no codeVerifier) → waiting for the
 * choice (codeVerifier, 10 more minutes) → finished: saved, cancelled or expired (no codeVerifier, expiresAt passed).
 * A login that is not waiting, or is another person's or brand's, is a LoginGone whatever the reason.
 */

/** The providers whose login can return several accounts, and the most a brand may connect. 1: Google reviews and posts use one location.
 * The website's list must know each of them (CHOICE in its components/settings/choose-accounts-dialog.tsx), and be
 * released first: one it doesn't know returns to Connections with nothing connected and no message. */
export const CHOOSES: Partial<Record<OAuthProvider, number>> = { META_ADS: MAX_AD_ACCOUNTS, META: 50, YOUTUBE: 50, GOOGLE_BUSINESS: 1, LINKEDIN: MAX_LINKEDIN_PAGES };
const CHOOSE_MS = 10 * 60_000;
export const CLEAR_LOGIN_JOB = "integrations.clear-login";

type Scope = { workspaceId: string; brandId: string; userId: string };

/** The login expired, was used or cancelled, or isn't this person's on this brand. */
export class LoginGone extends Error {}
/** What was sent can't be saved as it is: the message says why. Nothing was saved and the login still waits. */
export class ChoiceRefused extends Error {
  constructor(readonly status: 409 | 422, message: string) {
    super(message);
  }
}

const waiting = (scope: Scope, state: string) => ({
  ...scope,
  stateHash: hashToken(state),
  provider: { in: (Object.keys(CHOOSES) as OAuthProvider[]).filter((p) => !switchedOff(p)) as IntegrationProvider[] },
  consumedAt: { not: null },
  codeVerifier: { not: null },
  expiresAt: { gt: new Date() },
} satisfies Prisma.OAuthStateTransactionWhereInput);
/** Drops the tokens and ends the login. */
const finished = () => ({ codeVerifier: null, expiresAt: new Date() });

/**
 * Meta Ads: the account Analytics shows, set once the connections are saved (outside their transaction: Meta is asked
 * about the account again). false: it couldn't be; the accounts stay connected, and Connections offers the choice again.
 * The account it already shows through this connection is left alone, without asking Meta. Not handled: a crash between the two saves leaves the
 * accounts connected and Analytics as it was; the same button in Connections settles it.
 */
async function showInAnalytics(scope: Scope, accountId: string) {
  try {
    const conn = await prisma.integrationConnection.findFirstOrThrow({ where: { workspaceId: scope.workspaceId, brandId: scope.brandId, provider: "META_ADS", externalAccountId: accountId, status: { not: "REVOKED" } }, select: { id: true } });
    const shown = await shownMetaAdAccount(scope);
    if (shown?.externalId === accountId && shown.connectionId === conn.id) return true;
    await chooseMetaAdAccount(scope, conn.id);
    return true;
  } catch (e) {
    console.warn("[connections] Analytics' ad account not set", scope.brandId, e instanceof Error ? e.name : "error"); // by class only, as the login route does
    return false;
  }
}

/**
 * The callback for a CHOOSES provider: exchange the code once, then keep the login for the choice (`choose`) or, with
 * one account and no other connected, save it. A Meta Ads one is then Analytics' account too, unless Analytics shows
 * another one: `analytics` false, for Connections to ask. A repeat of the callback (back button, a double redirect)
 * answers as the first one did, and waits for a first one still exchanging; it doesn't say `analytics` again, so a
 * failed one isn't asked about then (Analytics itself still links to the choice).
 */
export async function receiveLogin(input: { provider: OAuthProvider; state: string; code: string; userId: string }) {
  const { provider, userId } = input;
  let st;
  try {
    st = (await claimConnectState({ provider, state: input.state, userId, replay: false })).st!; // always there without `replay`
  } catch (e) {
    const before = e instanceof ConnectionError ? await received(input) : null;
    if (!before) throw e;
    return before;
  }
  const scope = { workspaceId: st.workspaceId, brandId: st.brandId };
  const accounts = await exchangeCode(provider, input.code);

  if (accounts.length === 1 && !(await prisma.integrationConnection.count({ where: { ...scope, provider, status: { not: "REVOKED" }, externalAccountId: { not: accounts[0].externalAccountId } } }))) {
    const connections = await saveConnections({
      ...scope, provider, userId, accounts, ...keepRule(provider),
      after: async (tx) => void (await tx.oAuthStateTransaction.update({ where: { id: st.id }, data: finished() })),
    });
    if (provider === "GOOGLE_BUSINESS") await startBusinessSync(scope, userId);
    if (provider !== "META_ADS") return { ...scope, connections };
    const id = accounts[0].externalAccountId;
    const shown = await shownMetaAdAccount(scope);
    return { ...scope, connections, analytics: (!shown || shown.externalId === id) && (await showInAnalytics({ ...scope, userId }, id)) };
  }

  const expiresAt = new Date(Date.now() + CHOOSE_MS);
  await prisma.$transaction(async (tx) => {
    await tx.oAuthStateTransaction.update({ where: { id: st.id }, data: { codeVerifier: encryptCredentials(accounts), expiresAt } });
    // Nobody may come back to it: its tokens are cleared a minute after it stops being usable.
    await enqueueJob({ type: CLEAR_LOGIN_JOB, payload: { id: st.id }, runAt: new Date(expiresAt.getTime() + 60_000) }, tx);
  });
  return { choose: true as const };
}

/**
 * What a repeated callback answers: the choice still waiting, or what the login connected. Gives a first callback that
 * is still exchanging the code ~15 s. null: nowhere to go (its exchange failed, or it was cancelled or expired).
 */
async function received({ provider, state, userId }: { provider: OAuthProvider; state: string; userId: string }) {
  for (let i = 0; i < 30; i++) {
    const row = await prisma.oAuthStateTransaction.findFirst({ where: { stateHash: hashToken(state), provider, userId, consumedAt: { not: null } }, select: { workspaceId: true, brandId: true, consumedAt: true, expiresAt: true, codeVerifier: true } });
    if (!row) return null;
    if (row.expiresAt <= new Date()) {
      const { workspaceId, brandId } = row;
      await requireBrandAccess(workspaceId, brandId, userId);
      const connections = await prisma.integrationConnection.findMany({ where: { workspaceId, brandId, provider, connectedByUserId: userId, status: "ACTIVE", updatedAt: { gte: row.consumedAt! } } });
      return connections.length ? { workspaceId, brandId, connections } : null;
    }
    if (row.codeVerifier) return { choose: true as const };
    if (Date.now() - row.consumedAt!.getTime() > 60_000) return null; // its exchange failed
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

async function open(scope: Scope, state: string) {
  const row = await prisma.oAuthStateTransaction.findFirst({ where: waiting(scope, state), select: { provider: true, codeVerifier: true } });
  if (!row) throw new LoginGone();
  const provider = row.provider as OAuthProvider;
  const accounts = decryptCredentials<(Omit<ConnectedAccount, "tokenExpiresAt"> & { tokenExpiresAt: string | null })[]>(row.codeVerifier!);
  return {
    provider,
    max: CHOOSES[provider]!,
    sealed: row.codeVerifier!,
    accounts: accounts.map((a): ConnectedAccount => ({ ...a, tokenExpiresAt: a.tokenExpiresAt === null ? null : new Date(a.tokenExpiresAt) })),
  };
}

/**
 * The accounts this login sees, each with its connection on the brand, if any. Reading uses nothing up. Fields are
 * picked one by one: an account here also holds its token.
 */
export async function listLogin(scope: Scope, state: string) {
  const { provider, max, accounts } = await open(scope, state);
  const connected = await prisma.integrationConnection.findMany({
    where: { workspaceId: scope.workspaceId, brandId: scope.brandId, provider, status: { not: "REVOKED" } },
    select: { id: true, externalAccountId: true, displayName: true, status: true, updatedAt: true },
    orderBy: { createdAt: "asc" },
  });
  const scheduled = await prisma.publicationAttempt.groupBy({ by: ["connectionId"], where: { connectionId: { in: connected.map((c) => c.id) }, status: "SCHEDULED" }, _count: { _all: true } });
  const seen = new Set(accounts.map((a) => a.externalAccountId));
  const listed = connected.filter((c) => seen.has(c.externalAccountId));
  // One only: the connected one in use now (google/business.ts reads the oldest working one).
  const inUse = listed.find((c) => c.status === "ACTIVE") ?? listed[0];
  const shown = provider === "META_ADS" ? await shownMetaAdAccount(scope) : null;
  const keep = shown && connected.find((c) => c.id === shown.connectionId && !seen.has(c.externalAccountId));
  return {
    max,
    /** Meta Ads: the account Analytics shows now (null: none yet), and the same one as `keep` when this login can't see
     * it and it is still connected: it can stay the one shown. */
    ...(provider === "META_ADS" && { analytics: shown?.externalId ?? null, keep: keep ? { id: keep.externalAccountId, name: keep.displayName } : null }),
    /** Connected ones this login can't see: they stay connected. */
    others: connected.filter((c) => !seen.has(c.externalAccountId)).map((c) => c.displayName),
    accounts: accounts.map((a) => {
      const c = listed.find((l) => l.externalAccountId === a.externalAccountId);
      return {
        id: a.externalAccountId,
        name: a.displayName,
        detail: a.detail ?? null,
        group: a.group ?? null,
        note: a.note ?? null,
        /** Ticked when the list opens. */
        selected: !!c && (max > 1 || c === inUse),
        // `updatedAt` comes back with a disconnect, so one connected again since the list was read isn't disconnected.
        connection: c ? { updatedAt: c.updatedAt.toISOString(), scheduled: scheduled.find((s) => s.connectionId === c.id)?._count._all ?? 0 } : null,
      };
    }),
  };
}

/**
 * Connect the ticked accounts and disconnect the unticked ones, and use the login up, all in one transaction: a double
 * submit finds the login used (LoginGone), and any failure leaves everything, the login included, as it was, so Save
 * can be pressed again. Ids are checked against the stored list; names and tokens come from it too.
 *
 * `disconnect` is what the page said it would disconnect, with the connection as it was shown. One that changed since
 * (someone connected it again) refuses the whole save, to look again; one already disconnected is skipped. Connected
 * accounts this login can't see, or connected since the list was read, aren't in it and stay as they are.
 * `analytics` (Meta Ads): which of the ticked accounts Analytics shows from now on. Not sent: it stays as it is (the
 * page keeps the account it shows, or is an older one).
 * The answer's `analytics` says whether that worked; the connections are saved either way.
 * Not handled: two people saving overlapping lists at the same moment may deadlock; Postgres ends one save, which then
 * answers as a failed one and can be pressed again.
 */
export async function saveChoice(scope: Scope, state: string, choice: { accountIds: string[]; disconnect: { id: string; updatedAt: Date }[]; analytics?: string }) {
  const { provider, max, sealed, accounts } = await open(scope, state);
  const ticked = new Set(choice.accountIds);
  const chosen = accounts.filter((a) => ticked.has(a.externalAccountId));
  const listed = new Set(accounts.map((a) => a.externalAccountId));
  if (chosen.length !== ticked.size || new Set(choice.disconnect.map((d) => d.id)).size !== choice.disconnect.length || choice.disconnect.some((d) => !listed.has(d.id) || ticked.has(d.id))) {
    throw new ChoiceRefused(422, "Some of these accounts aren't in this login's list. Check the list and save again.");
  }
  if (!chosen.length) throw new ChoiceRefused(422, "Choose at least one account.");
  if (choice.analytics !== undefined && (provider !== "META_ADS" || !ticked.has(choice.analytics))) throw new ChoiceRefused(422, "Choose the account Analytics shows from the ticked ones.");
  if (chosen.length > max) throw new ChoiceRefused(422, `At most ${max} can be connected.`);

  let disconnected = 0;
  let cancelledPosts = 0;
  const saved = await saveConnections({
    workspaceId: scope.workspaceId, brandId: scope.brandId, provider, userId: scope.userId, accounts: chosen, ...keepRule(provider),
    guard: async (tx) => {
      const { count } = await tx.oAuthStateTransaction.updateMany({ where: { ...waiting(scope, state), codeVerifier: sealed }, data: finished() });
      if (count !== 1) throw new LoginGone();
      const changed = () => new ChoiceRefused(409, "Your connected accounts changed while this list was open. Nothing was saved. Check the list and save again.");
      const connected = { workspaceId: scope.workspaceId, brandId: scope.brandId, provider, status: { not: "REVOKED" as const } };
      const leaving = await tx.integrationConnection.findMany({ where: { ...connected, externalAccountId: { in: choice.disconnect.map((d) => d.id) } }, select: { id: true, externalAccountId: true } });
      // ponytail: one by one, 3 to 5 statements each. ~40 at once over a 150 ms link reaches TX's 20 s; batch them then.
      for (const { id, externalAccountId } of leaving) {
        const done = await disconnectIn(tx, { ...scope, connectionId: id, updatedAt: choice.disconnect.find((d) => d.id === externalAccountId)!.updatedAt });
        if (done) {
          disconnected++;
          cancelledPosts += done.cancelled;
        } else if (await tx.integrationConnection.count({ where: { ...connected, id } })) {
          throw changed();
        }
      }
      // One only: another of this list connected since it was read (a second list open) would stay beside the pick.
      if (max === 1 && (await tx.integrationConnection.count({ where: { ...connected, externalAccountId: { in: [...listed].filter((id) => !ticked.has(id)) } } }))) throw changed();
    },
  });
  if (provider === "GOOGLE_BUSINESS") await startBusinessSync(scope, scope.userId);
  const analytics = choice.analytics === undefined ? {} : { analytics: await showInAnalytics(scope, choice.analytics) };
  return { connected: saved.length, kept: saved.kept.length, disconnected, cancelledPosts, ...analytics };
}

/** Cancel: forget the login. Nothing connected changes; one already gone is fine. */
export const cancelLogin = async (scope: Scope, state: string) => {
  await prisma.oAuthStateTransaction.updateMany({ where: waiting(scope, state), data: finished() });
};

/** CLEAR_LOGIN_JOB: the tokens of a login nobody finished. Runs after it expired; finished ones hold nothing. */
export async function clearLogin(payload: unknown) {
  const { id } = z.object({ id: z.string() }).parse(payload);
  await prisma.oAuthStateTransaction.updateMany({ where: { id, expiresAt: { lte: new Date() } }, data: { codeVerifier: null } });
}
