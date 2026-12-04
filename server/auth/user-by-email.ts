import type { User } from "@prisma/client";
import { prisma } from "@/server/db/prisma";

/**
 * The account for an email, whatever case it was stored in. New rows are written lowercased, but older ones may not be
 * (Auth.js's Google createUser kept Google's casing), and `User.email`'s unique index is case-sensitive.
 * The exact lowercase row wins; otherwise a single row equal ignoring case. Two or more rows differing only in case
 * are ambiguous: none is returned rather than signing in to a guess.
 * ponytail: the fallback is a sequential scan of User, paid only when the lowercase lookup misses (a new address, a
 * typo, a mixed-case row). Fine at today's size; once the stored emails are lowercased (a one-off UPDATE), drop the
 * fallback, or add an index on lower(email) if the table grows large first.
 */
export async function findUserByEmail(emailRaw: string): Promise<User | null> {
  const email = emailRaw.trim().toLowerCase();
  const exact = await prisma.user.findUnique({ where: { email } });
  if (exact) return exact;
  // lower() = $1, not ILIKE: "_" and "%" in an address must match only themselves.
  const rows = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM "User" WHERE lower(email) = ${email} LIMIT 2`;
  return rows.length === 1 ? prisma.user.findUnique({ where: { id: rows[0]!.id } }) : null;
}
