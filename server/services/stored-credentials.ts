import { CredentialKeyMissing, decryptCredentials, UnreadableCredentials } from "@/server/crypto/credentials";
import { holdsRightKey, opens } from "@/server/crypto/key-check";
import { prisma } from "@/server/db/prisma";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";

/**
 * Mark an account as needing reconnect, with a reason people can read in Connections. Every caller's mark comes here.
 * A refused or expired token (the platform answered, so this server read the token) is marked as before, and so is an
 * account with no stored credentials (AskCart single-store). When this server can't open the stored envelope, the mark
 * also needs the right key for its version (holdsRightKey, key-check.ts): some callers mark on any ReconnectNeeded
 * (shopify-orders-sync), and a server with a wrong or missing key would otherwise show "Needs reconnect" to everyone
 * for accounts that still work (the shared database). One read and one decrypt, on this failure path only.
 */
export async function markReconnect(connectionId: string, reason: string) {
  const row = await prisma.integrationConnection.findUnique({ where: { id: connectionId }, select: { credentialKeyVersion: true, encryptedCredentials: true } });
  if (row?.encryptedCredentials && !opens(row.encryptedCredentials) && !(await holdsRightKey(envelopeVersion(row.encryptedCredentials) ?? row.credentialKeyVersion))) {
    console.error("[connections] not marked: this server doesn't hold the right credentials key (server setup)", connectionId);
    return;
  }
  await prisma.integrationConnection.updateMany({
    where: { id: connectionId, status: "ACTIVE" },
    data: { status: "ERROR", lastError: reason.slice(0, 300) },
  });
}

/** The key version an envelope names (`v1:<version>:…`), or null when it names none. */
function envelopeVersion(envelope: string) {
  const version = Number(envelope.split(":")[1]);
  return Number.isInteger(version) && version > 0 ? version : null;
}

/**
 * A connection's stored credentials, for every reader of a platform token (accessToken, askCartToken). When they can't
 * be read, the request answers as for an expired token (ReconnectNeeded) instead of a 500 (owner, 2026-12-08), and:
 * - this server holds the right key for the envelope's version (holdsRightKey) and decryption still fails: the envelope
 *   is damaged or tampered. The account is marked "Needs reconnect"; only reconnecting stores a readable one again.
 * - otherwise (a different key under that version, no key for it, or no check value to prove it): the server's setup.
 *   Logged, never marked: the behaviour before marking existed.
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
      await markReconnect(conn.id, `The saved access can't be read. Reconnect ${conn.displayName}.`);
      throw new ReconnectNeeded(`${conn.displayName}'s stored access can't be read`);
    }
    console.error("[connections] credentials key wrong or missing for stored credentials (server setup)", conn.id, e.name);
    throw new ReconnectNeeded(`${conn.displayName}'s stored access can't be read on this server`);
  }
}
