/**
 * Settings redesign fixture for the throwaway e2e stack (plan 2026-12-07-settings-redesign §1.1, Task 1a.1). It writes
 * straight to the database: no email, no OAuth, invitation tokens are random hashes nobody holds, connections carry no
 * credentials. It refuses to run unless DATABASE_URL (and DATABASE_URL_UNPOOLED, when set) is a database on
 * localhost:55432 (the Docker `sma-testdb`) whose name starts `settings_` or `sma_settings_`: never Neon, never a dev DB.
 *
 * Run once on a fresh, migrated and seeded database (`prisma migrate deploy`, `prisma db seed`), with the passwords in
 * the shell only (never in a file):
 *   E2E_READONLY_EMAIL=… E2E_READONLY_PASSWORD=… [E2E_VIEWER_EMAIL=… E2E_VIEWER_PASSWORD=…] \
 *     npx tsx --conditions=react-server scripts/settings-fixture.ts
 * Adds to the seed's workspace: five more members (a second Owner, an Admin, a DISABLED one), a custom PROJECT role
 * "Content lead" and two project grants, invitations in all four states (two of them to the project), six connections
 * (Instagram ACTIVE, Facebook Page ERROR, Pinterest ACTIVE, Google ACTIVE, a Shopify store ACTIVE with a product sync two
 * hours ago and an older Shopify store in ERROR), a custom WORKSPACE role "Read only" and the read-only e2e
 * user holding it, and, when E2E_VIEWER_* are set, the viewer e2e user (Member, Viewer on the project).
 */
import { PrismaClient, type UserStatus } from "@prisma/client";
import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The throwaway databases this may write to: local container, settings-check names only. */
function throwawayDb(url: string | undefined): string | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const name = u.pathname.replace(/^\//, "");
  // libpq honours `?host=` over the URL's host (a socket or another server): allow no query but `schema`.
  if ([...u.searchParams.keys()].some((k) => k !== "schema")) return null;
  return u.hostname === "localhost" && u.port === "55432" && /^(sma_)?settings_[a-z0-9_]+$/.test(name) ? name : null;
}

const name = throwawayDb(process.env.DATABASE_URL);
const unpooled = process.env.DATABASE_URL_UNPOOLED;
if (!name || (unpooled && throwawayDb(unpooled) !== name)) {
  throw new Error("settings-fixture runs only on a throwaway settings_* database on localhost:55432.");
}
const readonlyEmail = process.env.E2E_READONLY_EMAIL?.trim().toLowerCase();
const readonlyPassword = process.env.E2E_READONLY_PASSWORD;
if (!readonlyEmail || !readonlyPassword) throw new Error("Set E2E_READONLY_EMAIL and E2E_READONLY_PASSWORD.");
console.log(`settings-fixture: localhost:55432/${name}`);

const prisma = new PrismaClient();
const DAY = 86_400_000;
const now = Date.now();
const token = () => randomBytes(32).toString("hex");
const seed = JSON.parse(readFileSync(join(process.cwd(), "prisma", "seeds", "bc-brand.json"), "utf-8")) as {
  workspace: { slug: string };
  seedUser: { email: string };
};

async function main() {
  const ws = await prisma.workspace.findFirstOrThrow({ where: { slug: seed.workspace.slug } });
  if (await prisma.role.findFirst({ where: { workspaceId: ws.id, slug: "content-lead" } })) {
    throw new Error("The fixture is already on this database: start from a fresh one.");
  }
  const brand = await prisma.brand.findFirstOrThrow({ where: { workspaceId: ws.id } });
  const owner = await prisma.user.findUniqueOrThrow({ where: { email: seed.seedUser.email } });
  await prisma.workspace.update({ where: { id: ws.id }, data: { ownerUserId: owner.id } });
  const role = (slug: string) => prisma.role.findUniqueOrThrow({ where: { workspaceId_slug: { workspaceId: ws.id, slug } } });
  const [ownerR, adminR, memberR, creatorR, viewerR, approverR] = await Promise.all(
    ["owner", "admin", "member", "creator", "viewer", "approver"].map(role),
  );
  await prisma.workspaceMember.update({ where: { workspaceId_userId: { workspaceId: ws.id, userId: owner.id } }, data: { roleId: ownerR.id } });

  const people: [string, string, string, UserStatus, number][] = [
    ["claire.dupont@example.com", "Claire Dupont", adminR.id, "ACTIVE", 40],
    ["marc.leroy@example.com", "Marc Leroy", memberR.id, "ACTIVE", 21],
    ["sofia.martins@example.com", "Sofia Martins", memberR.id, "ACTIVE", 9],
    ["julien.bernard@example.com", "Julien Bernard", memberR.id, "DISABLED", 60],
    ["ana.costa@example.com", "Ana Costa", ownerR.id, "ACTIVE", 75],
  ];
  const users: Record<string, string> = {};
  for (const [email, fullName, roleId, status, ago] of people) {
    const u = await prisma.user.create({ data: { email, name: fullName, status, emailVerified: new Date() } });
    users[email] = u.id;
    await prisma.workspaceMember.create({
      data: { workspaceId: ws.id, userId: u.id, role: "VIEWER", roleId, createdAt: new Date(now - ago * DAY) },
    });
  }

  // A custom project role with real keys, given on the brand to one member; a built-in one to another.
  const contentLead = await prisma.role.create({
    data: {
      workspaceId: ws.id, slug: "content-lead", name: "Content lead", isSystem: false, scope: "PROJECT",
      description: "Writes and approves posts, sees analytics, can't connect accounts.",
      permissions: ["brand.read", "agents.read", "agents.run", "content.create", "content.approve", "content.download", "analytics.read", "tasks.read", "tasks.manage"],
    },
  });
  await prisma.brandMember.create({ data: { workspaceId: ws.id, brandId: brand.id, userId: users["marc.leroy@example.com"], roleId: contentLead.id } });
  await prisma.brandMember.create({ data: { workspaceId: ws.id, brandId: brand.id, userId: users["sofia.martins@example.com"], roleId: creatorR.id } });

  // Invitations in all four states; two to the project.
  const invite = (email: string, roleId: string, extra: object, createdAgo: number) =>
    prisma.invitation.create({
      data: { workspaceId: ws.id, email, roleId, tokenHash: token(), invitedByUserId: owner.id, createdAt: new Date(now - createdAgo * DAY), expiresAt: new Date(now + 5 * DAY), ...extra },
    });
  await invite("lea.moreau@example.com", memberR.id, {}, 2);
  await invite("hugo.petit@example.com", viewerR.id, { brandId: brand.id }, 1);
  await invite("nina.roux@example.com", approverR.id, { brandId: brand.id, expiresAt: new Date(now - 3 * DAY) }, 10);
  await invite("tom.girard@example.com", memberR.id, { revokedAt: new Date(now - 4 * DAY) }, 6);
  await invite("sofia.martins@example.com", memberR.id, { acceptedAt: new Date(now - 9 * DAY) }, 11);

  // Connections: two healthy, one needing a reconnect. No credentials stored.
  const connect = (provider: "INSTAGRAM" | "META" | "PINTEREST" | "GOOGLE" | "SHOPIFY", displayName: string, status: "ACTIVE" | "ERROR", lastError: string | null, ago: number) =>
    prisma.integrationConnection.create({
      data: {
        workspaceId: ws.id, brandId: brand.id, provider, externalAccountId: `fixture-${provider}-${displayName}`, displayName, scopes: [],
        encryptedCredentials: null, credentialKeyVersion: 1, status, lastError, connectedByUserId: owner.id, createdAt: new Date(now - ago * DAY),
      },
    });
  await connect("INSTAGRAM", "@boisetchiffons", "ACTIVE", null, 30);
  await connect("META", "Bois & Chiffons (Page)", "ERROR", "Facebook ended this login. Reconnect to keep posting.", 50);
  await connect("PINTEREST", "boisetchiffons", "ACTIVE", null, 12);
  // Search and Commerce (Settings Phase 4): a Google login; the store products are read from, with its last product
  // sync; and an older store whose access stopped, which carries no sync line. No sync job is queued: nothing here runs
  // one, so "Product sync running" would never end (a check that wants it inserts and removes a `catalog.sync` job).
  await connect("GOOGLE", "boisetchiffons.example", "ACTIVE", null, 25);
  await connect("SHOPIFY", "bois-chiffons-old.myshopify.com", "ERROR", "Shopify no longer accepts this store's access. Reconnect it.", 90);
  const shop = await connect("SHOPIFY", "bois-chiffons.myshopify.com", "ACTIVE", null, 8);
  // connectionId: the store the sync read, as a real Shopify sync records it; the sync line shows on that store only.
  const catalogSync = { at: new Date(now - 2 * 3_600_000).toISOString(), source: "SHOPIFY", count: 48, error: null, reason: null, connectionId: shop.id };
  await prisma.brandProfile.upsert({ where: { brandId: brand.id }, update: { catalogSync }, create: { workspaceId: ws.id, brandId: brand.id, catalogSync } });

  // The business's languages stay unset on purpose: the web's settings-layout spec checks a business that never chose.

  // The read-only e2e user: sees the settings tabs, may change nothing.
  const readOnly = await prisma.role.create({
    data: {
      workspaceId: ws.id, slug: "read-only", name: "Read only", isSystem: false, scope: "WORKSPACE",
      description: "Sees members, roles and the project; changes nothing.",
      permissions: ["members.read", "roles.read", "brand.read", "inbox.read"],
    },
  });
  const account = async (email: string, password: string, fullName: string) =>
    prisma.user.create({ data: { email, name: fullName, passwordHash: await bcrypt.hash(password, 12), emailVerified: new Date() } });
  const ro = await account(readonlyEmail!, readonlyPassword!, "Read Only");
  await prisma.workspaceMember.create({ data: { workspaceId: ws.id, userId: ro.id, role: "VIEWER", roleId: readOnly.id } });

  // The viewer e2e user (e2e/README.md: Member, with Viewer on the project), for the Time & scheduling specs.
  const viewerEmail = process.env.E2E_VIEWER_EMAIL?.trim().toLowerCase();
  const viewerPassword = process.env.E2E_VIEWER_PASSWORD;
  if (viewerEmail && viewerPassword) {
    const v = await account(viewerEmail, viewerPassword, "Viewer");
    await prisma.workspaceMember.create({ data: { workspaceId: ws.id, userId: v.id, role: "VIEWER", roleId: memberR.id } });
    await prisma.brandMember.create({ data: { workspaceId: ws.id, brandId: brand.id, userId: v.id, roleId: viewerR.id } });
  }

  console.log(JSON.stringify({ workspaceId: ws.id, brandId: brand.id }));
}

main().finally(() => prisma.$disconnect());
