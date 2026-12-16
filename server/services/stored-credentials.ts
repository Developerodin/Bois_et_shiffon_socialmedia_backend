import { CredentialKeyMissing, decryptCredentials, UnreadableCredentials } from "@/server/crypto/credentials";
import { holdsRightKey, opens } from "@/server/crypto/key-check";
import { prisma } from "@/server/db/prisma";
import { reconcileProblems } from "@/server/notifications/problems";
import { CredentialsUnavailable, ReconnectNeeded } from "@/server/services/reconnect-needed";
import { ACCOUNT_PROBLEMS, type AccountProblemId } from "@/shared";

/**
 * Mark an account as needing reconnect, and why: `cause` is kept as `problem`, its fixed sentence as `lastError` (what
 * Connections shows). Every caller's mark comes here but AskCart's own renewal, which marks inside its transaction
 * (askcart-token.ts).
 * A refused or expired token (the platform answered, so this server read the token) is marked as before, and so is an
 * account with no stored credentials (AskCart single-store). When this server can't open the stored envelope, the mark
 * also needs the right key for its version (holdsRightKey, key-check.ts): some callers mark on any ReconnectNeeded
 * (shopify-orders-sync), and a server with a wrong or missing key would otherwise show "Needs reconnect" to everyone
 * for accounts that still work (the shared database). One read and one decrypt, on this failure path only. `envelope`:
 * mark only while the row still stores it. `token` (the syncs, which can hold one for minutes): the token that was
 * refused; a row that stores another by now was reconnected or renewed meanwhile and is left alone. Compared by token,
 * not envelope: a renewal during the run stores a new envelope with the very token that was refused. An account whose
 * stored token is empty (AskCart single-store) isn't compared.
 */
export async function markReconnect(connectionId: string, cause: AccountProblemId, envelope?: string, token?: string) {
  const row = await prisma.integrationConnection.findUnique({ where: { id: connectionId }, select: { workspaceId: true, brandId: true, credentialKeyVersion: true, encryptedCredentials: true } });
  if (row?.encryptedCredentials && !opens(row.encryptedCredentials) && !(await holdsRightKey(envelopeVersion(row.encryptedCredentials) ?? row.credentialKeyVersion))) {
    console.error("[connections] not marked: this server doesn't hold the right credentials key (server setup)", connectionId);
    return;
  }
  if (token && row?.encryptedCredentials && opens(row.encryptedCredentials)) {
    const stored = decryptCredentials<{ accessToken?: string }>(row.encryptedCredentials).accessToken;
    if (stored && stored !== token) return;
    envelope = row.encryptedCredentials; // and nothing new was saved since this read
  }
  const { count } = await prisma.integrationConnection.updateMany({
    // With the envelope that failed: a reconnect saved since then stores a new one and is left alone.
    where: { id: connectionId, status: "ACTIVE", ...(envelope ? { encryptedCredentials: envelope } : {}) },
    data: markedWith(cause),
  });
  if (count && row) await reconcileProblems(row);
}

/** What a mark writes. The sentence goes with the cause: toConnectionDto trusts a cause only beside its own sentence. */
export const markedWith = (cause: AccountProblemId) => ({ status: "ERROR" as const, problem: cause, lastError: ACCOUNT_PROBLEMS[cause].text });

/**
 * Why an account was marked, or undefined. A cause counts only beside its own sentence (markedWith): a server from before
 * causes were kept writes its own text and leaves the column, so an old cause never explains a new mark. The ceiling: a
 * cause whose sentence is reworded no longer counts for rows marked before; they keep their stored sentence.
 */
export const causeOf = (c: { problem: string | null; lastError: string | null }) =>
  c.problem !== null && Object.hasOwn(ACCOUNT_PROBLEMS, c.problem) && ACCOUNT_PROBLEMS[c.problem as AccountProblemId].text === c.lastError ? (c.problem as AccountProblemId) : undefined;

/** The cause a brand's account is marked with now, for the result of a sync it stopped; none once it works again. */
export async function markedCause(scope: { workspaceId: string; brandId: string }, connectionId: string) {
  const row = await prisma.integrationConnection.findFirst({ where: { id: connectionId, workspaceId: scope.workspaceId, brandId: scope.brandId, status: "ERROR" }, select: { problem: true, lastError: true } });
  return row ? causeOf(row) : undefined;
}

/** The key version an envelope names (`v1:<version>:…`), or null when it names none. */
function envelopeVersion(envelope: string) {
  const version = Number(envelope.split(":")[1]);
  return Number.isInteger(version) && version > 0 ? version : null;
}

/** Versions whose setup error this process has logged: once per process, not per read. */
const setupLogged = new Set<number>();

/**
 * A connection's stored credentials, for every reader of a platform token (accessToken, askCartToken). When they can't
 * be read:
 * - this server holds the right key for the envelope's version (holdsRightKey: it opens that version's key check value)
 *   and decryption still fails: the envelope is damaged or tampered. The account is marked "Needs reconnect" and the
 *   read throws ReconnectNeeded; only reconnecting stores a readable one again.
 * - otherwise (a different key under that version, no key for it, or no check value written yet): the server's setup.
 *   Logged once per process and thrown as CredentialsUnavailable, a temporary failure (owner, 2026-12-08: "Failed,
 *   retried"), never ReconnectNeeded, which syncs and publishing save as "reconnect" for everyone.
 * Logged with the connection id and the error's class only, never the envelope or its text.
 */
export async function storedCredentials<T>(conn: { id: string; displayName: string; credentialKeyVersion: number }, envelope: string): Promise<T> {
  try {
    return decryptCredentials<T>(envelope);
  } catch (e) {
    if (!(e instanceof UnreadableCredentials) && !(e instanceof CredentialKeyMissing)) throw e;
    const version = envelopeVersion(envelope) ?? conn.credentialKeyVersion;
    if (e instanceof UnreadableCredentials && (await holdsRightKey(version))) {
      const cause = e.cause instanceof Error ? e.cause.constructor.name : typeof e.cause;
      console.error("[connections] stored credentials unreadable", conn.id, cause);
      await markReconnect(conn.id, "saved-access-unreadable", envelope);
      throw new ReconnectNeeded(`${conn.displayName}'s stored access can't be read`);
    }
    if (!setupLogged.has(version)) {
      setupLogged.add(version);
      console.error("[connections] credentials key wrong or missing, or no key check value, for stored credentials (server setup)", conn.id, e.name);
    }
    throw new CredentialsUnavailable("credentials-key");
  }
}

/** Tests only: log the setup error again. */
export const forgetSetupLogged = () => setupLogged.clear();
