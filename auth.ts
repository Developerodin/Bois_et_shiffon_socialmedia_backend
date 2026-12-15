import "server-only";
import type { User } from "@prisma/client";
import NextAuth, { CredentialsSignin } from "next-auth";
import Credentials from "next-auth/providers/credentials";
import Google from "next-auth/providers/google";
import { PrismaAdapter } from "@auth/prisma-adapter";
import { authConfig } from "@/auth.config";
import { prisma } from "@/server/db/prisma";
import { AccountSuspended, checkPassword, LoginRateLimited } from "@/server/auth/password-check";
import { canReportSuspension, setReportCookie } from "@/server/auth/suspended-report";
import { provisionGoogleUser } from "@/server/services/google-signup";
import { claimUnverifiedAccount } from "@/server/services/accounts";
import { assertGoogleLinkMatches, markGoogleEmailVerified } from "@/server/auth/google-link";
import { findUserByEmail } from "@/server/auth/user-by-email";

const baseAdapter = PrismaAdapter(prisma);

class TooManyAttempts extends CredentialsSignin {
  code = "rate_limited";
}

class Suspended extends CredentialsSignin {
  code = "disabled";
}

/** The session couldn't be checked (database unreachable). Pages show their error page; API routes fail. */
export class SessionUnverifiedError extends Error {
  constructor() {
    super("Couldn't verify your session right now. Try again in a moment.");
    this.name = "SessionUnverifiedError";
  }
}

/**
 * The signed-in session, or null. Throws SessionUnverifiedError when the session couldn't be checked, so no caller
 * mistakes "couldn't check" for either "signed in" or "signed out".
 */
export async function auth() {
  const session = await nextAuth.auth();
  if ((session as { unverified?: boolean } | null)?.unverified) throw new SessionUnverifiedError();
  return session;
}

const nextAuth = NextAuth({
  ...authConfig,
  adapter: {
    ...baseAdapter,
    // Emails are stored lowercased and found whatever their case (user-by-email.ts): Google's profile email is passed
    // as Google gives it, so a mixed-case stored row would otherwise be missed and a second account made beside it.
    getUserByEmail: (email) => findUserByEmail(email),
    createUser: (user) => baseAdapter.createUser!({ ...user, email: user.email.trim().toLowerCase() }),
    // A Google account links only to the user its verified email belongs to (google-link.ts).
    async linkAccount(account) {
      await assertGoogleLinkMatches(account);
      await baseAdapter.linkAccount!(account);
    },
  },
  callbacks: {
    ...authConfig.callbacks,
    /** Google: only verified emails, and never a disabled or deleted account. */
    async signIn({ user, account, profile }) {
      if (account?.provider !== "google") return true;
      const email = typeof profile?.email === "string" ? profile.email.toLowerCase() : null;
      if (!email || profile?.email_verified !== true) return "/login?error=google_unverified";
      const existing = await findUserByEmail(email);
      // The account this Google account is already linked to, which Auth.js signs in whatever address it has now. It comes
      // as the database row; someone not linked yet comes as Google's profile, which has no status.
      const linked = "status" in user ? (user as User) : null;
      const refused = [existing, linked].filter((u) => u !== null).filter((u) => u.status !== "ACTIVE" || u.deletedAt);
      const suspended = refused.find(canReportSuspension);
      if (suspended) {
        await setReportCookie(suspended);
        return "/login?error=disabled";
      }
      if (refused.length) return "/login?error=AccessDenied";
      // Runs before Auth.js links and loads the user, so the new session picks up the bumped sessionVersion.
      if (existing && !existing.emailVerified) await claimUnverifiedAccount(existing.id, "google");
      return true;
    },
    async jwt({ token, user }) {
      if (user?.id) {
        token.sub = user.id;
        token.sv = (user as { sessionVersion?: number }).sessionVersion ?? 0;
        return token;
      }
      // Revocation: a disabled account or bumped sessionVersion ends every session.
      // ponytail: one indexed DB read per auth() call; cache per request if it shows up in traces.
      if (token.sub) {
        // The check itself failed (database unreachable, pool exhausted): fail closed, but say so. The session is
        // marked unverified and grants nothing (no user id, and auth() below throws), so a revoked session can't slip
        // through a failed check; people see "this page didn't load" rather than a login page that looks like being
        // signed out. The next request checks again and clears the mark.
        const current = await prisma.user
          .findUnique({ where: { id: token.sub }, select: { status: true, deletedAt: true, sessionVersion: true } })
          .catch((error: unknown) => (console.error("[auth] session check failed:", error instanceof Error ? error.message.slice(0, 200) : error), "unreachable" as const));
        if (current === "unreachable") return { ...token, unverified: true };
        delete token.unverified;
        if (
          !current ||
          current.status !== "ACTIVE" ||
          current.deletedAt ||
          current.sessionVersion !== token.sv
        ) {
          return null;
        }
      }
      return token;
    },
    session({ session, token }) {
      // An unverified session carries no user id: nothing can treat it as signed in.
      if (token.unverified) return { ...session, user: undefined, unverified: true } as unknown as typeof session;
      if (session.user && token.sub) {
        session.user.id = token.sub;
      }
      return session;
    },
  },
  events: {
    // New account from Google → join invited workspaces, or get their own (google-signup.ts).
    async createUser({ user }) {
      if (user.id && user.email) {
        await markGoogleEmailVerified(user.id);
        await provisionGoogleUser({ id: user.id, email: user.email, name: user.name });
      }
    },
    async signIn({ user, account }) {
      if (account?.provider === "google" && user.id) {
        await prisma.auditEvent.create({
          data: { actorUserId: user.id, action: "auth.login", entityType: "User", entityId: user.id, metadata: { provider: "google" } },
        });
      }
    },
  },
  providers: [
    // Same Google OAuth client as the Analytics connection; sign-in only asks for openid, email, profile.
    // Linking by email is safe here because signIn() above requires Google's email_verified.
    ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
      ? [Google({ clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET, allowDangerousEmailAccountLinking: true })]
      : []),
    Credentials({
      name: "Email and password",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials, request) {
        const email = credentials?.email;
        const password = credentials?.password;
        if (!email || !password || typeof email !== "string") {
          return null;
        }

        const user = await checkPassword(email, String(password), request).catch(async (e: unknown) => {
          if (e instanceof LoginRateLimited) throw new TooManyAttempts();
          if (e instanceof AccountSuspended) {
            await setReportCookie(e.user);
            throw new Suspended();
          }
          throw e;
        });
        if (!user) return null;
        return {
          id: user.id,
          email: user.email,
          name: user.name,
          image: user.image,
          sessionVersion: user.sessionVersion,
        };
      },
    }),
  ],
});
export const { handlers, signIn, signOut } = nextAuth;
