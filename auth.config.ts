import type { NextAuthConfig } from "next-auth";

export const authConfig = {
  pages: {
    signIn: "/login",
    // Errors that aren't sign-in errors (an adapter error, such as auth.ts refusing to link a Google account to another
    // signed-in user) come back to the sign-in page as ?error=Configuration, where it says what to do, instead of
    // Auth.js's own "server configuration" page.
    error: "/login",
  },
  // Stateless JWT (encrypted cookie). Revocation via User.sessionVersion in auth.ts.
  session: {
    strategy: "jwt",
    maxAge: 7 * 24 * 60 * 60, // 7 days, rolling
  },
  providers: [],
  callbacks: {
    authorized({ auth, request: { nextUrl } }) {
      const isLoggedIn = !!auth?.user;
      const pathname = nextUrl.pathname;
      // Public account pages: sign-in, accept invitation, password reset.
      const isLogin = ["/login", "/invite/", "/forgot-password", "/reset-password"].some((p) =>
        pathname.startsWith(p),
      );
      const isVersionedApi = pathname.startsWith("/api/v1");

      if (isVersionedApi) {
        return true;
      }
      if (isLogin) {
        return true;
      }
      if (!isLoggedIn) {
        return false;
      }
      return true;
    },
  },
  trustHost: true,
} satisfies NextAuthConfig;
