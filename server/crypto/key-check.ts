import { currentKeyVersion, decryptCredentials, encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { claimTransient, getTransient, putTransient } from "@/server/db/transient";

/**
 * A key check value per credentials key version (owner, 2026-12-08): a known text sealed with that version's key, kept
 * in the database. A server proves it holds the right key for a version by opening it. Only then does an envelope it
 * can't read count as damaged (the account is marked "Needs reconnect"); a server whose key doesn't open it, or that
 * finds none, has a setup problem and never marks (stored-credentials.ts).
 *
 * No server or worker process writes it (owner: "One-off command"): only scripts/credentials-key-check.ts, run by a
 * person on a known-good deployment (see its header for when and how). Until it has run for a version, nothing of that
 * version is ever marked: the safe side.
 */
const CHECK_TEXT = "credentials-key-check";
/** Envelopes the script tries as proof before it writes. */
const PROOF_ROWS = 5;
/** How long a process trusts "no check value" before reading again (it appears when the script runs). */
const MISSING_TTL_MS = 5 * 60_000;

/**
 * The TransientEntry key holding a version's check value. Permanent in a table of short-lived values on purpose (no
 * migration while Settings Phase 2 holds the slot): written with a 100-year expiry, so the worker's pruneOldRows (which
 * deletes only rows whose expiresAt has passed) keeps it. Anything that clears TransientEntry by key or wholesale must
 * leave `credentials:key-check:*`, or every server stops marking until the script runs again (server/db/transient.ts).
 */
export const keyCheckEntry = (version: number) => `credentials:key-check:v${version}`;
const FOREVER_MS = 100 * 365 * 86_400_000;

/** Per process: a version's verdict (a key is fixed for the life of the process; restart after replacing the value). */
const verdicts = new Map<number, boolean>();
/** Per process: when a version was last found without a check value. */
const missingAt = new Map<number, number>();

/** Whether this server decrypts the envelope. */
export function opens(envelope: string) {
  try {
    decryptCredentials(envelope);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether this server holds the right key for `version`: it opens the version's check value. False with no key, a
 * different key, or no check value (read again after 5 minutes). Never writes.
 */
export async function holdsRightKey(version: number, now = Date.now()): Promise<boolean> {
  const known = verdicts.get(version);
  if (known !== undefined) return known;
  const missing = missingAt.get(version);
  if (missing !== undefined && now - missing < MISSING_TTL_MS) return false;
  const sealed = await getTransient<string>(keyCheckEntry(version));
  if (!sealed) {
    missingAt.set(version, now);
    return false;
  }
  missingAt.delete(version);
  let right = false;
  try {
    right = decryptCredentials<string>(sealed) === CHECK_TEXT;
  } catch {
    right = false;
  }
  verdicts.set(version, right);
  return right;
}

export type KeyCheckWrite = "written" | "replaced" | "exists" | "no_key" | "wrong_key" | "not_all";

/**
 * The script's write, for the current key version only. Refuses ("wrong_key") when envelopes of that version are stored
 * and this key opens none of the newest few; ("not_all") when it opens only some of them (mixed keys or a damaged
 * envelope), unless `force`; and ("exists") when a value is there, unless `replace`. Two runs at once keep the first
 * value (claimTransient).
 */
export async function writeKeyCheck({ replace = false, force = false } = {}): Promise<{ version: number; result: KeyCheckWrite; opened: number; tried: number }> {
  const version = currentKeyVersion();
  let sealed: string;
  try {
    sealed = encryptCredentials(CHECK_TEXT, version);
  } catch {
    return { version, result: "no_key", opened: 0, tried: 0 };
  }
  const stored = await prisma.integrationConnection.findMany({
    where: { credentialKeyVersion: version, encryptedCredentials: { startsWith: `v1:${version}:` } },
    select: { encryptedCredentials: true },
    orderBy: { updatedAt: "desc" },
    take: PROOF_ROWS,
  });
  const opened = stored.filter((r) => opens(r.encryptedCredentials!)).length;
  const counts = { opened, tried: stored.length };
  if (stored.length && !opened) return { version, result: "wrong_key", ...counts };
  if (opened < stored.length && !force) return { version, result: "not_all", ...counts };
  if (replace) {
    await putTransient(keyCheckEntry(version), sealed, FOREVER_MS);
    return { version, result: "replaced", ...counts };
  }
  const won = await claimTransient(keyCheckEntry(version), sealed, FOREVER_MS);
  return { version, result: won ? "written" : "exists", ...counts };
}

/** Tests only: forget the per-process verdicts. */
export const forgetKeyVerdicts = () => {
  verdicts.clear();
  missingAt.clear();
};
