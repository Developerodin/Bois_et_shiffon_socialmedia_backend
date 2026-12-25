import { beforeAll, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ userId: null as string | null, workspace: "" }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: async () => m.userId }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (name === SHELL_COOKIE_WORKSPACE ? { name, value: m.workspace } : undefined) }) }));

import { GET } from "@/app/api/v1/me/shell/route";
import { prisma } from "@/server/db/prisma";
import { SHELL_COOKIE_WORKSPACE } from "@/shared";
import { addMember, settingsWorkspace } from "./settings-helpers";

/** Who a person without a project can ask (/me/shell's noProject): names only, five at most, of their own workspace. */
let w: Awaited<ReturnType<typeof settingsWorkspace>>;
let newcomer = "";
async function shell(userId: string, ws = w.ws) {
  m.userId = userId;
  m.workspace = ws;
  return (await GET(new Request("http://x/api/v1/me/shell"))).json();
}

beforeAll(async () => {
  w = await settingsWorkspace("w-noproject");
  newcomer = (await addMember(w.ws, w.roles, "newcomer@w-noproject.test", "member", "Nia New")).user.id;
  const other = await settingsWorkspace("w-noproject-other");
  await prisma.user.update({ where: { id: other.owner.id }, data: { name: "Stranger" } });
});

describe("GET /api/v1/me/shell: noProject", () => {
  it("names who can add them to a project, of their own workspace", async () => {
    await addMember(w.ws, w.roles, "dana@w-noproject.test", "admin", " Dana ");
    await addMember(w.ws, w.roles, "peer@w-noproject.test", "member", "Peer");
    expect((await shell(newcomer)).noProject).toEqual({ exists: true, helpers: ["Olive Owner", "Dana"] });
  });

  it("goes by the permission of a role, not its name", async () => {
    const role = (slug: string, permissions: string[]) => prisma.role.create({ data: { workspaceId: w.ws, slug, name: slug, scope: "WORKSPACE", permissions } });
    const [helper, blind] = [await role("helper", ["brand.read", "project.members.manage"]), await role("blind", ["project.members.manage"])];
    await addMember(w.ws, { helper: helper.id }, "kim@w-noproject.test", "helper", "Kim");
    // Without a project of their own to open, somebody can't add anyone to one.
    const { user } = await addMember(w.ws, { blind: blind.id }, "pat@w-noproject.test", "blind", "Pat");
    for (const id of [newcomer, user.id]) expect((await shell(id)).noProject.helpers).toEqual(["Olive Owner", "Dana", "Kim"]);
  });

  it("leaves out people without a name, with an address for one, suspended or deleted, and never sends an address", async () => {
    await addMember(w.ws, w.roles, "nameless@w-noproject.test", "admin");
    await addMember(w.ws, w.roles, "blank@w-noproject.test", "admin", "  ");
    await addMember(w.ws, w.roles, "asname@w-noproject.test", "admin", "asname@w-noproject.test");
    const gone = (await addMember(w.ws, w.roles, "gone@w-noproject.test", "admin", "Gone")).user.id;
    await prisma.user.update({ where: { id: gone }, data: { deletedAt: new Date() } });
    const off = (await addMember(w.ws, w.roles, "off@w-noproject.test", "admin", "Off")).user.id;
    await prisma.user.update({ where: { id: off }, data: { status: "DISABLED" } });
    const { noProject } = await shell(newcomer);
    expect(noProject.helpers).toEqual(["Olive Owner", "Dana", "Kim"]);
    expect(JSON.stringify(noProject)).not.toMatch(/@|nameless|asname/);
  });

  it("sends five names at most", async () => {
    for (const n of ["Sam", "Lee", "Max"]) await addMember(w.ws, w.roles, `${n.toLowerCase()}@w-noproject.test`, "admin", n);
    expect((await shell(newcomer)).noProject.helpers).toEqual(["Olive Owner", "Dana", "Kim", "Sam", "Lee"]);
  });

  it("is only for somebody who sees no project and can't create one", async () => {
    expect(await shell(w.owner.id)).not.toHaveProperty("noProject");
    const creator = await prisma.role.create({ data: { workspaceId: w.ws, slug: "founder", name: "Founder", scope: "WORKSPACE", permissions: ["brand.create"] } });
    const { user } = await addMember(w.ws, { founder: creator.id }, "founder@w-noproject.test", "founder", "Cleo");
    expect(await shell(user.id)).not.toHaveProperty("noProject");
    await prisma.brandMember.create({ data: { workspaceId: w.ws, brandId: w.brandId, userId: newcomer, roleId: w.roles["project-admin"]! } });
    expect(await shell(newcomer)).not.toHaveProperty("noProject");
  });

  it("without a project (an archived one doesn't count): who can add the brand", async () => {
    const empty = await settingsWorkspace("w-noproject-empty");
    await prisma.brand.update({ where: { id: empty.brandId }, data: { status: "ARCHIVED" } });
    const people = await prisma.role.create({ data: { workspaceId: empty.ws, slug: "people", name: "People", scope: "WORKSPACE", permissions: ["project.members.manage"] } });
    await addMember(empty.ws, { people: people.id }, "people@w-noproject.test", "people", "Pia");
    const { user } = await addMember(empty.ws, empty.roles, "early@w-noproject.test", "member", "Early");
    expect((await shell(user.id, empty.ws)).noProject).toEqual({ exists: false, helpers: ["Olive Owner"] });
  });
});
