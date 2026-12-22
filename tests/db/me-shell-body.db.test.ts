import { beforeAll, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ userId: null as string | null, cookies: {} as Record<string, string> }));
vi.mock("@/server/auth/request-user", () => ({ requestUserId: async () => m.userId }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name in m.cookies ? { name, value: m.cookies[name] } : undefined) }),
}));

import { GET } from "@/app/api/v1/me/shell/route";
import { rolePermissions, SYSTEM_ROLES } from "@/server/auth/permissions.catalog";
import { prisma } from "@/server/db/prisma";
import { SHELL_COOKIE_BRAND, SHELL_COOKIE_WORKSPACE } from "@/shared";
import { addMember, settingsWorkspace } from "./settings-helpers";

/**
 * /me/shell's whole body, for the access paths it takes: the response must stay exactly this (values and permission
 * order) whatever the shell's reads become.
 */
let w: Awaited<ReturnType<typeof settingsWorkspace>>;
let brandA = ""; // "Alpha", first by name
let archived = ""; // "Zulu", archived
const perms = (slug: string) => rolePermissions({ ...SYSTEM_ROLES.find((r) => r.slug === slug)!, isSystem: true });
const union = (...lists: string[][]) => [...new Set(lists.flat())];

async function shell(userId: string | null, cookies: Record<string, string> = {}) {
  m.userId = userId;
  m.cookies = cookies;
  const res = await GET(new Request("http://x/api/v1/me/shell"));
  return { status: res.status, body: await res.json() };
}
const cookie = (ws: string, brand?: string) => ({ [SHELL_COOKIE_WORKSPACE]: ws, ...(brand ? { [SHELL_COOKIE_BRAND]: brand } : {}) });

beforeAll(async () => {
  w = await settingsWorkspace("w-shellbody");
  brandA = (await prisma.brand.create({ data: { workspaceId: w.ws, slug: "alpha", displayName: "Alpha" } })).id;
  await prisma.brandProfile.create({ data: { workspaceId: w.ws, brandId: brandA, websiteUrl: "https://alpha.test" } });
  archived = (await prisma.brand.create({ data: { workspaceId: w.ws, slug: "zulu", displayName: "Zulu", status: "ARCHIVED" } })).id;
});

const brandRow = (id: string) =>
  ({
    [brandA]: { id: brandA, slug: "alpha", displayName: "Alpha", websiteUrl: "https://alpha.test", status: "ACTIVE" },
    [w.brandId]: { id: w.brandId, slug: "w-shellbody-b", displayName: "Project B", websiteUrl: null, status: "ACTIVE" },
    [archived]: { id: archived, slug: "zulu", displayName: "Zulu", websiteUrl: null, status: "ARCHIVED" },
  })[id];
const workspaceRow = () => ({ id: w.ws, name: "W", slug: "w-shellbody" });

describe("GET /api/v1/me/shell: the whole body", () => {
  it("owner with a cookie brand: that brand, every project, the owner's keys", async () => {
    const { status, body } = await shell(w.owner.id, cookie(w.ws, w.brandId));
    expect(status).toBe(200);
    expect(body).toStrictEqual({
      user: { id: w.owner.id, name: "Olive Owner", email: "owner@w-shellbody.test", image: null },
      workspaces: [workspaceRow()],
      brands: [brandRow(brandA), brandRow(w.brandId), brandRow(archived)],
      activeWorkspaceId: w.ws,
      activeBrandId: w.brandId,
      roleLabel: "Owner",
      workspacePermissions: perms("owner"),
      brandPermissions: perms("owner"),
      isPlatformAdmin: false,
    });
  });

  it("an archived cookie brand still opens", async () => {
    const { body } = await shell(w.owner.id, cookie(w.ws, archived));
    expect(body.activeBrandId).toBe(archived);
  });

  it("no cookie: the first workspace with a project, its first project", async () => {
    const { body } = await shell(w.owner.id);
    expect(body.activeWorkspaceId).toBe(w.ws);
    expect(body.activeBrandId).toBe(brandA);
  });

  it("a stale cookie brand falls back to the first project", async () => {
    const { body } = await shell(w.owner.id, cookie(w.ws, "no-such-brand"));
    expect(body.activeBrandId).toBe(brandA);
  });

  it("a grant-only member sees only the granted project, with role ∪ grant keys in that order", async () => {
    const { user } = await addMember(w.ws, w.roles, "grant@w-shellbody.test", "member", "Gina");
    await prisma.brandMember.create({ data: { workspaceId: w.ws, brandId: w.brandId, userId: user.id, roleId: w.roles["project-admin"]! } });
    const { body } = await shell(user.id, cookie(w.ws, brandA));
    expect(body).toStrictEqual({
      user: { id: user.id, name: "Gina", email: "grant@w-shellbody.test", image: null },
      workspaces: [workspaceRow()],
      brands: [brandRow(w.brandId)],
      activeWorkspaceId: w.ws,
      activeBrandId: w.brandId,
      roleLabel: "Member",
      workspacePermissions: perms("member"),
      brandPermissions: union(perms("member"), perms("project-admin")),
      isPlatformAdmin: false,
    });
  });

  it("a legacy enum role (no roleId) reads the system role for its slug", async () => {
    const user = await prisma.user.create({ data: { email: "legacy@w-shellbody.test", status: "ACTIVE" } });
    await prisma.workspaceMember.create({ data: { workspaceId: w.ws, userId: user.id, role: "ADMIN" } });
    const { body } = await shell(user.id, cookie(w.ws));
    expect(body).toMatchObject({
      brands: [brandRow(brandA), brandRow(w.brandId), brandRow(archived)],
      activeBrandId: brandA,
      roleLabel: "Admin",
      workspacePermissions: perms("admin"),
      brandPermissions: perms("admin"),
    });
  });

  it("a legacy role with no system role row: label from the enum, no keys, grant projects listed, first one kept", async () => {
    const other = await settingsWorkspace("w-shellbody-norole");
    await prisma.role.delete({ where: { workspaceId_slug: { workspaceId: other.ws, slug: "member" } } });
    const user = await prisma.user.create({ data: { email: "norole@w-shellbody.test", status: "ACTIVE" } });
    await prisma.workspaceMember.create({ data: { workspaceId: other.ws, userId: user.id, role: "EDITOR" } });
    await prisma.brandMember.create({ data: { workspaceId: other.ws, brandId: other.brandId, userId: user.id, roleId: other.roles["project-admin"]! } });
    const { body } = await shell(user.id, cookie(other.ws));
    expect(body).toMatchObject({
      brands: [{ id: other.brandId }],
      activeWorkspaceId: other.ws,
      activeBrandId: other.brandId,
      roleLabel: "Editor",
      workspacePermissions: [],
      brandPermissions: [],
    });
  });

  it("a cookie workspace the person isn't in: their own first workspace with a project", async () => {
    const { user } = await addMember(w.ws, w.roles, "picker@w-shellbody.test", "owner");
    const { body } = await shell(user.id, cookie("not-mine", brandA));
    expect(body.activeWorkspaceId).toBe(w.ws);
    expect(body.activeBrandId).toBe(brandA);
  });

  it("no workspace at all, as a platform admin: no workspace data, the open request count", async () => {
    const user = await prisma.user.create({ data: { email: "pa@w-shellbody.test", name: "Pat", status: "ACTIVE", isPlatformAdmin: true } });
    const { body } = await shell(user.id);
    expect(body).toStrictEqual({
      user: { id: user.id, name: "Pat", email: "pa@w-shellbody.test", image: null },
      workspaces: [],
      brands: [],
      activeWorkspaceId: null,
      activeBrandId: null,
      roleLabel: null,
      workspacePermissions: [],
      brandPermissions: [],
      isPlatformAdmin: true,
      openRequests: 0,
    });
  });

  it("401 when there is no session, or the user row is gone", async () => {
    expect((await shell(null)).status).toBe(401);
    expect((await shell("no-such-user")).status).toBe(401);
  });

  it("records the member's last activity", async () => {
    const { user, member } = await addMember(w.ws, w.roles, "active@w-shellbody.test", "owner");
    expect(member.lastActiveAt).toBeNull();
    await shell(user.id, cookie(w.ws, brandA));
    await expect.poll(async () => (await prisma.workspaceMember.findUniqueOrThrow({ where: { id: member.id } })).lastActiveAt).not.toBeNull();
  });
});
