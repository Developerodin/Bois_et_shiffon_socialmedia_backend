import { randomBytes } from "node:crypto";
import { type EmailStatus, Prisma } from "@prisma/client";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { type Db, effectivePermissions, memberRole } from "@/server/auth/permissions";
import { CLIENT_KEY, managesWorkspace, rolePermissions, SYSTEM_ROLES } from "@/server/auth/permissions.catalog";
import { hitRateLimit, limitKey, resetRateLimit } from "@/server/auth/rate-limit";
import { appUrl, hashToken, MIN_PASSWORD_LENGTH, newToken } from "@/server/auth/tokens";
import { findUserByEmail } from "@/server/auth/user-by-email";
import { prisma } from "@/server/db/prisma";
import { queueEmail } from "@/server/email/outbox";
import { ensureStarterGrant } from "@/server/services/credits";

/** Invitations + password reset (ported from Cad auth: hashed single-use tokens, rate limits). */
export class AccountFlowError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 429,
    /** `code`: a stable name the clients branch on (e.g. "member.selfRole"); `body`: extra problem fields. */
    readonly extra?: { code?: string; body?: Record<string, unknown> },
  ) {
    super(message);
    this.name = "AccountFlowError";
  }
}

/**
 * No handing out more than you hold: giving someone `role` (a grant, a role change or an invitation) needs every one of
 * its permissions (rolePermissions) among the actor's own, on that project (`brandId`) or in the workspace. Holders of
 * workspace.manage (Owners, or any role given it) are never blocked: the matrix decides, not the role's name. Also covers raising your own role. Invitations are checked when made and again when accepted
 * (inviterCanStillGive). CLIENT_KEY is left out: it restricts its holder and gives nothing, and nobody holds it
 * themselves, so Admins and Project admins give client roles all the same.
 */
export async function assertCanGive(workspaceId: string, actorUserId: string, role: { isSystem: boolean; slug: string; permissions: string[] }, brandId?: string, db: Db = prisma) {
  const actor = await memberRole(workspaceId, actorUserId, db);
  if (managesWorkspace(actor?.role)) return;
  const held = await effectivePermissions(workspaceId, actorUserId, brandId, db);
  if (rolePermissions(role).some((p) => p !== CLIENT_KEY && !held.has(p as never))) {
    throw new AccountFlowError("You can't give a role with permissions you don't have", 403);
  }
}

/**
 * An invitation holds only while its inviter is still a member who could still give its role (assertCanGive, so owners
 * are never blocked): a demoted or removed inviter's open invitations stop working. A suspended or deleted one's too, or
 * they could come back through an invitation to another address of theirs; reactivating them makes it work again. No
 * inviter on record counts as gone.
 */
export async function inviterCanStillGive(inv: { workspaceId: string; brandId: string | null; invitedByUserId: string | null; role: { isSystem: boolean; slug: string; permissions: string[] } }, db: Db = prisma) {
  if (!inv.invitedByUserId || !(await memberRole(inv.workspaceId, inv.invitedByUserId, db))) return false;
  if (!(await db.user.count({ where: { id: inv.invitedByUserId, status: "ACTIVE", deletedAt: null } }))) return false;
  try {
    await assertCanGive(inv.workspaceId, inv.invitedByUserId, inv.role, inv.brandId ?? undefined, db);
    return true;
  } catch (e) {
    if (e instanceof AccountFlowError) return false;
    throw e;
  }
}

const INVITE_TTL_MS = 7 * 24 * 60 * 60_000;
const RESET_TTL_MS = 60 * 60_000;
export const Password = z.string().min(MIN_PASSWORD_LENGTH, `Password must be at least ${MIN_PASSWORD_LENGTH} characters`).max(200);
export const normEmail = (e: string) => e.trim().toLowerCase();

// ---------- invitations ----------

export async function createInvitation(input: {
  workspaceId: string;
  /** Project invite: the role is a PROJECT role on this brand; the person joins the workspace as Member. */
  brandId?: string;
  email: string;
  roleId: string;
  invitedByUserId: string;
  /** A resend: the invitation this one takes the place of (resendInvitation). */
  replacesId?: string;
}) {
  const email = normEmail(input.email);
  const role = await prisma.role.findFirst({
    where: { id: input.roleId, workspaceId: input.workspaceId, scope: input.brandId ? "PROJECT" : "WORKSPACE" },
  });
  if (!role) throw new AccountFlowError(input.brandId ? "Pick a project role" : "Pick a workspace role", 404);
  const brand = input.brandId
    ? await prisma.brand.findFirst({ where: { id: input.brandId, workspaceId: input.workspaceId } })
    : null;
  if (input.brandId && !brand) throw new AccountFlowError("Project not found in this workspace", 404);
  // Only a holder of workspace.manage can invite into a role that holds it (else an admin could invite their own second
  // address as owner and take over the workspace). assertCanGive refuses that too, here and when the invitation is
  // accepted; this check comes first for its clearer sentence.
  if (managesWorkspace(role) && !managesWorkspace((await memberRole(input.workspaceId, input.invitedByUserId))?.role)) {
    throw new AccountFlowError("Only someone who manages the workspace can invite people into this role", 409);
  }
  await assertCanGive(input.workspaceId, input.invitedByUserId, role, input.brandId);
  // Found whatever case the account's email is stored in.
  const existing = await findUserByEmail(email);
  const already = existing && (await prisma.workspaceMember.findFirst({ where: { workspaceId: input.workspaceId, userId: existing.id } }));
  if (already) throw new AccountFlowError("This person is already a member", 409);

  const token = newToken();
  const workspace = await prisma.workspace.findUniqueOrThrow({ where: { id: input.workspaceId } });
  const inviteUrl = appUrl(`/invite/${token.raw}`);
  return prisma.$transaction(async (tx) => {
    const now = new Date();
    if (input.replacesId) {
      // Claimed first: of two resends at once (or a resend racing a revoke or an accept) one wins, the other gets 409.
      const claimed = await tx.invitation.updateMany({
        where: { id: input.replacesId, workspaceId: input.workspaceId, brandId: input.brandId ?? null, acceptedAt: null, revokedAt: null },
        data: { revokedAt: now },
      });
      if (claimed.count !== 1) throw notResendable();
    }
    const invitation = await tx.invitation.create({
      data: {
        workspaceId: input.workspaceId,
        email,
        roleId: role.id,
        brandId: input.brandId,
        tokenHash: token.hash,
        expiresAt: new Date(Date.now() + INVITE_TTL_MS),
        invitedByUserId: input.invitedByUserId,
      },
      include: { role: true },
    });
    // The new invite takes the place of any open one for the same email and project (one live link per person and
    // scope): closed, and marked as replaced by it. Expired ones too (the claim above already closed a resent one).
    await tx.invitation.updateMany({
      where: { workspaceId: input.workspaceId, brandId: input.brandId ?? null, email, acceptedAt: null, revokedAt: null, id: { not: invitation.id } },
      data: { revokedAt: now, replacedById: invitation.id },
    });
    if (input.replacesId) await tx.invitation.update({ where: { id: input.replacesId }, data: { replacedById: invitation.id } });
    const where = brand ? `${brand.displayName} (in ${workspace.name})` : workspace.name;
    const emailDelivery = await queueEmail(tx, {
      to: email,
      subject: `You're invited to ${brand?.displayName ?? workspace.name}`,
      text: `You've been invited to work on ${where} as ${role.name}.\n\nAccept the invitation: ${inviteUrl}\n\nThis link expires in 7 days.`,
    });
    await tx.auditEvent.create({
      data: {
        workspaceId: input.workspaceId,
        actorUserId: input.invitedByUserId,
        action: input.replacesId ? "invitation.resent" : "invitation.created",
        entityType: "Invitation",
        entityId: invitation.id,
        metadata: input.replacesId
          ? { replacedId: input.replacesId, invitationId: invitation.id, email, roleId: role.id, brandId: input.brandId ?? null }
          : { email, roleId: role.id, brandId: input.brandId ?? null },
      },
    });
    return { invitation, inviteUrl, emailDelivery };
  }).catch((e: unknown) => {
    // The role was deleted after it was read above: its foreign key refuses the invitation and nothing is written.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2003" && JSON.stringify(e.meta).includes("roleId")) {
      throw new AccountFlowError("This role was deleted. Pick another one.", 409);
    }
    throw e;
  });
}

const notResendable = () =>
  new AccountFlowError("This invitation was already accepted or closed. Send a new one.", 409, { code: "invitation.notResendable" });

/**
 * Sends a pending or expired invitation again: a new link (7 days) to the same person, role and scope, from the person
 * resending; the old link stops working and the old row shows Replaced. Every check of a new invitation runs again
 * (role still there, only workspace.manage invites owners, the resender can give the role, not already a member).
 * No rate limit: the owner's choice (A16); only people who manage invitations can resend.
 */
export async function resendInvitation(input: { workspaceId: string; brandId?: string; invitationId: string; actorUserId: string }) {
  const row = await prisma.invitation.findFirst({
    where: { id: input.invitationId, workspaceId: input.workspaceId, ...(input.brandId && { brandId: input.brandId }) },
  });
  if (!row) throw new AccountFlowError("Invitation not found", 404);
  if (row.acceptedAt || row.revokedAt) throw notResendable();
  return createInvitation({
    workspaceId: input.workspaceId,
    brandId: row.brandId ?? undefined,
    email: row.email,
    roleId: row.roleId,
    invitedByUserId: input.actorUserId,
    replacesId: row.id,
  });
}

/**
 * Latest invite email per invitation. Outbox rows don't reference invitations, so match by
 * recipient + invite subject + sent no earlier than the invitation.
 * ponytail: two pending invites to one address (workspace + a project) can show each other's status;
 * add EmailOutbox.invitationId if that matters.
 */
export async function inviteEmailStatuses(invitations: { id: string; email: string; createdAt: string }[]) {
  if (!invitations.length) return new Map<string, EmailStatus>();
  const since = new Date(Math.min(...invitations.map((i) => Date.parse(i.createdAt))));
  const rows = await prisma.emailOutbox.findMany({
    where: { to: { in: [...new Set(invitations.map((i) => i.email))] }, subject: { startsWith: "You're invited" }, createdAt: { gte: since } },
    orderBy: { createdAt: "desc" },
    select: { to: true, status: true, createdAt: true },
  });
  // Rows by address, still newest first: each invitation looks only at its own address's sends (O(n), not O(n·m)).
  const byTo = new Map<string, typeof rows>();
  for (const r of rows) {
    const list = byTo.get(r.to);
    if (list) list.push(r);
    else byTo.set(r.to, [r]);
  }
  return new Map(
    invitations.flatMap((i) => {
      const row = byTo.get(i.email)?.find((r) => r.createdAt.getTime() >= Date.parse(i.createdAt) - 1000);
      return row ? [[i.id, row.status] as const] : [];
    }),
  );
}

async function findOpenInvitation(rawToken: string) {
  const inv = await prisma.invitation.findUnique({
    where: { tokenHash: hashToken(rawToken) },
    include: { workspace: true, role: true, brand: { select: { displayName: true } } },
  });
  if (!inv || inv.acceptedAt || inv.revokedAt || inv.expiresAt < new Date()) {
    throw new AccountFlowError("This invitation is invalid or has expired", 404);
  }
  return inv;
}

/**
 * `signedIn`: whether the session (if any) is the invited account ("invitee") or another one ("other"); never which
 * other account. An existing account accepts only while signed in as itself (acceptInvitation).
 */
export async function previewInvitation(rawToken: string, signedInUserId: string | null = null) {
  const inv = await findOpenInvitation(rawToken);
  if (!(await inviterCanStillGive(inv))) throw new AccountFlowError("This invitation is no longer valid. Ask for a new one.", 409);
  const user = await findUserByEmail(inv.email);
  return {
    signedIn: !signedInUserId ? null : signedInUserId === user?.id ? ("invitee" as const) : ("other" as const),
    email: inv.email,
    workspaceName: inv.workspace.name,
    projectName: inv.brand?.displayName ?? null,
    roleName: inv.role.name,
    expiresAt: inv.expiresAt.toISOString(),
    // Any active account counts, password or Google-only: they accept, then sign in the way they already do.
    existingAccount: user?.status === "ACTIVE",
  };
}

/**
 * Emails an invite code to the invited address. Creating an account from an invite needs it: whoever holds the link
 * (the inviter too) must prove they read that inbox before a password goes on an account under its address.
 */
export async function sendInvitationCode(rawToken: string, request: Request) {
  const inv = await findOpenInvitation(rawToken);
  if (!(await inviterCanStillGive(inv))) throw new AccountFlowError("This invitation is no longer valid. Ask for a new one.", 409);
  // Loaded here: mobile-auth imports this module.
  const { sendEmailCode } = await import("@/server/services/mobile-auth");
  await sendEmailCode({ email: inv.email }, request, "invite");
}

/**
 * `signedInUserId`: the request's session user (the route reads it, so this module doesn't import Auth.js). Joining an
 * existing ACTIVE account needs that account's own session: whoever holds the link (the inviter too) can't add
 * someone's account to a workspace. 403, not 401: the web sends every API 401 to the login page and would drop the
 * invite page. New accounts prove the address with the emailed code instead, signed in or not.
 * A platform admin's account joins no workspace (scripts/platform-admin.ts refuses to make a member one).
 */
export async function acceptInvitation(
  input: { token: string; name?: string; password?: string; code?: string; signedInUserId?: string | null },
  request?: Request,
) {
  const inv = await findOpenInvitation(input.token);
  if (!(await inviterCanStillGive(inv))) throw new AccountFlowError("This invitation is no longer valid. Ask for a new one.", 409);
  const existing = await findUserByEmail(inv.email);
  if (existing?.status === "ACTIVE" && input.signedInUserId !== existing.id) {
    throw input.signedInUserId
      ? new AccountFlowError(`You're signed in with another account. Sign out, then sign in as ${inv.email}.`, 403, { code: "invitation.wrongAccount" })
      : new AccountFlowError(`Sign in as ${inv.email} to accept this invitation.`, 403, { code: "invitation.signInRequired" });
  }
  const needsPassword = existing?.status !== "ACTIVE";
  if (needsPassword) {
    const parsed = Password.safeParse(input.password ?? "");
    if (!parsed.success) throw new AccountFlowError(parsed.error.issues[0].message, 400);
  }
  if (existing?.status === "DISABLED") throw new AccountFlowError("This account is disabled", 409);
  if (needsPassword) {
    // Proves the invited email before a password is set (sendInvitationCode). Spent last, so a bad password
    // doesn't cost the code.
    if (!input.code) throw new AccountFlowError("Enter the code we emailed to you", 400);
    const { spendCode } = await import("@/server/services/mobile-auth");
    await spendCode(inv.email, input.code, request, "invite");
  }
  // Checked last: only someone who has proven the account is theirs learns that it's a platform admin's.
  if (existing?.isPlatformAdmin) throw new AccountFlowError("Use your everyday account to join a workspace", 409, { code: "invitation.platformAdmin" });
  const passwordHash = needsPassword ? await bcrypt.hash(input.password!, 12) : undefined;

  await prisma.$transaction(async (tx) => {
    await lockWorkspace(tx, inv.workspaceId);
    // Judged again under the lock, role read afresh: the inviter may have lost the right since the check above.
    if (!(await inviterCanStillGive(await tx.invitation.findUniqueOrThrow({ where: { id: inv.id }, include: { role: true } }), tx))) {
      throw new AccountFlowError("This invitation is no longer valid. Ask for a new one.", 409);
    }
    // Single use: only the first concurrent accept flips acceptedAt.
    const claimed = await tx.invitation.updateMany({
      where: { id: inv.id, acceptedAt: null, revokedAt: null },
      data: { acceptedAt: new Date() },
    });
    if (claimed.count !== 1) throw new AccountFlowError("This invitation was already used", 409);
    // By id when the account exists: its stored email may differ in case from the invitation's (findUserByEmail).
    const user = await tx.user.upsert({
      where: existing ? { id: existing.id } : { email: inv.email },
      update: needsPassword
        ? { passwordHash, status: "ACTIVE", name: input.name || undefined, sessionVersion: { increment: 1 }, emailVerified: new Date() }
        : {},
      create: { email: inv.email, name: input.name || null, passwordHash, status: "ACTIVE", emailVerified: new Date() },
    });
    // Thrown inside the transaction: the claim above is undone and the invitation stays open.
    if (!(await joinFromInvitation(tx, inv, user.id))) {
      throw new AccountFlowError("You're already a member of this workspace, so this invitation can't change your role.", 409, { code: "invitation.alreadyMember" });
    }
    await ensurePersonalWorkspace(tx, user);
    await tx.auditEvent.create({
      data: {
        workspaceId: inv.workspaceId,
        actorUserId: user.id,
        action: "invitation.accepted",
        entityType: "Invitation",
        entityId: inv.id,
      },
    });
  });
  return { workspaceId: inv.workspaceId, brandId: inv.brandId };
}

type Tx = Prisma.TransactionClient;

/**
 * The first sign-in that proves this email (Google with a verified email, or an email code) on an account whose email
 * was never verified: anyone could have made that account and set its password (an invite link opened by the inviter),
 * so the password goes, every other session ends (sessionVersion) and the email counts as verified from now on.
 * The caller signs in with the returned user, so its own new session carries the new sessionVersion.
 * Matching on emailVerified: null makes two proven sign-ins at once clear it only once.
 */
export async function claimUnverifiedAccount(userId: string, provider: string) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
    const claimed = await tx.user.updateMany({
      where: { id: userId, emailVerified: null },
      data: { emailVerified: new Date(), passwordHash: null, sessionVersion: { increment: 1 } },
    });
    if (claimed.count === 1) {
      // Links and reset links made before the email was proven go too: a Google account the pre-set password's holder
      // linked would otherwise still sign in, and an open reset link would set a new password. Their phones go too, or
      // they'd keep getting this account's push notifications (the owner's phone registers again with its next video).
      await tx.account.deleteMany({ where: { userId } });
      await tx.pushDevice.deleteMany({ where: { userId } });
      await tx.passwordResetToken.updateMany({ where: { userId, usedAt: null }, data: { usedAt: new Date() } });
      await tx.auditEvent.create({
        data: {
          actorUserId: userId,
          action: "auth.email_verified_claim",
          entityType: "User",
          entityId: userId,
          metadata: { provider, passwordCleared: Boolean(before?.passwordHash) },
        },
      });
    }
    return tx.user.findUniqueOrThrow({ where: { id: userId } });
  });
}

/**
 * Everything that changes who is in a workspace, or with which workspace role, locks the workspace row first: joining by
 * invitation, role changes, removals and primary-owner hand-overs. They run one at a time per workspace, so the owner
 * checks (primary owner, last owner) and an inviter's right can't be passed by two at once. They are rare: the lock
 * costs nothing in practice. Every read after the lock goes through `tx` (`memberRole`, `assertCanGive` and
 * `inviterCanStillGive` take it), never the shared client: those waiting for the lock hold a connection each, so with a
 * full pool the holder would wait for one nobody gives back. Each statement still sees what the last holder committed.
 * NO KEY: writes of rows that point at the workspace (an invitation being sent) don't wait for it, so they can't
 * deadlock with a removal that closes the same person's invitations.
 */
export async function lockWorkspace(tx: Tx, workspaceId: string) {
  await tx.$queryRaw`SELECT 1 FROM "Workspace" WHERE "id" = ${workspaceId} FOR NO KEY UPDATE`;
}

/**
 * Workspace invite: the invited workspace role; false, with nothing written, for someone who is already a member (an old
 * invitation never changes the role they have). Project invite: Member, unless they are in the workspace, + the project
 * role, unless they have one there. The caller holds the workspace lock.
 */
export async function joinFromInvitation(tx: Tx, inv: { workspaceId: string; roleId: string; brandId: string | null }, userId: string) {
  if (!inv.brandId) {
    if (await tx.workspaceMember.findUnique({ where: { workspaceId_userId: { workspaceId: inv.workspaceId, userId } }, select: { id: true } })) return false;
    await tx.workspaceMember.create({ data: { workspaceId: inv.workspaceId, userId, roleId: inv.roleId } });
    return true;
  }
  const member = await tx.role.findUniqueOrThrow({ where: { workspaceId_slug: { workspaceId: inv.workspaceId, slug: "member" } } });
  await tx.workspaceMember.upsert({
    where: { workspaceId_userId: { workspaceId: inv.workspaceId, userId } },
    update: {},
    create: { workspaceId: inv.workspaceId, userId, role: "VIEWER", roleId: member.id },
  });
  await tx.brandMember.upsert({
    where: { brandId_userId: { brandId: inv.brandId, userId } },
    update: {},
    create: { workspaceId: inv.workspaceId, brandId: inv.brandId, userId, roleId: inv.roleId },
  });
  return true;
}

/** Everyone owns a workspace of their own to add projects to, invited or not. */
export async function ensurePersonalWorkspace(tx: Tx, user: { id: string; email: string; name?: string | null }) {
  const owns = await tx.workspaceMember.findFirst({ where: { userId: user.id, roleRef: { slug: "owner" } } });
  if (owns) return null;
  const first = (user.name ?? user.email.split("@")[0]).trim().split(/\s+/)[0] || "My";
  const workspace = await tx.workspace.create({
    data: { name: `${first}'s workspace`, slug: `ws-${randomBytes(5).toString("hex")}`, ownerUserId: user.id },
  });
  // New workspace: one insert for its system roles (upserting each one overruns the transaction timeout on Neon).
  await tx.role.createMany({ data: SYSTEM_ROLES.map((r) => ({ ...r, workspaceId: workspace.id, isSystem: true })) });
  const owner = await tx.role.findUniqueOrThrow({ where: { workspaceId_slug: { workspaceId: workspace.id, slug: "owner" } } });
  await tx.workspaceMember.create({ data: { workspaceId: workspace.id, userId: user.id, role: "OWNER", roleId: owner.id } });
  await ensureStarterGrant(workspace.id, tx);
  await tx.auditEvent.create({
    data: { workspaceId: workspace.id, actorUserId: user.id, action: "workspace.created", entityType: "Workspace", entityId: workspace.id },
  });
  return workspace;
}

// ---------- password reset ----------

/** Reset links per account: the public form's and a platform admin's (platform-people.ts) count together. */
export const RESET_LIMIT = { kind: "forgot:email", limit: 3, windowMs: 60 * 60_000 };

/** A new reset link, queued to the account's own address; older links stop working. The caller checks the account and logs who asked. */
export async function issueResetLink(tx: Tx, user: { id: string; email: string }) {
  const token = newToken();
  const link = appUrl(`/reset-password?token=${token.raw}`);
  await tx.passwordResetToken.updateMany({ where: { userId: user.id, usedAt: null }, data: { usedAt: new Date() } });
  await tx.passwordResetToken.create({
    data: { userId: user.id, tokenHash: token.hash, expiresAt: new Date(Date.now() + RESET_TTL_MS) },
  });
  await queueEmail(tx, {
    to: user.email, // the address on the account, not the typed one
    subject: "Reset your password",
    text: `Someone asked to reset the password for this account.\n\nReset it here (valid for 1 hour): ${link}\n\nIf it wasn't you, ignore this email.`,
  });
}

export async function requestPasswordReset(emailRaw: string, ip: string) {
  const email = normEmail(emailRaw);
  const [byEmail, byIp] = await Promise.all([
    hitRateLimit(limitKey(RESET_LIMIT.kind, email), RESET_LIMIT.limit, RESET_LIMIT.windowMs),
    hitRateLimit(limitKey("forgot:ip", ip), 20, 60 * 60_000),
  ]);
  if (!byEmail.allowed || !byIp.allowed) throw new AccountFlowError("Too many requests", 429);

  const user = await findUserByEmail(email);
  // Same response whether or not the account exists (no enumeration).
  if (!user || user.status !== "ACTIVE" || user.deletedAt) return;
  await prisma.$transaction(async (tx) => {
    await issueResetLink(tx, user);
    await tx.auditEvent.create({
      data: { actorUserId: user.id, action: "password.reset_requested", entityType: "User", entityId: user.id },
    });
  });
}

export async function resetPassword(rawToken: string, password: string) {
  const parsed = Password.safeParse(password);
  if (!parsed.success) throw new AccountFlowError(parsed.error.issues[0].message, 400);
  const row = await prisma.passwordResetToken.findUnique({ where: { tokenHash: hashToken(rawToken) } });
  if (!row || row.usedAt || row.expiresAt < new Date()) {
    throw new AccountFlowError("This reset link is invalid or has expired", 400);
  }
  const passwordHash = await bcrypt.hash(password, 12);
  const user = await prisma.$transaction(async (tx) => {
    const claimed = await tx.passwordResetToken.updateMany({
      where: { id: row.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (claimed.count !== 1) throw new AccountFlowError("This reset link was already used", 400);
    const u = await tx.user.update({
      where: { id: row.userId },
      // sessionVersion bump signs the user out everywhere
      // The reset link was emailed to this address, so the email is proven.
      data: { passwordHash, sessionVersion: { increment: 1 }, emailVerified: new Date() },
    });
    await tx.auditEvent.create({
      data: { actorUserId: u.id, action: "password.reset", entityType: "User", entityId: u.id },
    });
    return u;
  });
  await resetRateLimit(limitKey("login:email", user.email));
}
