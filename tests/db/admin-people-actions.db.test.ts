import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: { id: who.userId } })) }));
const kickRunner = vi.hoisted(() => vi.fn());
vi.mock("@/server/jobs/runner", () => ({ kickRunner }));

import type { AdminLogsResponse, AdminPerson } from "@/shared";
import { GET as logs } from "@/app/api/v1/admin/logs/route";
import { GET as person } from "@/app/api/v1/admin/people/[userId]/route";
import { POST as passwordReset } from "@/app/api/v1/admin/people/[userId]/password-reset/route";
import { POST as reactivate } from "@/app/api/v1/admin/people/[userId]/reactivate/route";
import { POST as suspend } from "@/app/api/v1/admin/people/[userId]/suspend/route";
import { issueMobileToken, requestUserId } from "@/server/auth/request-user";
import { hashToken } from "@/server/auth/tokens";
import { prisma } from "@/server/db/prisma";
import { notifyReelFinished } from "@/server/notifications/push";
import { acceptInvitation, previewInvitation, requestPasswordReset, sendInvitationCode } from "@/server/services/accounts";
import { provisionGoogleUser } from "@/server/services/google-signup";
import { sendEmailCode, verifyEmailCode } from "@/server/services/mobile-auth";
import { addMember, invitationRow, settingsWorkspace } from "./settings-helpers";

/** Suspend, reactivate and the reset link: who they refuse, what they void, and where they are logged. */
let w: Awaited<ReturnType<typeof settingsWorkspace>>;
let admin = "";
let admin2 = "";
const ids: Record<string, string> = {};
const ctx = (userId: string) => ({ params: Promise.resolve({ userId }) });
const run = { suspend, reactivate, "password-reset": passwordReset };
const act = async (action: keyof typeof run, userId: string) => {
  const res = await run[action](new Request(`http://x/api/v1/admin/people/u/${action}`, { method: "POST" }), ctx(userId));
  return { status: res.status, body: (await res.json()) as { ok?: true; detail?: string; code?: string } };
};
const user = (id: string) => prisma.user.findUniqueOrThrow({ where: { id } });
const open = async (userId: string) => (await (await person(new Request("http://x/api/v1/admin/people/u"), ctx(userId))).json()) as AdminPerson;
const actions = () => prisma.auditEvent.findMany({ where: { action: { startsWith: "platform.person_", not: "platform.person_viewed" } }, orderBy: { createdAt: "asc" } });
const token = (userId: string) => prisma.passwordResetToken.create({ data: { userId, tokenHash: hashToken(`${userId}-${Math.random()}`), expiresAt: new Date(Date.now() + 3_600_000) } });

beforeAll(async () => {
  w = await settingsWorkspace("w-actions");
  const make = async (name: string, data: object = {}) => (ids[name] = (await prisma.user.create({ data: { email: `${name}@x.test`, status: "ACTIVE", ...data } })).id);
  admin = await make("admin", { isPlatformAdmin: true });
  admin2 = await make("admin2", { isPlatformAdmin: true });
  await make("disabledAdmin", { isPlatformAdmin: true, status: "DISABLED" });
  await make("deleted", { deletedAt: new Date() });
  await make("deletedDisabled", { deletedAt: new Date(), status: "DISABLED" });
  await make("invited", { status: "INVITED" });
  ids.member = (await addMember(w.ws, w.roles, "member@x.test", "member")).user.id;
});
beforeEach(async () => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  // Looks set up, but nothing sends: the runner is mocked, so mail stays in the outbox.
  vi.stubEnv("SMTP_HOST", "smtp.invalid");
  vi.stubEnv("EMAIL_FROM", "test@x.test");
  who.userId = admin;
  await prisma.rateLimitBucket.deleteMany();
  await prisma.auditEvent.deleteMany();
  await prisma.emailOutbox.deleteMany();
  await prisma.passwordResetToken.deleteMany();
  await prisma.user.updateMany({ where: { id: { in: [ids.member!, w.owner.id] } }, data: { status: "ACTIVE" } });
});

describe("who can't be acted on", () => {
  const targets = ["admin", "admin2", "disabledAdmin", "deleted", "deletedDisabled", "invited", "missing"];
  it.each(targets.flatMap((t) => (Object.keys(run) as (keyof typeof run)[]).map((a) => [a, t] as const)))("%s refuses %s and changes nothing", async (action, target) => {
    const id = ids[target] ?? "missing";
    const before = await prisma.user.findUnique({ where: { id } });
    expect(await act(action, id)).toMatchObject({ status: 409, body: { detail: "Not possible for this account", code: "person.notPossible" } });
    expect(await prisma.user.findUnique({ where: { id } })).toEqual(before);
    expect(await actions()).toEqual([]);
    expect(await prisma.emailOutbox.count()).toBe(0);
    expect(await prisma.passwordResetToken.count()).toBe(0);
  });

  it("suspending a suspended account and reactivating an active one are refused", async () => {
    expect((await act("reactivate", ids.member!)).status).toBe(409);
    expect((await act("suspend", ids.member!)).status).toBe(200);
    expect((await act("suspend", ids.member!)).status).toBe(409);
    expect(await actions()).toHaveLength(1);
  });
});

describe("suspend", () => {
  it("ends every session, the phone's included, and voids open reset links", async () => {
    const before = await user(ids.member!);
    const phone = await issueMobileToken(before);
    const asPhone = () => requestUserId(new Request("http://x", { headers: { authorization: `Bearer ${phone}` } }));
    expect(await asPhone()).toBe(ids.member);
    const open = await token(ids.member!);
    const others = await token(w.owner.id);

    expect(await act("suspend", ids.member!)).toEqual({ status: 200, body: { ok: true } });
    expect(await user(ids.member!)).toMatchObject({ status: "DISABLED", sessionVersion: before.sessionVersion + 1 });
    expect(await asPhone()).toBeNull();
    expect((await prisma.passwordResetToken.findUniqueOrThrow({ where: { id: open.id } })).usedAt).not.toBeNull();
    expect((await prisma.passwordResetToken.findUniqueOrThrow({ where: { id: others.id } })).usedAt).toBeNull();

    // Reactivated: they can sign in again, but the old sign-in stays ended.
    expect((await act("reactivate", ids.member!)).status).toBe(200);
    expect((await user(ids.member!)).status).toBe("ACTIVE");
    expect(await asPhone()).toBeNull();
    expect(await prisma.emailOutbox.findMany()).toMatchObject([{ ref: `reactivated:${ids.member}` }]); // suspending sends nothing
  });

  it("the phone's sign-in with a code sent before says who can help", async () => {
    const request = new Request("http://x", { headers: { "x-forwarded-for": "10.0.0.3" } });
    await sendEmailCode({ email: "member@x.test" }, request);
    const code = (await prisma.emailOutbox.findFirstOrThrow({ where: { to: "member@x.test" } })).subject.split(" ")[0]!;
    await act("suspend", ids.member!);
    await expect(verifyEmailCode({ email: "member@x.test", code }, request)).rejects.toMatchObject({ status: 400, message: "This account is suspended. If you have a password or use Google, sign in on our website to tell us about it." });
  });

  it("stops their phone's notifications until they are reactivated", async () => {
    await prisma.pushDevice.create({ data: { userId: ids.member!, token: "ExponentPushToken[aaaaaaaaaaaa]", platform: "ios", messages: { ready: { title: "t", body: "b" }, failed: { title: "t", body: "b" } } } });
    const send = vi.fn(async () => Response.json({ data: [{ status: "ok" }] }));
    vi.stubGlobal("fetch", send);
    const sentNow = async () => {
      send.mockClear();
      await notifyReelFinished(ids.member!, { itemId: "i", title: "Reel", ok: true });
      return send.mock.calls.length;
    };
    try {
      expect(await sentNow()).toBe(1);
      await act("suspend", ids.member!);
      expect(await sentNow()).toBe(0);
      await act("reactivate", ids.member!);
      expect(await sentNow()).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("by two admins at once happens once", async () => {
    const before = await user(ids.member!);
    const one = act("suspend", ids.member!);
    who.userId = admin2;
    const results = await Promise.all([one, act("suspend", ids.member!)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await user(ids.member!)).sessionVersion).toBe(before.sessionVersion + 1);
    expect(await actions()).toHaveLength(1);
  });

  it("changes nothing when it can't be logged", async () => {
    await prisma.$executeRaw`ALTER TABLE "AuditEvent" ADD CONSTRAINT no_suspend CHECK (action <> 'platform.person_suspended')`;
    try {
      await expect(act("suspend", ids.member!)).rejects.toThrow();
    } finally {
      await prisma.$executeRaw`ALTER TABLE "AuditEvent" DROP CONSTRAINT no_suspend`;
    }
    expect((await user(ids.member!)).status).toBe("ACTIVE");
  });
});

describe("a suspended person's invitations", () => {
  it("stop working everywhere with a clear refusal, and work again once they are reactivated", async () => {
    const second = await prisma.user.create({ data: { email: "second-address@x.test", status: "ACTIVE" } });
    const { row, token } = await invitationRow(w.ws, w.roles.owner!, second.email, w.owner.id);
    const accept = () => acceptInvitation({ token, signedInUserId: second.id });
    const gone = { status: 409, message: "This invitation is no longer valid. Ask for a new one." };
    const joined = (userId: string) => prisma.workspaceMember.count({ where: { workspaceId: w.ws, userId } });

    await act("suspend", w.owner.id);
    await expect(previewInvitation(token, second.id)).rejects.toMatchObject(gone);
    await expect(sendInvitationCode(token, new Request("http://x"))).rejects.toMatchObject(gone);
    await expect(accept()).rejects.toMatchObject(gone);
    // A new Google account still gets its own workspace, just not the inviter's.
    const google = await prisma.user.create({ data: { email: "new-google@x.test", status: "ACTIVE" } });
    const viaGoogle = await invitationRow(w.ws, w.roles.owner!, google.email, w.owner.id);
    expect(await provisionGoogleUser(google)).toMatchObject({ joined: 0, workspaceId: expect.any(String) });
    expect([await joined(second.id), await joined(google.id)]).toEqual([0, 0]);
    expect(await prisma.invitation.count({ where: { id: { in: [row.id, viaGoogle.row.id] }, acceptedAt: null, revokedAt: null } })).toBe(2);

    await act("reactivate", w.owner.id);
    await prisma.user.update({ where: { id: w.owner.id }, data: { deletedAt: new Date() } });
    await expect(accept()).rejects.toMatchObject(gone);
    await prisma.user.update({ where: { id: w.owner.id }, data: { deletedAt: null } });
    await expect(accept()).resolves.toMatchObject({ workspaceId: w.ws });
    expect(await joined(second.id)).toBe(1);
    await prisma.workspaceMember.deleteMany({ where: { workspaceId: w.ws, userId: second.id } });
  });
});

describe("password reset", () => {
  it("queues one link to the account's address, voids the older ones and starts the queue", async () => {
    const older = await token(ids.member!);
    expect(await act("password-reset", ids.member!)).toEqual({ status: 200, body: { ok: true } });
    const mail = await prisma.emailOutbox.findMany();
    expect(mail).toMatchObject([{ to: "member@x.test", subject: "Reset your password", status: "PENDING" }]);
    const raw = /reset-password\?token=(\S+)/.exec(mail[0]!.text)![1]!;
    expect(await prisma.passwordResetToken.findMany({ where: { userId: ids.member, usedAt: null } })).toMatchObject([{ tokenHash: hashToken(raw) }]);
    expect((await prisma.passwordResetToken.findUniqueOrThrow({ where: { id: older.id } })).usedAt).not.toBeNull();
    expect(kickRunner).toHaveBeenCalledTimes(1);
    expect(await prisma.auditEvent.count({ where: { action: "password.reset_requested" } })).toBe(0); // they didn't ask
  });

  it("says why for a suspended account", async () => {
    await act("suspend", ids.member!);
    expect(await act("password-reset", ids.member!)).toMatchObject({ status: 409, body: { detail: "This account is suspended. Reactivate it first.", code: "person.suspended" } });
    expect(await prisma.emailOutbox.count()).toBe(0);
  });

  it("says when mail isn't set up, and leaves open links alone", async () => {
    vi.stubEnv("SMTP_HOST", "");
    const open = await token(ids.member!);
    expect(await act("password-reset", ids.member!)).toMatchObject({ status: 409, body: { detail: "Mail is not configured, so no link was sent.", code: "email.notConfigured" } });
    expect((await prisma.passwordResetToken.findUniqueOrThrow({ where: { id: open.id } })).usedAt).toBeNull();
    expect(await actions()).toEqual([]);
  });

  it("shares the three-an-hour limit of the public form", async () => {
    await requestPasswordReset("member@x.test", "10.0.0.1");
    expect((await act("password-reset", ids.member!)).status).toBe(200);
    expect((await act("password-reset", ids.member!)).status).toBe(200);
    const last = await prisma.passwordResetToken.findFirstOrThrow({ where: { usedAt: null } });
    expect(await act("password-reset", ids.member!)).toMatchObject({ status: 429, body: { detail: "This account was sent 3 reset links in the last hour. Try again later." } });
    expect(await prisma.emailOutbox.count()).toBe(3);
    expect(await prisma.passwordResetToken.findMany({ where: { usedAt: null } })).toEqual([last]); // the sent link still works
    await expect(requestPasswordReset("member@x.test", "10.0.0.1")).rejects.toMatchObject({ status: 429 });
  });

  it("at the same moment as a suspension leaves no working link", async () => {
    for (let i = 0; i < 6; i++) {
      await prisma.rateLimitBucket.deleteMany();
      const first = i % 2 ? "suspend" : "password-reset";
      await Promise.all([act(first, ids.member!), act(first === "suspend" ? "password-reset" : "suspend", ids.member!)]);
      expect((await user(ids.member!)).status).toBe("DISABLED");
      expect(await prisma.passwordResetToken.count({ where: { usedAt: null } })).toBe(0);
      await act("reactivate", ids.member!);
    }
  });

  it("the public form stays silent, and logs the person as the one who asked", async () => {
    for (const email of ["nobody@x.test", "invited@x.test", "deleted@x.test", "disabledadmin@x.test"]) await expect(requestPasswordReset(email, "10.0.0.2")).resolves.toBeUndefined();
    expect(await prisma.emailOutbox.count()).toBe(0);
    await expect(requestPasswordReset(" Member@X.test", "10.0.0.2")).resolves.toBeUndefined();
    expect(await prisma.emailOutbox.findMany()).toMatchObject([{ to: "member@x.test" }]);
    expect(await prisma.auditEvent.findMany()).toMatchObject([{ actorUserId: ids.member, action: "password.reset_requested", entityId: ids.member }]);
  });
});

describe("the log and the limit", () => {
  const read = async (q: string) => ((await (await logs(new Request(`http://x/api/v1/admin/logs?${q}`))).json()) as AdminLogsResponse).rows;

  it("names the admin, under Platform admin in the platform log, and in no workspace's", async () => {
    await act("password-reset", ids.member!);
    await act("suspend", ids.member!);
    await act("reactivate", ids.member!);
    const expected = ["platform.person_password_reset_sent", "platform.person_suspended", "platform.person_reactivated"];
    expect(await actions()).toMatchObject(expected.map((action) => ({ action, actorUserId: admin, entityType: "User", entityId: ids.member, workspaceId: null })));
    expect((await read("status=platform")).filter((r) => r.who === "admin@x.test").map((r) => r.action).sort()).toEqual([...expected].sort());
    for (const q of [`workspaceId=${w.ws}`, `ws=${w.ws}`]) expect((await read(q)).filter((r) => String(r.action).startsWith("platform.person_"))).toEqual([]);
  });

  it("allows 30 actions an hour per admin, across all three", async () => {
    for (let i = 0; i < 30; i++) expect((await act(i % 2 ? "reactivate" : "suspend", ids.member!)).status).toBe(200);
    for (const action of Object.keys(run) as (keyof typeof run)[]) expect(await act(action, ids.member!)).toMatchObject({ status: 429, body: { detail: "You've made 30 changes in the last hour. Try again later." } });
    who.userId = admin2;
    expect((await act("suspend", ids.member!)).status).toBe(200);
  });
});

describe("what the person's page offers", () => {
  it("lists the actions the account can take now", async () => {
    expect((await open(ids.member!)).actions).toEqual(["suspend", "password-reset"]);
    await act("suspend", ids.member!);
    expect((await open(ids.member!)).actions).toEqual(["reactivate"]);
    for (const t of ["admin", "admin2", "disabledAdmin", "deleted", "deletedDisabled", "invited"]) expect([t, (await open(ids[t]!)).actions]).toEqual([t, []]);
  });

  it("counts the workspaces that would lose their only active owner", async () => {
    const count = async (id = w.owner.id) => (await open(id)).soleOwnerOf;
    expect(await count()).toBe(1);
    expect(await count(ids.member!)).toBe(0);
    // A second workspace where they own by the old role column, next to a suspended owner.
    const legacy = await settingsWorkspace("w-legacy");
    await prisma.workspaceMember.create({ data: { workspaceId: legacy.ws, userId: w.owner.id, role: "OWNER" } });
    expect(await count()).toBe(1);
    await prisma.user.update({ where: { id: legacy.owner.id }, data: { status: "DISABLED" } });
    expect(await count()).toBe(2);
    await prisma.user.update({ where: { id: legacy.owner.id }, data: { status: "ACTIVE", deletedAt: new Date() } });
    expect(await count()).toBe(2);
    // Another active owner in the first one.
    const second = await addMember(w.ws, w.roles, "second-owner@x.test", "owner");
    expect(await count()).toBe(1);
    expect(await count(second.user.id)).toBe(0);
    await act("suspend", w.owner.id);
    expect(await count()).toBe(0);
    expect(await count(second.user.id)).toBe(1);
  });
});
