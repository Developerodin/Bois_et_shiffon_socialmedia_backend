import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { CLIENT_KEY, SYSTEM_ROLES } from "@/server/auth/permissions.catalog";
import { ensureSystemRoles } from "@/server/auth/permissions";
import { prisma } from "@/server/db/prisma";

/**
 * The client_review_permission migration: content.approveAsClient reaches every workspace's built-in Client reviewer
 * row and nothing else, and running it again changes nothing.
 */
const dir = join(__dirname, "../../prisma/migrations");
const migration = readFileSync(join(dir, readdirSync(dir).find((d) => d.endsWith("_client_review_permission"))!, "migration.sql"), "utf8");
const before = SYSTEM_ROLES.find((r) => r.slug === "client-reviewer")!.permissions.filter((k) => k !== CLIENT_KEY);

const ws: Record<string, string> = {};
// eslint-disable-next-line no-restricted-syntax -- the migration file itself, run as deploy runs it; no values in it
const run = () => prisma.$executeRawUnsafe(migration);
const roles = async (name: string) => Object.fromEntries((await prisma.role.findMany({ where: { workspaceId: ws[name]! } })).map((r) => [r.slug, r]));

beforeAll(async () => {
  for (const name of ["old", "fresh", "custom"]) ws[name] = (await prisma.workspace.create({ data: { name, slug: `w-client-key-${name}` } })).id;
  // A workspace made before the key existed, and one made after.
  await ensureSystemRoles(ws.old!);
  await prisma.role.updateMany({ where: { workspaceId: ws.old!, slug: "client-reviewer" }, data: { permissions: before } });
  await ensureSystemRoles(ws.fresh!);
  // A custom role that only uses the slug, and a custom role that holds the key already.
  await prisma.role.create({ data: { workspaceId: ws.custom!, slug: "client-reviewer", name: "Client reviewer", isSystem: false, scope: "PROJECT", permissions: ["brand.read"] } });
  await prisma.role.create({ data: { workspaceId: ws.custom!, slug: "their-client", name: "Their client", isSystem: false, scope: "PROJECT", permissions: ["brand.read", CLIENT_KEY] } });
});

describe("client_review_permission migration", () => {
  it("appends the key to a built-in Client reviewer row that lacks it, and to no other role", async () => {
    const was = await roles("old");
    expect(await run()).toBe(1);
    const now = await roles("old");
    expect(now["client-reviewer"]!.permissions).toEqual([...before, CLIENT_KEY]);
    for (const slug of Object.keys(was).filter((s) => s !== "client-reviewer")) expect(now[slug]!.permissions, slug).toEqual(was[slug]!.permissions);
    for (const r of SYSTEM_ROLES) expect([...now[r.slug]!.permissions].sort(), r.slug).toEqual([...r.permissions].sort());
  });

  it("run again, it changes no row: no key twice, updatedAt untouched", async () => {
    const all = () => prisma.role.findMany({ where: { workspaceId: { in: Object.values(ws) } }, orderBy: { id: "asc" } });
    const was = await all();
    expect(await run()).toBe(0);
    const now = await all();
    expect(now.map((r) => [r.id, r.permissions, r.updatedAt.toISOString()])).toEqual(was.map((r) => [r.id, r.permissions, r.updatedAt.toISOString()]));
    expect(now.every((r) => new Set(r.permissions).size === r.permissions.length)).toBe(true);
  });

  it("leaves a row that already holds the key, and custom roles, alone", async () => {
    expect((await roles("fresh"))["client-reviewer"]!.permissions).toEqual(SYSTEM_ROLES.find((r) => r.slug === "client-reviewer")!.permissions);
    const custom = await roles("custom");
    expect(custom["client-reviewer"]!.permissions).toEqual(["brand.read"]);
    expect(custom["their-client"]!.permissions).toEqual(["brand.read", CLIENT_KEY]);
  });
});
