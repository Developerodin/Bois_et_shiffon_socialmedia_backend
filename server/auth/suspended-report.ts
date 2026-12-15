import { cookies } from "next/headers";
import type { User } from "@prisma/client";
import { readTicket, signTicket } from "@/server/auth/ticket";
import { prisma } from "@/server/db/prisma";

/**
 * Proof that a suspended person is who they say, so they can write to the platform admins without being signed in. Set
 * after the right password or Google (auth.ts), sent by the browser to the report route only, and good for nothing else.
 */
const COOKIE = "suspended-report";
const OPTIONS = { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/api/v1/auth/suspended-report" } as const;

/** Suspended by a platform admin, and one who can be reactivated. INVITED, deleted and admin accounts can't be. */
export const canReportSuspension = (user: Pick<User, "status" | "deletedAt" | "isPlatformAdmin">) =>
  user.status === "DISABLED" && !user.deletedAt && !user.isPlatformAdmin;

/** maxAge matches the ticket's own 30 minutes (ticket.ts). */
export async function setReportCookie(user: Pick<User, "id" | "sessionVersion">) {
  const ticket = await signTicket("suspended", { sub: user.id, sv: user.sessionVersion });
  (await cookies()).set(COOKIE, ticket, { ...OPTIONS, maxAge: 30 * 60 });
}

/** With its own path, or the browser keeps it. */
export const clearReportCookie = async () => void (await cookies()).set(COOKIE, "", { ...OPTIONS, maxAge: 0 });

/**
 * Who the cookie proves, checked against the account as it is now; null when it proves nobody (expired, suspended again
 * since, deleted, made an admin). `active`: they were reactivated meanwhile and can just sign in.
 */
export async function suspendedReporter(): Promise<{ id: string; active: boolean } | null> {
  const ticket = (await cookies()).get(COOKIE)?.value;
  const claims = ticket ? await readTicket("suspended", ticket) : null;
  if (!claims?.sub) return null;
  const user = await prisma.user.findUnique({ where: { id: claims.sub }, select: { id: true, status: true, deletedAt: true, isPlatformAdmin: true, sessionVersion: true } });
  if (!user || user.sessionVersion !== claims.sv) return null;
  const active = user.status === "ACTIVE" && !user.deletedAt && !user.isPlatformAdmin;
  return active || canReportSuspension(user) ? { id: user.id, active } : null;
}
