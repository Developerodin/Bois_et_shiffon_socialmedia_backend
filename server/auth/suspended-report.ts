import { cookies } from "next/headers";
import type { User } from "@prisma/client";
import { signTicket } from "@/server/auth/ticket";

/**
 * Proof that a suspended person is who they say, so they can write to the platform admins without being signed in. Set
 * after the right password or Google (auth.ts), sent by the browser to the report route only, and good for nothing else.
 */
const COOKIE = "suspended-report";
const PATH = "/api/v1/auth/suspended-report";

/** Suspended by a platform admin, and one who can be reactivated. INVITED, deleted and admin accounts can't be. */
export const canReportSuspension = (user: Pick<User, "status" | "deletedAt" | "isPlatformAdmin">) =>
  user.status === "DISABLED" && !user.deletedAt && !user.isPlatformAdmin;

/** maxAge matches the ticket's own 30 minutes (ticket.ts). */
export async function setReportCookie(user: Pick<User, "id" | "sessionVersion">) {
  const ticket = await signTicket("suspended", { sub: user.id, sv: user.sessionVersion });
  (await cookies()).set(COOKIE, ticket, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: PATH, maxAge: 30 * 60 });
}
