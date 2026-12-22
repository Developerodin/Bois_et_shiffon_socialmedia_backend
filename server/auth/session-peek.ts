import { decode, getToken } from "next-auth/jwt";
import { bearerToken } from "@/server/auth/bearer";

/** The salt of the phone app's tokens (request-user.ts), so one can't be replayed as a browser cookie. */
export const MOBILE_TOKEN_SALT = "mobile-session";

/**
 * The user id the request's session token names: decrypted, but NOT checked (no revocation, account status or
 * sessionVersion). Only for starting reads early; requestUserId alone says who is signed in, and anything read for a
 * peeked id is dropped unless requestUserId returns the same id. Same token order as requestUserId: Bearer first.
 * Null for no token, a bad one or no secret; a cookie name or salt Auth.js changes only makes this null (no speed-up).
 */
export async function peekUserId(request: Request): Promise<string | null> {
  const secret = process.env.AUTH_SECRET;
  if (!secret) return null;
  const bearer = bearerToken(request);
  const token =
    bearer !== null
      ? await decode({ token: bearer, secret, salt: MOBILE_TOKEN_SALT }).catch(() => null)
      : await getToken({ req: request, secret, secureCookie: request.headers.get("cookie")?.includes("__Secure-authjs.session-token") ?? false }).catch(() => null);
  return typeof token?.sub === "string" ? token.sub : null;
}
