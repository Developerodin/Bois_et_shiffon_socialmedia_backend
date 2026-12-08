import { decryptCredentials, UnreadableCredentials } from "@/server/crypto/credentials";
import { ReconnectNeeded } from "@/server/services/reconnect-needed";

/**
 * A connection's stored credentials, for every reader of a platform token (accessToken, askCartToken). An envelope that
 * can't be read (UnreadableCredentials: damaged, or sealed with a key this server doesn't hold) is the account's lost
 * access: ReconnectNeeded, so each route answers as for an expired token instead of a 500 (owner, 2026-12-08). Logged
 * with the connection id and the error's class only, never the envelope or its text.
 * Deliberately not marked ERROR here: a server started with the wrong key (a local one against the shared database)
 * would otherwise mark every account it reads "Needs reconnect" for everyone. A missing key still throws as setup.
 */
export function storedCredentials<T>(conn: { id: string; displayName: string }, envelope: string): T {
  try {
    return decryptCredentials<T>(envelope);
  } catch (e) {
    if (!(e instanceof UnreadableCredentials)) throw e;
    const cause = e.cause instanceof Error ? e.cause.constructor.name : typeof e.cause;
    console.error("[connections] stored credentials unreadable", conn.id, cause);
    throw new ReconnectNeeded(`${conn.displayName}'s stored access can't be read`);
  }
}
