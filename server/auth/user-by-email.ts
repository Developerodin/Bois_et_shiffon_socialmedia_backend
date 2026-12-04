import type { User } from "@prisma/client";
import { prisma } from "@/server/db/prisma";

/**
 * The account for an email, whatever case it was stored in. New rows are written lowercased, but older ones may not be
 * (Auth.js's Google createUser kept Google's casing), and `User.email`'s unique index is case-sensitive.
 * The exact lowercase row wins; otherwise a single row equal ignoring case. Two or more rows differing only in case
 * are ambiguous: none is returned rather than signing in to a guess.
 * Ambiguous → null means callers treat the address as new (signInVerifiedEmail and Auth.js createUser make a third,
 * lowercase row, which then wins every lookup; the signIn callback skips its disabled check for it). Accepted: every
 * variant is the same mailbox, so nobody reaches someone else's account, and on 2026-12-04 the production database had
 * no case-only duplicates. If any appear, merge them by hand rather than teach the creating paths to guess.
 * The fallback's SQL only narrows the rows (using the User_email_lower_idx index); JS decides the match, because
 * Postgres lower() differs from JS outside ASCII and depends on the database's collation ('İ' → 'i' there, 'i̇' here).
 * ponytail: once the stored emails are lowercased (a one-off UPDATE), drop the fallback and its index.
 */
export async function findUserByEmail(emailRaw: string): Promise<User | null> {
  const email = emailRaw.trim().toLowerCase();
  const exact = await prisma.user.findUnique({ where: { email } });
  if (exact) return exact;
  // lower() = $1, not ILIKE: "_" and "%" in an address must match only themselves.
  const rows = (await prisma.$queryRaw<{ id: string; email: string }[]>`SELECT id, email FROM "User" WHERE lower(email) = ${email} LIMIT 3`)
    .filter((r) => r.email.trim().toLowerCase() === email);
  return rows.length === 1 ? prisma.user.findUnique({ where: { id: rows[0]!.id } }) : null;
}
