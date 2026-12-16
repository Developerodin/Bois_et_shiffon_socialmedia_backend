import { beforeAll, beforeEach, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: { id: who.userId } })) }));
const mail = vi.hoisted(() => ({ sendMail: vi.fn() }));
vi.mock("nodemailer", () => ({ default: { createTransport: () => mail } }));
vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));

import type { AdminPerson, AdminPersonActionResult } from "@/shared";
import { GET as person } from "@/app/api/v1/admin/people/[userId]/route";
import { POST as reactivate } from "@/app/api/v1/admin/people/[userId]/reactivate/route";
import { POST as suspend } from "@/app/api/v1/admin/people/[userId]/suspend/route";
import { kickRunner } from "@/server/jobs/runner";
import { prisma } from "@/server/db/prisma";
import { sendOutboxEmail } from "@/server/email/outbox";

/** The e-mail that tells a reactivated person their account works again. */
let admin = "";
let admin2 = "";
let ana = "";
const press = async (action: typeof suspend, userId = ana) => {
  const res = await action(new Request("http://x/api/v1/admin/people/u/x", { method: "POST" }), { params: Promise.resolve({ userId }) });
  return { status: res.status, body: (await res.json()) as AdminPersonActionResult };
};
const mails = () => prisma.emailOutbox.findMany({ orderBy: { createdAt: "asc" } });
const unsent = async () => ((await (await person(new Request("http://x/api/v1/admin/people/u"), { params: Promise.resolve({ userId: ana }) })).json()) as AdminPerson).reactivationEmailUnsent;
const send = async () => {
  for (const { id } of await mails()) await sendOutboxEmail({ outboxId: id }).catch(() => {});
};

beforeAll(async () => {
  const make = async (email: string, data: object = {}) => (await prisma.user.create({ data: { email, status: "ACTIVE", ...data } })).id;
  admin = await make("admin@x.test", { isPlatformAdmin: true });
  admin2 = await make("admin2@x.test", { isPlatformAdmin: true });
  ana = await make("ana@x.test", { name: "Ana" });
});
beforeEach(async () => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv("SMTP_HOST", "smtp.invalid");
  vi.stubEnv("EMAIL_FROM", "test@x.test");
  who.userId = admin;
  await prisma.supportRequest.deleteMany();
  await prisma.auditEvent.deleteMany();
  await prisma.emailOutbox.deleteMany();
  await prisma.job.deleteMany();
  await prisma.rateLimitBucket.deleteMany();
  await prisma.user.update({ where: { id: ana }, data: { status: "ACTIVE" } });
});

it("goes once to the account's address, with the sign-in link and nothing from the request", async () => {
  vi.stubEnv("AUTH_URL", "https://app.example.com");
  await prisma.supportRequest.create({ data: { userId: ana, message: "zebrafish" } });
  await press(suspend);
  expect(kickRunner).not.toHaveBeenCalled();
  expect(await press(reactivate)).toEqual({ status: 200, body: { ok: true, email: "queued" } });
  expect(kickRunner).toHaveBeenCalledTimes(1);
  expect(await mails()).toMatchObject([
    { to: "ana@x.test", ref: `reactivated:${ana}`, html: null, subject: "Your account works again", text: "Your account works again. You can sign in the way you did before: https://app.example.com/login" },
  ]);
  expect(await prisma.job.count({ where: { type: "email.send" } })).toBe(1);
  // Pressed again, it is refused before any mail.
  expect((await press(reactivate)).status).toBe(409);
  expect(await mails()).toHaveLength(1);
});

it("is one when two admins press at once, and one more for each later round", async () => {
  await press(suspend);
  const one = press(reactivate);
  who.userId = admin2;
  expect((await Promise.all([one, press(reactivate)])).map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await mails()).toHaveLength(1);
  await press(suspend);
  await press(reactivate);
  expect(await mails()).toHaveLength(2);
});

it("never undoes the reactivation when it can't be queued", async () => {
  await press(suspend);
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  await prisma.$executeRaw`ALTER TABLE "EmailOutbox" RENAME TO "EmailOutbox_away"`;
  try {
    expect(await press(reactivate)).toEqual({ status: 200, body: { ok: true, email: "failed" } });
  } finally {
    await prisma.$executeRaw`ALTER TABLE "EmailOutbox_away" RENAME TO "EmailOutbox"`;
  }
  expect(logged.mock.calls.some((c) => String(c[0]).startsWith("[people]"))).toBe(true);
  logged.mockRestore();
  expect((await prisma.user.findUniqueOrThrow({ where: { id: ana } })).status).toBe("ACTIVE");
  expect(await prisma.auditEvent.count({ where: { action: "platform.person_reactivated" } })).toBe(1);
});

it("says when mail isn't set up, then and on the person's page", async () => {
  vi.stubEnv("SMTP_HOST", "");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await press(suspend);
  expect(await press(reactivate)).toEqual({ status: 200, body: { ok: true, email: "not_configured" } });
  expect(await unsent()).toBe(false);
  await send();
  expect(await unsent()).toBe(true);
});

it("isn't sent to someone suspended again before it went", async () => {
  await press(suspend);
  await press(reactivate);
  await press(suspend);
  await send();
  expect(mail.sendMail).not.toHaveBeenCalled();
  expect(await mails()).toEqual([]);
});

it("shows on the person's page while it fails, and no longer once a retry works or they are suspended", async () => {
  await press(suspend);
  await press(reactivate);
  expect(await unsent()).toBe(false);
  mail.sendMail.mockRejectedValueOnce(new Error("refused"));
  await send();
  expect(await unsent()).toBe(true);
  await press(suspend);
  expect(await unsent()).toBe(false);
  await prisma.user.update({ where: { id: ana }, data: { status: "ACTIVE" } });
  expect(await unsent()).toBe(true);
  await send();
  expect(mail.sendMail).toHaveBeenCalledTimes(2);
  expect(mail.sendMail).toHaveBeenLastCalledWith(expect.objectContaining({ to: "ana@x.test", subject: "Your account works again" }));
  expect(await unsent()).toBe(false);
});
