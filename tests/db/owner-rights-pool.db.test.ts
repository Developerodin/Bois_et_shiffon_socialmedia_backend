import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/server/jobs/runner", () => ({ kickRunner: vi.fn() }));
// The app's own small pool: five connections. A locked transaction that also needs one from outside itself would wait
// for a connection that only the transactions waiting for its lock could give back.
vi.mock("@/server/db/prisma", async () => {
  const { PrismaClient } = await import("@prisma/client");
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set("connection_limit", "5");
  return { prisma: new PrismaClient({ datasourceUrl: url.toString(), log: [] }) };
});

import { prisma } from "@/server/db/prisma";
import { acceptInvitation } from "@/server/services/accounts";
import { provisionGoogleUser } from "@/server/services/google-signup";
import { changeMemberRole, removeMember } from "@/server/services/workspace-admin";
import { addMember, invitationRow, settingsWorkspace } from "./settings-helpers";

beforeAll(() => {
  process.env.SMTP_HOST = "";
});

/** Runs `calls` at once with an unrelated read beside them: how each ended, and how long the read and all of it took. */
async function burst(calls: (() => Promise<unknown>)[]) {
  const start = performance.now();
  const running = Promise.allSettled(calls.map((c) => c()));
  await new Promise((r) => setTimeout(r, 100)); // the locks are taken by now
  const readStart = performance.now();
  await prisma.user.count();
  const read = performance.now() - readStart;
  return { results: await running, read, all: performance.now() - start };
}
/** A freeze lasts 5 to 10 s (the transaction's and the pool's time-outs). */
const QUICK = 2_500;

describe("more calls at once than the pool has connections", () => {
  it("eight accepts of one link by someone who is already a member: eight 409s, quickly", async () => {
    const w = await settingsWorkspace("w-pool-accept");
    const admin = (await addMember(w.ws, w.roles, "admin@pool.test", "admin")).user;
    const { user } = await addMember(w.ws, w.roles, "in@pool.test", "member");
    const { token } = await invitationRow(w.ws, w.roles.member!, "in@pool.test", admin.id);
    const { results, read, all } = await burst(Array.from({ length: 8 }, () => () => acceptInvitation({ token, signedInUserId: user.id })));
    for (const r of results) expect(r).toMatchObject({ status: "rejected", reason: { status: 409 } });
    expect(read).toBeLessThan(QUICK);
    expect(all).toBeLessThan(QUICK);
  });

  it("eight Google sign-ups into one workspace, through a project invitation each: all join, quickly", async () => {
    const w = await settingsWorkspace("w-pool-google");
    const admin = (await addMember(w.ws, w.roles, "admin@pool-g.test", "admin")).user;
    const users = [];
    for (let i = 0; i < 8; i++) {
      const email = `g${i}@pool-g.test`;
      await invitationRow(w.ws, w.roles.creator!, email, admin.id, { brandId: w.brandId });
      users.push(await prisma.user.create({ data: { email, status: "ACTIVE" } }));
    }
    const { results, read } = await burst(users.map((u) => () => provisionGoogleUser({ id: u.id, email: u.email })));
    for (const r of results) expect(r).toMatchObject({ status: "fulfilled", value: { joined: 1 } });
    expect(read).toBeLessThan(QUICK);
  });

  it("eight role changes and eight removals: all done, quickly", async () => {
    const w = await settingsWorkspace("w-pool-members");
    const admin = (await addMember(w.ws, w.roles, "admin@pool-m.test", "admin")).user;
    const people = [];
    for (let i = 0; i < 8; i++) people.push((await addMember(w.ws, w.roles, `p${i}@pool-m.test`, "member")).member);
    const changed = await burst(people.map((p) => () => changeMemberRole(w.ws, admin.id, p.id, w.roles.admin!)));
    const removed = await burst(people.map((p) => () => removeMember(w.ws, admin.id, p.id)));
    for (const b of [changed, removed]) {
      expect(b.results.map((r) => r.status)).toEqual(Array(8).fill("fulfilled"));
      expect(b.read).toBeLessThan(QUICK);
    }
  });
});
