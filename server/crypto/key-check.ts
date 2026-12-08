import { CredentialKeyMissing, currentKeyVersion, decryptCredentials, encryptCredentials } from "@/server/crypto/credentials";
import { prisma } from "@/server/db/prisma";
import { claimTransient, getTransient } from "@/server/db/transient";

/**
 * A key check value per credentials key version (owner, 2026-12-08): a known text sealed with that version's key, kept
 * in the database. A server proves it holds the right key for a version by opening it. Only then does an envelope it
 * can't read count as damaged (the account is marked "Needs reconnect"); a server whose key doesn't open it, or that has
 * no key, has a setup problem and never marks (stored-credentials.ts).
 *
 * Stored in TransientEntry (no migration), with an expiry far enough off that the worker's sweep never takes it.
 * Written by the first server holding that version that starts (ensureKeyCheck from instrumentation.ts and the worker),
 * through claimTransient: an insert that loses to another server's insert keeps the first value, and both then read it.
 * A server only writes it if it can open an envelope already stored under that version (or none exists yet), so a server
 * with a wrong key can't claim the version on a database that already has accounts and then mark them all.
 * ceiling: on an empty database the first server to start claims the version, right key or not. Every later server
 * with another key is then "wrong"; fixing it means deleting the entry (key below) and starting the right server first.
 */
const CHECK_TEXT = "credentials-key-check";
const FOREVER_MS = 100 * 365 * 86_400_000;
/** Envelopes tried as proof before a server writes the check value. */
const PROOF_ROWS = 5;

export const keyCheckEntry = (version: number) => `credentials:key-check:v${version}`;

/** Per process: a version's verdict once known (a key is fixed for the life of the process). */
const verdicts = new Map<number, boolean>();

/** Whether this server decrypts the envelope. */
export function opens(envelope: string) {
  try {
    decryptCredentials(envelope);
    return true;
  } catch {
    return false;
  }
}

/** Writes this version's check value if it's missing and this server may (see above). Never throws. */
export async function ensureKeyCheck(version = currentKeyVersion()): Promise<void> {
  try {
    if (await getTransient<string>(keyCheckEntry(version))) return;
    let sealed: string;
    try {
      sealed = encryptCredentials(CHECK_TEXT, version);
    } catch (e) {
      if (e instanceof CredentialKeyMissing) return; // no key for it here: nothing to write
      throw e;
    }
    const stored = await prisma.integrationConnection.findMany({
      where: { credentialKeyVersion: version, encryptedCredentials: { not: null } },
      select: { encryptedCredentials: true },
      orderBy: { updatedAt: "desc" },
      take: PROOF_ROWS,
    });
    if (stored.length && !stored.some((r) => opens(r.encryptedCredentials!))) {
      console.error("[credentials] key check not written: this server's key opens none of the stored envelopes (server setup)", `v${version}`);
      return;
    }
    await claimTransient(keyCheckEntry(version), sealed, FOREVER_MS);
  } catch (e) {
    console.error("[credentials] key check not written", `v${version}`, e instanceof Error ? e.name : typeof e);
  }
}

/**
 * Whether this server holds the right key for `version`: it opens the version's check value (written first if missing,
 * see ensureKeyCheck). False with no key, a different key, or no check value to test against (then nothing is marked).
 */
export async function holdsRightKey(version: number): Promise<boolean> {
  const known = verdicts.get(version);
  if (known !== undefined) return known;
  let sealed = await getTransient<string>(keyCheckEntry(version));
  if (!sealed) {
    await ensureKeyCheck(version);
    sealed = await getTransient<string>(keyCheckEntry(version));
  }
  if (!sealed) return false; // not cached: a later call may find it written
  let right = false;
  try {
    right = decryptCredentials<string>(sealed) === CHECK_TEXT;
  } catch {
    right = false;
  }
  verdicts.set(version, right);
  return right;
}

/** Tests only: forget the per-process verdicts. */
export const forgetKeyVerdicts = () => verdicts.clear();
