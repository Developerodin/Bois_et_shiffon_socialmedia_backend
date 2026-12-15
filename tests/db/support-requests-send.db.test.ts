import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const jar = vi.hoisted(() => ({ ticket: "", set: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "suspended-report" && jar.ticket ? { name, value: jar.ticket } : undefined), set: jar.set }),
}));
const who = vi.hoisted(() => ({ userId: null as string | null }));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => (who.userId ? { user: { id: who.userId } } : null)) }));

import { SUPPORT_MESSAGE_MAX } from "@/shared";
import { POST as sendSuspended } from "@/app/api/v1/auth/suspended-report/route";
import { POST as sendSignedIn } from "@/app/api/v1/support-requests/route";
import { signTicket } from "@/server/auth/ticket";
import { prisma } from "@/server/db/prisma";
import { createSupportRequest } from "@/server/services/support-requests";
import { addMember, settingsWorkspace } from "./settings-helpers";

let w: Awaited<ReturnType<typeof settingsWorkspace>>;
let member = "";
let suspended = "";
const request = (body: unknown, headers: Record<string, string> = {}) => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new Request("http://x/api/v1/support-requests", { method: "POST", body: text, headers: { "content-length": String(Buffer.byteLength(text)), "x-forwarded-for": "1.2.3.4", ...headers } });
};
const answer = async (res: Response) => ({ status: res.status, ...((await res.json()) as { detail?: string; ok?: boolean }) });
const signedIn = async (body: unknown, headers?: Record<string, string>) => answer(await sendSignedIn(request(body, headers)));
const fromForm = async (body: unknown, headers?: Record<string, string>) => answer(await sendSuspended(request(body, headers)));
const stored = () => prisma.supportRequest.findMany({ orderBy: { createdAt: "asc" } });
const OK = { status: 200, ok: true };

beforeEach(async () => {
  await prisma.user.deleteMany();
  await prisma.workspace.deleteMany();
  await prisma.rateLimitBucket.deleteMany();
  await prisma.auditEvent.deleteMany();
  jar.set.mockReset();
  w = await settingsWorkspace("w-support");
  member = (await addMember(w.ws, w.roles, "member@x.test", "member")).user.id;
  suspended = (await prisma.user.create({ data: { email: "suspended@x.test", status: "DISABLED", sessionVersion: 4 } })).id;
  who.userId = member;
  jar.ticket = await signTicket("suspended", { sub: suspended, sv: 4 });
});
afterEach(() => vi.restoreAllMocks());

describe("the message", () => {
  it("is saved with the person, the path and the workspace, and nothing else", async () => {
    expect(await signedIn({ message: " It broke.\r\nTwice. ", page: "/calendar?q=secret#x", workspaceId: w.ws })).toEqual(OK);
    expect(await stored()).toEqual([
      { id: expect.any(String), userId: member, workspaceId: w.ws, page: "/calendar", message: "It broke.\nTwice.", createdAt: expect.any(Date), resolvedAt: null, resolvedByUserId: null },
    ]);
  });

  it("drops a workspace that isn't theirs and a page that isn't a path", async () => {
    const other = await settingsWorkspace("w-other");
    for (const [message, page] of [["a", "https://evil.example/x"], ["b", "/admin/people"], ["c", "/x\u0000y"], ["e", "/x\ud83d"]]) expect(await signedIn({ message, page, workspaceId: other.ws })).toEqual(OK);
    expect(await signedIn({ message: "d", page: null, workspaceId: null })).toEqual(OK);
    for (const [message, workspaceId] of [["f", "a\u0000b"], ["g", "a\ud83d"]]) expect(await signedIn({ message, workspaceId })).toEqual(OK);
    expect((await stored()).map((r) => [r.page, r.workspaceId])).toEqual(Array(7).fill([null, null]));
  });

  it("keeps line breaks and both joiners, and survives NUL and half an emoji", async () => {
    const text = "می\u200cخواهم\nक्\u200dष";
    expect(await signedIn({ message: text })).toEqual(OK);
    expect(await signedIn('{"message":"a\\u0000b \\ud83d"}')).toEqual(OK);
    expect((await stored()).map((r) => r.message)).toEqual([text, "a b \ufffd"]);
  });

  it("takes 1 to 2,000 characters, counted after cleaning", async () => {
    expect((await signedIn({ message: " \n\u200b " })).status).toBe(422);
    expect((await signedIn({ message: "x".repeat(SUPPORT_MESSAGE_MAX + 1) })).status).toBe(422);
    expect(await signedIn({ message: `  ${"x".repeat(SUPPORT_MESSAGE_MAX)}\n` })).toEqual(OK);
    for (const bad of ["", "not json", {}, { message: 5 }, null]) expect((await signedIn(bad)).status).toBe(422);
    expect(await stored()).toHaveLength(1);
  });

  it("refuses a body over 16 KB", async () => {
    expect((await signedIn({ message: "x", page: "y".repeat(17_000) })).status).toBe(413);
    expect((await fromForm({ message: "x", page: "y".repeat(17_000) })).status).toBe(413);
  });
});

describe("who can send", () => {
  it("is nobody signed out, and no platform admin", async () => {
    who.userId = null;
    expect((await signedIn({ message: "m" })).status).toBe(401);
    who.userId = (await prisma.user.create({ data: { email: "admin@x.test", isPlatformAdmin: true } })).id;
    expect(await signedIn({ message: "m" })).toMatchObject({ status: 403, detail: "Platform admin accounts can't send requests." });
    expect(await stored()).toEqual([]);
  });

  it("is a suspended person with the ticket, whoever is signed in in the same browser", async () => {
    expect(await fromForm({ message: "Why?", page: "/calendar", workspaceId: w.ws })).toEqual(OK);
    expect(await stored()).toMatchObject([{ userId: suspended, message: "Why?", page: null, workspaceId: null }]);
    // The cookie goes after a send, with its own path: without it the browser keeps it.
    expect(jar.set).toHaveBeenCalledWith("suspended-report", "", expect.objectContaining({ path: "/api/v1/auth/suspended-report", maxAge: 0 }));
  });

  it("takes the ticket nowhere else, and nothing else as the ticket", async () => {
    who.userId = null;
    expect((await signedIn({ message: "m" })).status).toBe(401);
    expect((await signedIn({ message: "m" }, { authorization: `Bearer ${jar.ticket}` })).status).toBe(401);
    for (const bad of ["", "nonsense", await signTicket("phone", { sub: suspended, sv: 4 })]) {
      jar.ticket = bad;
      expect((await fromForm({ message: "m" })).status).toBe(401);
    }
    expect(await stored()).toEqual([]);
    expect(jar.set).not.toHaveBeenCalled();
  });

  it.each([
    ["suspended again since", { sessionVersion: 5 }, 401],
    ["deleted", { deletedAt: new Date() }, 401],
    ["made an admin", { isPlatformAdmin: true }, 401],
    ["back to invited", { status: "INVITED" }, 401],
    ["reactivated", { status: "ACTIVE" }, 409],
  ] as const)("checks the account again: %s", async (_, data, status) => {
    await prisma.user.update({ where: { id: suspended }, data });
    expect(await fromForm({ message: "m" })).toMatchObject({ status, ...(status === 409 && { detail: "Your account works again. Sign in to continue." }) });
    expect(await stored()).toEqual([]);
    expect(await prisma.rateLimitBucket.count()).toBe(0);
  });

  it("refuses a ticket whose account is gone", async () => {
    await prisma.user.delete({ where: { id: suspended } });
    expect((await fromForm({ message: "m" })).status).toBe(401);
  });
});

describe("duplicates and limits", () => {
  it("makes one row of two sends at once and of a retry, and a new one after it is resolved", async () => {
    expect(await Promise.all([signedIn({ message: "same" }), signedIn({ message: "same " })])).toEqual([OK, OK]);
    expect(await signedIn({ message: "same" })).toEqual(OK);
    expect(await stored()).toHaveLength(1);
    expect(await prisma.rateLimitBucket.findMany()).toMatchObject([{ count: 1 }]); // the repeats cost nothing
    await prisma.supportRequest.updateMany({ data: { resolvedAt: new Date() } });
    expect(await signedIn({ message: "same" })).toEqual(OK);
    expect(await stored()).toHaveLength(2);
  });

  it("makes one row of a burst of the same words, and counts it once", async () => {
    // Straight to the service and in rounds: two sends through the route rarely overlap, and would pass without the lock.
    for (const message of ["a", "b", "c", "d", "e"]) await Promise.all(Array.from({ length: 8 }, () => createSupportRequest({ userId: member, message })));
    expect((await stored()).map((r) => r.message)).toEqual(["a", "b", "c", "d", "e"]);
    expect(await prisma.rateLimitBucket.findMany()).toMatchObject([{ count: 5 }]);
  });

  it("doesn't take another person's same words for a duplicate", async () => {
    await signedIn({ message: "same" });
    await fromForm({ message: "same" });
    expect(await stored()).toHaveLength(2);
  });

  it("takes 10 a day from a person, on both routes together", async () => {
    for (let i = 0; i < 6; i++) expect(await fromForm({ message: `form ${i}` })).toEqual(OK);
    await prisma.user.update({ where: { id: suspended }, data: { status: "ACTIVE" } });
    who.userId = suspended;
    for (let i = 0; i < 4; i++) expect(await signedIn({ message: `dialog ${i}` })).toEqual(OK);
    expect(await signedIn({ message: "one more" })).toMatchObject({ status: 429, detail: "You've sent several messages already. Try again tomorrow." });
    expect(await signedIn({ message: "dialog 3" })).toEqual(OK); // already here
    who.userId = member;
    expect(await signedIn({ message: "someone else" })).toEqual(OK);
    expect(await stored()).toHaveLength(11);
  });

  it("takes 30 an hour from one address on the suspended route only, and a refusal uses up nobody's day", async () => {
    const people = await Promise.all([1, 2, 3, 4].map((n) => prisma.user.create({ data: { email: `s${n}@x.test`, status: "DISABLED" } })));
    const as = async (n: number) => (jar.ticket = await signTicket("suspended", { sub: people[n]!.id, sv: 0 }));
    for (const n of [0, 1, 2]) {
      await as(n);
      for (let i = 0; i < 10; i++) expect(await fromForm({ message: `m ${i}` })).toEqual(OK);
    }
    await as(3);
    expect(await fromForm({ message: "m" })).toMatchObject({ status: 429, detail: "You've sent several messages already. Try again in an hour." });
    expect(await signedIn({ message: "m" })).toEqual(OK);
    for (let i = 0; i < 10; i++) expect(await fromForm({ message: `m ${i}` }, { "x-forwarded-for": "5.6.7.8" })).toEqual(OK);
  });

  it("counts nothing for a request without a ticket", async () => {
    jar.ticket = "";
    for (let i = 0; i < 3; i++) await fromForm({ message: `m ${i}` });
    expect(await prisma.rateLimitBucket.count()).toBe(0);
  });
});

describe("the words stay private", () => {
  const WORD = "zebrafish";
  const METHODS = ["log", "error", "warn", "info", "debug", "trace", "dir"] as const;
  /** Everything printed while `run` goes, on the console or straight to the process's output. */
  async function printed(run: () => Promise<unknown>) {
    const out: string[] = [];
    const keep = (...args: unknown[]) => (out.push(args.map((a) => (a instanceof Error ? `${a.stack} ${JSON.stringify(a)}` : typeof a === "string" ? a : JSON.stringify(a))).join(" ")), true);
    const spies = [...METHODS.map((m) => vi.spyOn(console, m).mockImplementation(keep as never)), vi.spyOn(process.stdout, "write").mockImplementation(keep as never), vi.spyOn(process.stderr, "write").mockImplementation(keep as never)];
    try {
      await run();
      await new Promise((r) => setTimeout(r, 50)); // Prisma's own line comes on an event
    } finally {
      for (const s of spies) s.mockRestore();
    }
    return out.join("\n");
  }

  it("is in no audit row", async () => {
    await signedIn({ message: WORD });
    await fromForm({ message: WORD });
    expect(await prisma.auditEvent.count()).toBe(0);
  });

  it("isn't printed when the table is missing", async () => {
    await prisma.$executeRaw`ALTER TABLE "SupportRequest" RENAME TO "SupportRequest_away"`;
    let seen = "";
    const answers: unknown[] = [];
    try {
      seen = await printed(async () => answers.push(await signedIn({ message: WORD }), await fromForm({ message: WORD })));
    } finally {
      await prisma.$executeRaw`ALTER TABLE "SupportRequest_away" RENAME TO "SupportRequest"`;
    }
    expect(answers).toMatchObject([{ status: 500 }, { status: 500 }]);
    expect(seen).toContain("prisma:error"); // Prisma's own line was caught too
    expect(seen).toContain("[support]");
    expect(seen).not.toContain(WORD);
    expect(jar.set).not.toHaveBeenCalled(); // they can try again
  });

  it("isn't printed when the person is gone", async () => {
    who.userId = "nobody";
    const seen = await printed(async () => expect((await signedIn({ message: WORD })).status).toBe(500));
    expect(seen).toContain("prisma:error"); // Prisma's own line was caught too
    expect(seen).toContain("[support]");
    expect(seen).not.toContain(WORD);
  });

  it("has no CHECK constraint on its table: Postgres puts the whole failing row in that error, and Prisma prints it", async () => {
    expect(await prisma.$queryRaw`SELECT conname FROM pg_constraint WHERE conrelid = '"SupportRequest"'::regclass AND contype = 'c'`).toEqual([]);
  });
});
