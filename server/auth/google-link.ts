import { decodeJwt } from "jose";
import { prisma } from "@/server/db/prisma";

/**
 * Auth.js links a new Google account to whoever its session cookie names, and reads that cookie without checking
 * whether the session was ended. So a Google account links only when Google has verified its email and that email
 * is the user's own. The id_token comes straight from our token exchange with Google, so decoding it is enough.
 */
export async function assertGoogleLinkMatches(account: { provider: string; userId: string; id_token?: string | null }) {
  if (account.provider !== "google") return;
  const claims = account.id_token ? decodeJwt(account.id_token) : null;
  const user = await prisma.user.findUnique({ where: { id: account.userId }, select: { email: true } });
  // Both sides normalised: Auth.js's createUser stores Google's email as given, so a mixed-case one would otherwise never match.
  const normal = (e: unknown) => (typeof e === "string" ? e.trim().toLowerCase() : null);
  const email = normal(claims?.email);
  if (!claims || claims.email_verified !== true || !email || email !== normal(user?.email)) {
    throw new Error("Refused to link a Google account whose verified email isn't this user's");
  }
}

/** Google proves the email of an account it creates (signIn requires email_verified). */
export async function markGoogleEmailVerified(userId: string) {
  await prisma.user.updateMany({ where: { id: userId, emailVerified: null }, data: { emailVerified: new Date() } });
}
