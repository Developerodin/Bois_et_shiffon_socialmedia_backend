import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const who = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: { id: who.userId } })) }));

import type { AdminRequests } from "@/shared";
import { POST as resolve } from "@/app/api/v1/admin/requests/[requestId]/resolve/route";
import { GET as requests } from "@/app/api/v1/admin/requests/route";
import { prisma } from "@/server/db/prisma";
import { openRequestCount } from "@/server/services/support-requests";

/** What platform admins read and do with the problems customers reported. */
let admin = "";
let admin2 = "";
let ana = "";
let workspaceId = "";
const at = (n: number) => new Date(Date.UTC(2026, 10, 1, 0, n));
const list = async (q = "") => (await (await requests(new Request(`http://x/api/v1/admin/requests${q}`))).json()) as AdminRequests;
const add = (message: string, data: object = {}) => prisma.supportRequest.create({ data: { userId: ana, message, ...data } });
const resolveIt = async (requestId: string) => {
  const res = await resolve(new Request("http://x/api/v1/admin/requests/r/resolve", { method: "POST" }), { params: Promise.resolve({ requestId }) });
  return { status: res.status, body: (await res.json()) as { ok?: true; detail?: string } };
};
const views = () => prisma.auditEvent.findMany({ where: { action: "platform.requests_viewed" } });

beforeAll(async () => {
  const make = async (email: string, data: object = {}) => (await prisma.user.create({ data: { email, status: "ACTIVE", ...data } })).id;
  admin = await make("admin@x.test", { isPlatformAdmin: true });
  admin2 = await make("admin2@x.test", { isPlatformAdmin: true });
  ana = await make("ana@x.test", { name: "Ana" });
  workspaceId = (await prisma.workspace.create({ data: { name: "Shop", slug: "shop" } })).id;
});
beforeEach(async () => {
  vi.clearAllMocks();
  who.userId = admin;
  await prisma.supportRequest.deleteMany();
  await prisma.auditEvent.deleteMany();
  await prisma.user.update({ where: { id: ana }, data: { status: "ACTIVE", deletedAt: null } });
});

describe("the list", () => {
  it("shows open ones by default with who, where and what, and resolved ones with who did it", async () => {
    await add("Open\none", { createdAt: at(1), workspaceId, page: "/calendar" });
    await add("Done", { createdAt: at(0), resolvedAt: at(5), resolvedByUserId: admin2 });
    const open = await list();
    expect(open).toMatchObject({ page: 1, total: 1, pages: 1, next: null, status: "open" });
    expect(open.rows).toEqual([
      { id: expect.any(String), createdAt: at(1).toISOString(), message: "Open\none", page: "/calendar", person: { id: ana, name: "Ana", email: "ana@x.test", status: "ACTIVE" }, canReactivate: false, workspace: { id: workspaceId, name: "Shop" }, resolvedAt: null, resolvedBy: null },
    ]);
    expect((await list("?status=odd")).status).toBe("open");
    const done = await list("?status=resolved");
    expect(done).toMatchObject({ status: "resolved", rows: [{ message: "Done", page: null, workspace: null, resolvedAt: at(5).toISOString(), resolvedBy: "admin2@x.test" }] });
  });

  it("orders open by sending and resolved by resolving, newest first, the id breaking ties", async () => {
    await prisma.supportRequest.createMany({
      data: [
        { id: "a", userId: ana, message: "a", createdAt: at(1) },
        { id: "c", userId: ana, message: "c", createdAt: at(1) },
        { id: "b", userId: ana, message: "b", createdAt: at(2) },
        { id: "x", userId: ana, message: "x", createdAt: at(9), resolvedAt: at(10) },
        { id: "y", userId: ana, message: "y", createdAt: at(1), resolvedAt: at(12) },
        { id: "z", userId: ana, message: "z", createdAt: at(1), resolvedAt: at(10) },
      ],
    });
    expect((await list()).rows.map((r) => r.id)).toEqual(["b", "c", "a"]);
    expect((await list("?status=resolved")).rows.map((r) => r.id)).toEqual(["y", "z", "x"]);
  });

  it("pages by 50 with a total", async () => {
    await prisma.supportRequest.createMany({ data: Array.from({ length: 51 }, (_, i) => ({ userId: ana, message: `m${i}`, createdAt: at(i) })) });
    expect(await list()).toMatchObject({ total: 51, pages: 2, next: "2" });
    const last = await list("?page=2");
    expect(last).toMatchObject({ page: 2, total: 51, next: null });
    expect(last.rows.map((r) => r.message)).toEqual(["m0"]);
    expect((await list("?page=3")).rows).toEqual([]);
  });

  it.each([
    [{ status: "DISABLED" }, true],
    [{ status: "DISABLED", deletedAt: new Date() }, false],
    [{ status: "INVITED" }, false],
    [{ status: "ACTIVE" }, false],
  ] as const)("offers to reactivate only an account that can be: %o", async (data, can) => {
    await add("m");
    await prisma.user.update({ where: { id: ana }, data });
    expect((await list()).rows).toMatchObject([{ canReactivate: can, person: { status: data.status } }]);
  });

  it("never offers it for a disabled platform admin", async () => {
    const off = await prisma.user.create({ data: { email: "off-admin@x.test", status: "DISABLED", isPlatformAdmin: true } });
    await add("m", { userId: off.id });
    expect((await list()).rows).toMatchObject([{ canReactivate: false }]);
  });
});

describe("the record of reading", () => {
  it("is one row per admin in 10 minutes, with nothing from the messages", async () => {
    await add("zebrafish");
    await Promise.all([list(), list(), list("?status=resolved")]);
    await list("?page=2");
    expect(await views()).toMatchObject([{ actorUserId: admin, entityType: "SupportRequest", entityId: "list", workspaceId: null, metadata: null }]);
    who.userId = admin2;
    await list();
    expect(await views()).toHaveLength(2);
    await prisma.auditEvent.updateMany({ data: { createdAt: new Date(Date.now() - 11 * 60_000) } });
    await list();
    expect(await views()).toHaveLength(3);
  });

  it("is needed: without it nothing is read", async () => {
    await add("m");
    await prisma.$executeRaw`ALTER TABLE "AuditEvent" ADD CONSTRAINT no_reads CHECK (action <> 'platform.requests_viewed')`;
    try {
      await expect(list()).rejects.toThrow();
    } finally {
      await prisma.$executeRaw`ALTER TABLE "AuditEvent" DROP CONSTRAINT no_reads`;
    }
  });
});

describe("marking as resolved", () => {
  it("keeps who and when, writes one log row without the message, and leaves the open count", async () => {
    const r = await add("zebrafish");
    await add("other");
    expect(await openRequestCount()).toBe(2);
    expect(await resolveIt(r.id)).toEqual({ status: 200, body: { ok: true } });
    expect(await prisma.supportRequest.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ resolvedAt: expect.any(Date), resolvedByUserId: admin });
    expect(await prisma.auditEvent.findMany()).toMatchObject([{ action: "platform.request_resolved", actorUserId: admin, entityType: "SupportRequest", entityId: r.id, workspaceId: null, metadata: null }]);
    expect(await openRequestCount()).toBe(1);
  });

  it("by two admins at once happens once, and the other is told", async () => {
    const r = await add("m");
    const one = resolveIt(r.id);
    who.userId = admin2;
    const results = await Promise.all([one, resolveIt(r.id)]);
    expect(results.map((x) => x.status).sort()).toEqual([200, 409]);
    expect(results.find((x) => x.status === 409)!.body.detail).toBe("Another admin already resolved this.");
    expect(await prisma.auditEvent.count()).toBe(1);
  });

  it("says when the message is gone", async () => {
    expect(await resolveIt("nope")).toMatchObject({ status: 404, body: { detail: "This request no longer exists." } });
    expect(await prisma.auditEvent.count()).toBe(0);
  });

  it("isn't held by the 30 account changes an hour", async () => {
    for (let i = 0; i < 32; i++) expect((await resolveIt((await add(`m${i}`)).id)).status).toBe(200);
  });
});
