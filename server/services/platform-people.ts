import { Prisma, type UserStatus } from "@prisma/client";
import { PERSON_ACTIONS, type AdminPersonAction } from "@/shared";
import { hitRateLimit, limitKey } from "@/server/auth/rate-limit";
import { appUrl } from "@/server/auth/tokens";
import { prisma } from "@/server/db/prisma";
import { emailConfigured, queueEmail, REACTIVATED_REF } from "@/server/email/outbox";
import { AccountFlowError, issueResetLink, RESET_LIMIT } from "@/server/services/accounts";
import { OWNER_MEMBER } from "@/server/services/workspace-admin";
import { errorLabel } from "@/server/text";

/**
 * What a platform admin can do to an account: suspend, reactivate, send a password reset link. Never to themselves,
 * another platform admin, a deleted account or an invited one (it has no password yet: reactivating it would open an
 * account nobody proved is theirs).
 *
 * The rule is the WHERE of the one UPDATE each action starts with (claim), so an account that is made an admin, deleted
 * or suspended at the same moment is refused, and of two admins acting at once one gets a 409. Each action and its log
 * row are one transaction. The log row belongs to no workspace: it shows in the platform Logs only.
 */
const actionable = (adminId: string, userId: string) => ({ id: userId, NOT: { id: adminId }, isPlatformAdmin: false, deletedAt: null }) satisfies Prisma.UserWhereInput;

/** The status each action needs. */
const NEEDS: Record<AdminPersonAction, UserStatus> = { suspend: "ACTIVE", reactivate: "DISABLED", "password-reset": "ACTIVE" };

async function act(adminId: string, userId: string, action: AdminPersonAction, data: Prisma.UserUpdateManyMutationInput, logged: string, also?: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.user.updateMany({ where: { ...actionable(adminId, userId), status: NEEDS[action] }, data });
    if (count !== 1) {
      // Refused already; this read only picks the sentence.
      const suspended = action === "password-reset" && (await tx.user.count({ where: { ...actionable(adminId, userId), status: "DISABLED" } }));
      throw suspended
        ? new AccountFlowError("This account is suspended. Reactivate it first.", 409, { code: "person.suspended" })
        : new AccountFlowError("Not possible for this account", 409, { code: "person.notPossible" });
    }
    await also?.(tx);
    await tx.auditEvent.create({ data: { actorUserId: adminId, action: logged, entityType: "User", entityId: userId } });
  });
}

/** Ends every session and the phone's (sessionVersion) and the open reset links. Their workspaces' scheduled work keeps running. */
export const suspendPerson = (adminId: string, userId: string) =>
  act(adminId, userId, "suspend", { status: "DISABLED", sessionVersion: { increment: 1 } }, "platform.person_suspended", (tx) =>
    tx.passwordResetToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: new Date() } }));

/**
 * They sign in again themselves: the sessions suspending ended stay ended. They are told by e-mail, queued after the
 * change is saved: inside its transaction, a mail that can't be queued would undo it. So if the server stops between the
 * two, the account works and no mail goes. Returns what became of the mail, for the admin.
 */
export async function reactivatePerson(adminId: string, userId: string): Promise<"queued" | "not_configured" | "failed"> {
  await act(adminId, userId, "reactivate", { status: "ACTIVE" }, "platform.person_reactivated");
  try {
    const text = `Your account works again. You can sign in the way you did before: ${appUrl("/login")}`;
    const { email } = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
    return await prisma.$transaction((tx) => queueEmail(tx, { to: email, subject: "Your account works again", text, ref: `${REACTIVATED_REF}${userId}` }));
  } catch (error) {
    console.error("[people] reactivation e-mail not queued:", errorLabel(error));
    return "failed";
  }
}

/**
 * The same link the public form sends, to the account's own address, under the same three an hour. Its UPDATE changes
 * nothing that matters: it holds the row, so a suspension at the same moment either refuses this or voids the new link.
 */
export async function sendPersonPasswordReset(adminId: string, userId: string) {
  if (!emailConfigured()) throw new AccountFlowError("Mail is not configured, so no link was sent.", 409, { code: "email.notConfigured" });
  await act(adminId, userId, "password-reset", { updatedAt: new Date() }, "platform.person_password_reset_sent", async (tx) => {
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, email: true } });
    const { allowed } = await hitRateLimit(limitKey(RESET_LIMIT.kind, user.email), RESET_LIMIT.limit, RESET_LIMIT.windowMs, 1, tx);
    if (!allowed) throw new AccountFlowError(`This account was sent ${RESET_LIMIT.limit} reset links in the last hour. Try again later.`, 429);
    await issueResetLink(tx, user);
  });
}

/** For the person's page: the actions the server would take now, and the workspaces suspending them would leave without an active owner. */
export async function personActions(adminId: string, userId: string) {
  const user = await prisma.user.findFirst({ where: actionable(adminId, userId), select: { status: true } });
  const actions = PERSON_ACTIONS.filter((a) => NEEDS[a] === user?.status);
  const soleOwnerOf = !actions.includes("suspend")
    ? 0
    : await prisma.workspace.count({
        where: { members: { some: { userId, ...OWNER_MEMBER }, none: { NOT: { userId }, ...OWNER_MEMBER, user: { status: "ACTIVE", deletedAt: null } } } },
      });
  return { actions, soleOwnerOf };
}
