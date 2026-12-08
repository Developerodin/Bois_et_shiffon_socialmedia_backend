import { CredentialKeyMissing, decryptCredentials, heldKeyVersions, UnreadableCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";

/**
 * Mark an account as needing reconnect, with a reason people can read in Connections. Every caller's mark comes here.
 * Only an account whose key version this server holds is marked: a server without that key (a local one against the
 * shared database, or a key left out of a deploy) can't have read its token, so whatever failed is the server's setup,
 * and marking would show "Needs reconnect" to everyone for an account that still works. One write, the version filtered
 * in it; an account with no stored credentials (AskCart single-store) is marked as before.
 */
export async function markReconnect(connectionId: string, reason: string) {
  const held = heldKeyVersions();
  await prisma.integrationConnection.updateMany({
    where: { id: connectionId, status: "ACTIVE", ...(held === "all" ? {} : { OR: [{ encryptedCredentials: null }, { credentialKeyVersion: { in: held } }] }) },
    data: { status: "ERROR", lastError: reason.slice(0, 300) },
  });
}

/**
 * A connection's stored credentials, for every reader of a platform token (accessToken, askCartToken). When they can't
 * be read the request answers as for an expired token (ReconnectNeeded) instead of a 500 (owner, 2026-12-08), and:
 * - the server holds the envelope's key version and decryption still fails (damaged, tampered): the account is marked
 *   "Needs reconnect" in Connections; only reconnecting stores a readable envelope again;
 * - the server has no key for that version, or none at all (CredentialKeyMissing): a setup error. Logged, never
 *   marked (markReconnect also refuses it, for callers that mark on any ReconnectNeeded).
 * ceiling: a server holding a *different* key under the same version number can't be told from a damaged envelope
 * (AES-GCM fails the same way), so it would mark what it reads; keys are per version, never swapped in place.
 * Logged with the connection id and the error's class only, never the envelope or its text.
 */
export async function storedCredentials<T>(conn: { id: string; displayName: string }, envelope: string): Promise<T> {
  try {
    return decryptCredentials<T>(envelope);
  } catch (e) {
    if (e instanceof CredentialKeyMissing) {
      console.error("[connections] no credential key for stored credentials (server setup)", conn.id, e.name);
      throw new ReconnectNeeded(`${conn.displayName}'s stored access can't be read on this server`);
    }
    if (!(e instanceof UnreadableCredentials)) throw e;
    const cause = e.cause instanceof Error ? e.cause.constructor.name : typeof e.cause;
    console.error("[connections] stored credentials unreadable", conn.id, cause);
    await markReconnect(conn.id, `The saved access can't be read. Reconnect ${conn.displayName}.`);
    throw new ReconnectNeeded(`${conn.displayName}'s stored access can't be read`);
  }
}
